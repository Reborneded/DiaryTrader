const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api/v1').replace(/\/$/, '');

export class ApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface AuthResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  csrfToken?: string;
}

export interface LoginProof {
  idempotencyKey: string;
  recoverySecret: string;
}

async function readJson<T>(response: Response): Promise<T> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, 'INVALID_RESPONSE', 'Invalid server response');
  }

  if (!response.ok) {
    const body = payload as { code?: unknown; message?: unknown };
    throw new ApiError(
      response.status,
      typeof body.code === 'string' ? body.code : 'REQUEST_FAILED',
      typeof body.message === 'string' ? body.message : 'Request failed',
    );
  }

  return payload as T;
}

function randomBase64Url(bytesCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(bytesCount));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createLoginProof(): LoginProof {
  return {
    idempotencyKey: randomBase64Url(32),
    recoverySecret: randomBase64Url(32),
  };
}

export function createEventId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export async function probeAuthCookies(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(API_BASE + '/auth/cookie-probe', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
    });
    const payload = await readJson<{ supported: boolean }>(response);
    if (payload.supported) return true;
  }
  return false;
}

export async function bootstrapCsrf(): Promise<string> {
  const response = await fetch(API_BASE + '/auth/csrf', {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
  });
  const payload = await readJson<{ csrfToken: string }>(response);
  if (!/^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(payload.csrfToken)) {
    throw new ApiError(502, 'INVALID_RESPONSE', 'Invalid CSRF response');
  }
  return payload.csrfToken;
}

export async function refreshSession(csrfToken: string): Promise<AuthResponse> {
  const response = await fetch(API_BASE + '/auth/refresh', {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: {
      'X-CSRF-Token': csrfToken,
      'X-Request-Id': createEventId(),
    },
  });
  return readJson<AuthResponse>(response);
}

export async function loginWithTelegram(
  initData: string,
  csrfToken: string,
  proof: LoginProof,
): Promise<AuthResponse> {
  const body = JSON.stringify({
    initData,
    idempotencyKey: proof.idempotencyKey,
    recoverySecret: proof.recoverySecret,
  });

  // Reuse the exact same proof if the first response is lost after the
  // server commits the login transaction.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(API_BASE + '/auth/telegram', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body,
      });
    } catch (error) {
      if (attempt === 0) continue;
      throw error;
    }

    if (response.status >= 500 && attempt === 0) continue;
    return readJson<AuthResponse>(response);
  }

  throw new ApiError(503, 'LOGIN_UNAVAILABLE', 'Login is temporarily unavailable');
}

export async function readApiJson<T>(response: Response): Promise<T> {
  return readJson<T>(response);
}

export async function authenticatedFetch(
  path: string,
  accessToken: string,
  csrfToken: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + accessToken);
  headers.set('X-CSRF-Token', csrfToken);
  return fetch(API_BASE + path, {
    ...init,
    headers,
    credentials: 'include',
    cache: 'no-store',
  });
}

export async function postAnalyticsEvent(
  accessToken: string,
  csrfToken: string,
  eventId: string,
  eventType: 'app_opened' | 'section_viewed',
  sectionKey?: string,
): Promise<void> {
  const body = {
    eventId,
    eventType,
    ...(sectionKey === undefined ? {} : { sectionKey }),
  };

  const response = await fetch(API_BASE + '/analytics/events', {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
    },
    body: JSON.stringify(body),
  });

  await readJson<{ accepted: boolean }>(response);
}
