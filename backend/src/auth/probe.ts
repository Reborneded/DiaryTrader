/**
 * Cookie-probe value signing.
 *
 * The probe cookie (`dt_probe`) has NO authentication power. Its only purpose
 * is to detect whether the runtime environment actually transports cookies
 * (Telegram Web A / WebViews may not). The value is a random 256-bit string
 * signed with a dedicated probe key (HMAC-SHA256), so a forged or truncated
 * cookie is rejected.
 */

import { createHmac } from 'node:crypto';
import type { AuthKeys } from './keys';
import { constantTimeEqual } from './tokens';

function sign(probeKey: Buffer, value: string): string {
  return createHmac('sha256', probeKey).update(value, 'utf8').digest('base64url');
}

/** Returns `value.signature`. */
export function signProbeValue(keys: AuthKeys, value: string): string {
  return `${value}.${sign(keys.probeKey, value)}`;
}

/** Verifies a probe cookie value in constant time. */
export function verifyProbeCookie(keys: AuthKeys, cookieValue: string): boolean {
  const index = cookieValue.lastIndexOf('.');
  if (index <= 0) {
    return false;
  }
  const value = cookieValue.slice(0, index);
  const provided = cookieValue.slice(index + 1);
  const expected = sign(keys.probeKey, value);
  return constantTimeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}
