import type { IncomingMessage } from 'node:http';
import { AuthHttpError, readSingleHeader } from './authSecurity';

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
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
    if (size > maxBytes) {
      throw new AuthHttpError(413, 'BODY_TOO_LARGE', 'Request body is too large');
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new AuthHttpError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthHttpError(400, 'INVALID_JSON', 'Expected a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function assertAllowedFields(
  body: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AuthHttpError(400, 'INVALID_REQUEST', 'Unexpected request field');
  }
}
