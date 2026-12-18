/**
 * Telegram WebApp `initData` verification (S2).
 *
 * `initData` is the ONLY initial identification source. The signature is
 * verified server-side:
 *
 *   secret_key   = HMAC_SHA256(key = "WebAppData", message = bot_token)
 *   data_check   = "\n".join(sorted("key=value")) over all params except `hash`
 *   expected     = HMAC_SHA256(key = secret_key, message = data_check)   (hex)
 *
 * The provided `hash` is compared in constant time. `auth_date` must not be
 * older than {@link INIT_DATA_MAX_AGE_SECONDS} and not further in the future
 * than {@link INIT_DATA_FUTURE_SKEW_SECONDS}.
 *
 * Hardening:
 *  - the raw `initData` size is bounded before parsing;
 *  - `hash` must be exactly 64 hexadecimal characters;
 *  - `auth_date` must be a decimal integer (not a float, `Infinity`, etc.);
 *  - the `user` payload must be a JSON object;
 *  - the Telegram id is read from the TOP-LEVEL `user.id` field only, via a
 *    dedicated scanner — never with a regex that could match a nested `id`;
 *  - the id is kept as a decimal STRING (never converted to a JS number) and
 *    validated to be a positive value within the PostgreSQL BIGINT range.
 *
 * The Telegram user id is stored as BIGINT in PostgreSQL. `initDataUnsafe` on
 * the client is never trusted.
 */

import { createHmac } from 'node:crypto';
import {
  INIT_DATA_FUTURE_SKEW_SECONDS,
  INIT_DATA_HASH_HEX_LENGTH,
  INIT_DATA_MAX_AGE_SECONDS,
  INIT_DATA_MAX_BYTES,
  PG_BIGINT_MAX,
} from './constants';
import { constantTimeEqual } from './tokens';

export interface TelegramUserData {
  /** Telegram user id as a decimal string. */
  readonly id: string;
  readonly username?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly languageCode?: string;
  readonly photoUrl?: string;
}

export interface VerifiedInitData {
  readonly user: TelegramUserData;
  readonly authDate: number;
  /** Canonical sorted Telegram data-check string, retained only in process memory. */
  readonly dataCheckString?: string;
}

export class InitDataError extends Error {
  public override readonly name = 'InitDataError';
}

const HASH_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const DECIMAL_PATTERN = /^[0-9]+$/;
const POSITIVE_DECIMAL_PATTERN = /^[1-9][0-9]*$/;

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Reads a JSON string literal starting at `start` (which must point at the
 * opening quote). Returns the decoded value and the index just past the closing
 * quote, or `undefined` when the literal is malformed.
 */
function readJsonString(
  text: string,
  start: number,
): { value: string; end: number } | undefined {
  let i = start + 1;
  let result = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        return undefined;
      }
      switch (next) {
        case '"':
          result += '"';
          break;
        case '\\':
          result += '\\';
          break;
        case '/':
          result += '/';
          break;
        case 'b':
          result += '\b';
          break;
        case 'f':
          result += '\f';
          break;
        case 'n':
          result += '\n';
          break;
        case 'r':
          result += '\r';
          break;
        case 't':
          result += '	';
          break;
        case 'u': {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            return undefined;
          }
          result += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          return undefined;
      }
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: result, end: i + 1 };
    }
    result += ch;
    i += 1;
  }
  return undefined;
}

/**
 * Extracts the raw value of the TOP-LEVEL `id` field of a JSON object string.
 *
 * This deliberately avoids a regex over the whole document (which could match a
 * nested `id`) and never converts the value to a JavaScript number: the raw
 * textual token is returned as-is. Only keys at the first nesting level are
 * considered.
 */
function extractTopLevelId(
  jsonText: string,
): { value: string | undefined; count: number } {
  let depth = 0;
  let i = 0;
  let value: string | undefined;
  let count = 0;
  while (i < jsonText.length) {
    const ch = jsonText[i];
    if (ch === '"') {
      const parsed = readJsonString(jsonText, i);
      if (parsed === undefined) return { value: undefined, count: 0 };
      if (depth === 1 && parsed.value === 'id') {
        let j = parsed.end;
        while (j < jsonText.length && /\s/.test(jsonText[j] as string)) j += 1;
        if (jsonText[j] === ':') {
          count += 1;
          j += 1;
          while (j < jsonText.length && /\s/.test(jsonText[j] as string)) j += 1;
          if (count === 1) {
            if (jsonText[j] === '"') {
              value = readJsonString(jsonText, j)?.value;
            } else {
              let k = j;
              while (k < jsonText.length && !/[,}\]\s]/.test(jsonText[k] as string)) k += 1;
              value = jsonText.slice(j, k);
            }
          }
        }
      }
      i = parsed.end;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    i += 1;
  }
  return { value, count };
}

/** Validates a Telegram id token: positive decimal within the BIGINT range. */
function assertValidTelegramId(rawId: string): string {
  if (!POSITIVE_DECIMAL_PATTERN.test(rawId)) {
    throw new InitDataError('initData user id is not a positive decimal integer');
  }
  if (
    rawId.length > PG_BIGINT_MAX.length ||
    (rawId.length === PG_BIGINT_MAX.length && rawId > PG_BIGINT_MAX)
  ) {
    throw new InitDataError('initData user id exceeds the BIGINT range');
  }
  return rawId;
}

/**
 * Verifies `initData` and returns the confirmed Telegram user.
 * Throws {@link InitDataError} on any signature or freshness problem.
 */
export function verifyInitData(
  initData: string,
  botToken: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): VerifiedInitData {
  if (initData === '') {
    throw new InitDataError('initData is empty');
  }
  if (Buffer.byteLength(initData, 'utf8') > INIT_DATA_MAX_BYTES) {
    throw new InitDataError('initData is too large');
  }

  const params = new URLSearchParams(initData);
  const seenKeys = new Set<string>();
  for (const [key] of params) {
    if (seenKeys.has(key)) {
      throw new InitDataError('initData contains duplicate parameters');
    }
    seenKeys.add(key);
  }
  const providedHash = params.get('hash');
  if (providedHash === null || !HASH_HEX_PATTERN.test(providedHash)) {
    throw new InitDataError('initData has an invalid hash');
  }
  params.delete('hash');

  const pairs: string[] = [];
  for (const [key, value] of params) {
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computedHash = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (
    providedHash.length !== INIT_DATA_HASH_HEX_LENGTH ||
    !constantTimeEqual(
      Buffer.from(computedHash, 'utf8'),
      Buffer.from(providedHash.toLowerCase(), 'utf8'),
    )
  ) {
    throw new InitDataError('initData signature mismatch');
  }

  const authDateRaw = params.get('auth_date');
  if (authDateRaw === null || !DECIMAL_PATTERN.test(authDateRaw)) {
    throw new InitDataError('initData is missing a valid auth_date');
  }
  const authDate = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate)) {
    throw new InitDataError('initData is missing a valid auth_date');
  }
  if (nowSeconds - authDate > INIT_DATA_MAX_AGE_SECONDS) {
    throw new InitDataError('initData is expired');
  }
  if (authDate - nowSeconds > INIT_DATA_FUTURE_SKEW_SECONDS) {
    throw new InitDataError('initData auth_date is in the future');
  }

  const userJson = params.get('user');
  if (userJson === null || userJson === '') {
    throw new InitDataError('initData is missing the user');
  }

  let user: unknown;
  try {
    user = JSON.parse(userJson);
  } catch {
    throw new InitDataError('initData user is not valid JSON');
  }
  if (user === null || typeof user !== 'object' || Array.isArray(user)) {
    throw new InitDataError('initData user is not a JSON object');
  }
  const userRecord = user as Record<string, unknown>;

  const idResult = extractTopLevelId(userJson);
  if (idResult.count > 1) {
    throw new InitDataError('initData user contains duplicate top-level id properties');
  }
  if (idResult.count !== 1 || idResult.value === undefined || idResult.value === '') {
    throw new InitDataError('initData user is missing the id');
  }

  return {
    authDate,
    dataCheckString,
    user: {
      id: assertValidTelegramId(idResult.value),
      username: optionalString(userRecord, 'username'),
      firstName: optionalString(userRecord, 'first_name'),
      lastName: optionalString(userRecord, 'last_name'),
      languageCode: optionalString(userRecord, 'language_code'),
      photoUrl: optionalString(userRecord, 'photo_url'),
    },
  };
}
