/**
 * Keyed, domain-separated fingerprint of Telegram's verified canonical data-check string.
 * The raw initData and Telegram HMAC are never persisted.
 */
import { createHmac } from 'node:crypto';
import type { AuthKeys } from './keys';
import type { VerifiedInitData } from './telegramInitData';

export function fingerprintVerifiedInitData(
  keys: AuthKeys,
  verified: VerifiedInitData,
): string {
  const canonical = verified.dataCheckString;
  if (typeof canonical !== 'string' || canonical.length === 0 || Buffer.byteLength(canonical, 'utf8') > 16 * 1024) {
    throw new Error('Verified Telegram initData is missing its canonical fingerprint input');
  }
  return createHmac('sha256', keys.initDataFingerprintKey)
    .update('diarytrader-initdata-fingerprint|v1|', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
}
