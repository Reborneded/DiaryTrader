const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface RlsContextKeyConfig {
  readonly keyId: string;
  readonly secret: Buffer;
}

export class RlsContextKeyConfigError extends Error {
  public override readonly name = 'RlsContextKeyConfigError';
}

export function loadRlsContextKeyConfig(
  env: NodeJS.ProcessEnv = process.env,
): RlsContextKeyConfig {
  const keyId = env.RLS_CONTEXT_HMAC_KEY_ID?.trim();
  const encoded = env.RLS_CONTEXT_HMAC_KEY_BASE64?.trim();
  if (keyId === undefined || !KEY_ID_PATTERN.test(keyId)) {
    throw new RlsContextKeyConfigError('RLS_CONTEXT_HMAC_KEY_ID is missing or invalid');
  }
  if (encoded === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new RlsContextKeyConfigError('RLS_CONTEXT_HMAC_KEY_BASE64 is missing or invalid');
  }

  const secret = Buffer.from(encoded, 'base64');
  if (
    secret.length !== 32 ||
    secret.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')
  ) {
    throw new RlsContextKeyConfigError(
      'RLS_CONTEXT_HMAC_KEY_BASE64 must encode exactly 32 bytes',
    );
  }

  return { keyId, secret };
}
