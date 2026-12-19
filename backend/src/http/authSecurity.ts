/**
 * Strict HTTP boundary helpers for cookie-authenticated auth endpoints.
 * Cookies are host-only: Domain is intentionally never emitted.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthConfig } from '../config/env';
import {
  COOKIE_PATH,
  CSRF_COOKIE_PATH,
  CSRF_COOKIE_NAME,
  PROBE_COOKIE_NAME,
  PROBE_COOKIE_MAX_AGE_SECONDS,
  REFRESH_BINDING_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  MAX_JSON_BODY_BYTES,
} from '../auth/constants';

export class AuthHttpError extends Error {
  public override readonly name = 'AuthHttpError';
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AuthCookies {
  readonly refreshToken?: string;
  readonly bindingValue?: string;
  readonly csrfToken?: string;
  readonly probeValue?: string;
}

export interface AuthCookieCredentials {
  readonly refreshToken: string;
  readonly bindingValue: string;
  readonly csrfToken: string;
  readonly refreshExpiresAt: Date;
  readonly bindingExpiresAt: Date;
}

const REFRESH_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CSRF_VALUE_PATTERN = /^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
const PROBE_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
const COOKIE_NAME_PATTERN = /^[!#$%&'*+.^_|~0-9A-Za-z-]+$/;

function rawHeaderValues(req: IncomingMessage, headerName: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index]?.toLowerCase() === headerName.toLowerCase()) {
      values.push(req.rawHeaders[index + 1] ?? '');
    }
  }
  return values;
}

/** Reads exactly one header field, rejecting duplicate raw header lines. */
export function readSingleHeader(
  req: IncomingMessage,
  headerName: string,
): string | undefined {
  const values = rawHeaderValues(req, headerName);
  if (values.length > 1) {
    throw new AuthHttpError(400, 'INVALID_REQUEST', 'Malformed request');
  }
  if (values.length === 1) return values[0];
  const value = req.headers[headerName.toLowerCase()];
  if (Array.isArray(value)) {
    throw new AuthHttpError(400, 'INVALID_REQUEST', 'Malformed request');
  }
  return value;
}

/** Requires one exact Origin from the configured allowlist. */
export function requireExactOrigin(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
): string {
  const origin = readSingleHeader(req, 'origin');
  if (origin === undefined || origin === '' || origin === 'null') {
    throw new AuthHttpError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed');
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new AuthHttpError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed');
  }
  if (
    parsed.origin !== origin ||
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    !allowedOrigins.includes(origin)
  ) {
    throw new AuthHttpError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed');
  }
  return origin;
}

/** Parses cookies strictly and rejects duplicate names, including unknown names. */
export function parseAuthCookies(req: IncomingMessage): AuthCookies {
  const headers = rawHeaderValues(req, 'cookie');
  if (headers.length > 1) {
    throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
  }
  const header = headers[0];
  if (header === undefined || header === '') return {};

  const values = new Map<string, string>();
  for (const rawPart of header.split(';')) {
    const part = rawPart.trim();
    if (part === '') {
      throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
    }
    const separator = part.indexOf('=');
    if (separator <= 0) {
      throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    const hasInvalidValueCharacter = [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f || character === ';' || character === ',';
    });
    if (!COOKIE_NAME_PATTERN.test(name) || value === '' || hasInvalidValueCharacter) {
      throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
    }
    if (values.has(name)) {
      throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
    }
    values.set(name, value);
  }

  const refreshToken = values.get(REFRESH_COOKIE_NAME);
  const bindingValue = values.get(REFRESH_BINDING_COOKIE_NAME);
  const csrfToken = values.get(CSRF_COOKIE_NAME);
  const probeValue = values.get(PROBE_COOKIE_NAME);

  if (refreshToken !== undefined && !REFRESH_VALUE_PATTERN.test(refreshToken)) {
    throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
  }
  if (bindingValue !== undefined && !REFRESH_VALUE_PATTERN.test(bindingValue)) {
    throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
  }
  if (csrfToken !== undefined && !CSRF_VALUE_PATTERN.test(csrfToken)) {
    throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
  }
  if (probeValue !== undefined && !PROBE_VALUE_PATTERN.test(probeValue)) {
    throw new AuthHttpError(400, 'INVALID_COOKIE', 'Malformed authentication cookies');
  }

  return {
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(bindingValue === undefined ? {} : { bindingValue }),
    ...(csrfToken === undefined ? {} : { csrfToken }),
    ...(probeValue === undefined ? {} : { probeValue }),
  };
}

function scanJsonString(text: string, start: number): { value: string; end: number } {
  if (text[start] !== '"') throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
  let index = start + 1;
  while (index < text.length) {
    const character = text[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '"') {
      try {
        return {
          value: JSON.parse(text.slice(start, index + 1)) as string,
          end: index + 1,
        };
      } catch {
        throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
      }
    }
    index += 1;
  }
  throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
}

function skipWhitespace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index] as string)) index += 1;
  return index;
}

/** Accepts only a flat JSON object of string properties and rejects duplicate keys. */
function parseFlatJsonStringObject(text: string): Record<string, string> {
  let index = skipWhitespace(text, 0);
  if (text[index] !== '{') throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
  index += 1;
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  const seen = new Set<string>();

  while (true) {
    index = skipWhitespace(text, index);
    if (text[index] === '}') {
      index = skipWhitespace(text, index + 1);
      if (index !== text.length) throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
      return result;
    }

    const key = scanJsonString(text, index);
    index = skipWhitespace(text, key.end);
    if (text[index] !== ':' || seen.has(key.value)) {
      throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
    }
    seen.add(key.value);
    index = skipWhitespace(text, index + 1);
    const value = scanJsonString(text, index);
    result[key.value] = value.value;
    index = skipWhitespace(text, value.end);

    if (text[index] === ',') {
      index = skipWhitespace(text, index + 1);
      if (text[index] === '}') throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
      continue;
    }
    if (text[index] === '}') continue;
    throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
}

/** Reads a bounded JSON object containing only string-valued fields. */
export async function readJsonStringObject(
  req: IncomingMessage,
  allowedFields: readonly string[],
  requiredFields: readonly string[],
): Promise<Record<string, string>> {
  const contentType = readSingleHeader(req, 'content-type');
  if (
    contentType === undefined ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)
  ) {
    throw new AuthHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) {
      throw new AuthHttpError(413, 'BODY_TOO_LARGE', 'Request body is too large');
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');

  const result = parseFlatJsonStringObject(Buffer.concat(chunks).toString('utf8'));
  for (const key of Object.keys(result)) {
    if (!allowedFields.includes(key)) {
      throw new AuthHttpError(400, 'INVALID_REQUEST', 'Unexpected request field');
    }
  }
  for (const key of requiredFields) {
    if (result[key] === undefined || result[key] === '') {
      throw new AuthHttpError(400, 'INVALID_REQUEST', 'Required request field is missing');
    }
  }
  return result;
}

function sameSiteValue(config: AuthConfig): string {
  switch (config.cookieSameSite) {
    case 'strict': return 'Strict';
    case 'none': return 'None';
    default: return 'Lax';
  }
}

function cookieSecure(config: AuthConfig, production: boolean): boolean {
  return production || config.cookieSameSite === 'none';
}

function cookieString(
  name: string,
  value: string,
  config: AuthConfig,
  production: boolean,
  httpOnly: boolean,
  expiresAt: Date,
  path: string = COOKIE_PATH,
): string {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  const parts = [
    name + '=' + value,
    'Path=' + path,
    'Max-Age=' + String(maxAge),
    'Expires=' + expiresAt.toUTCString(),
    'SameSite=' + sameSiteValue(config),
  ];
  if (httpOnly) parts.push('HttpOnly');
  if (cookieSecure(config, production)) parts.push('Secure');
  return parts.join('; ');
}

export function setAuthResponseHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Origin');
}

export function setCsrfCookie(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
  csrfToken: string,
  expiresAt: Date,
): void {
  res.setHeader('Set-Cookie', cookieString(
    CSRF_COOKIE_NAME,
    csrfToken,
    config,
    production,
    false,
    expiresAt,
    CSRF_COOKIE_PATH,
  ));
}

export function setAnonymousCsrfCookie(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
  csrfToken: string,
  maxAgeSeconds: number,
): void {
  const expiry = new Date(Date.now() + maxAgeSeconds * 1000);
  res.setHeader('Set-Cookie', cookieString(
    CSRF_COOKIE_NAME,
    csrfToken,
    config,
    production,
    false,
    expiry,
    CSRF_COOKIE_PATH,
  ));
}

export function setProbeCookie(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
  value: string,
): void {
  const expiry = new Date(Date.now() + PROBE_COOKIE_MAX_AGE_SECONDS * 1000);
  res.setHeader('Set-Cookie', cookieString(
    PROBE_COOKIE_NAME,
    value,
    config,
    production,
    true,
    expiry,
    COOKIE_PATH,
  ));
}

export function clearProbeCookie(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
): void {
  res.setHeader('Set-Cookie', cookieString(
    PROBE_COOKIE_NAME,
    '',
    config,
    production,
    true,
    new Date(0),
    COOKIE_PATH,
  ));
}

export function setSessionAuthCookies(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
  credentials: AuthCookieCredentials,
): void {
  const cookies = [
    cookieString(REFRESH_COOKIE_NAME, credentials.refreshToken, config, production, true, credentials.refreshExpiresAt),
    cookieString(REFRESH_BINDING_COOKIE_NAME, credentials.bindingValue, config, production, true, credentials.bindingExpiresAt),
    cookieString(CSRF_COOKIE_NAME, credentials.csrfToken, config, production, false, credentials.bindingExpiresAt, CSRF_COOKIE_PATH),
  ];
  res.setHeader('Set-Cookie', cookies);
}

export function clearSessionAuthCookies(
  res: ServerResponse,
  config: AuthConfig,
  production: boolean,
): void {
  const expired = new Date(0);
  const cookies = [
    cookieString(REFRESH_COOKIE_NAME, '', config, production, true, expired),
    cookieString(REFRESH_BINDING_COOKIE_NAME, '', config, production, true, expired),
    cookieString(CSRF_COOKIE_NAME, '', config, production, false, expired, CSRF_COOKIE_PATH),
  ];
  res.setHeader('Set-Cookie', cookies);
}
