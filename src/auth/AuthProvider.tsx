import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  authenticatedFetch,
  bootstrapCsrf,
  createEventId,
  createLoginProof,
  loginWithTelegram,
  postAnalyticsEvent,
  probeAuthCookies,
  refreshSession,
  type AuthResponse,
} from './api';
import { useTelegram } from '../hooks/useTelegram';

export type AuthStatus = 'loading' | 'authenticated' | 'error' | 'dev';

interface AuthContextValue {
  status: AuthStatus;
  error: string | null;
  sendProductEvent: (eventType: 'app_opened' | 'section_viewed', sectionKey?: string) => Promise<void>;
  requestApi: (path: string, init?: RequestInit) => Promise<Response>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface BootstrapResult {
  csrfToken: string;
  session: AuthResponse;
}

let bootstrapInitData: string | null = null;
let bootstrapPromise: Promise<BootstrapResult> | null = null;

function bootstrapTelegramSession(initData: string): Promise<BootstrapResult> {
  if (bootstrapPromise !== null && bootstrapInitData === initData) return bootstrapPromise;

  bootstrapInitData = initData;
  bootstrapPromise = (async () => {
    const cookiesSupported = await probeAuthCookies();
    if (!cookiesSupported) {
      throw new ApiError(400, 'COOKIES_UNAVAILABLE', 'Authentication cookies are unavailable');
    }
    const csrfToken = await bootstrapCsrf();

    try {
      const session = await refreshSession(csrfToken);
      return { csrfToken, session };
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
    }

    try {
      const session = await loginWithTelegram(initData, csrfToken, createLoginProof());
      return { csrfToken: session.csrfToken ?? csrfToken, session };
    } catch (loginError) {
      // Another Telegram WebView may have completed the same first login
      // while this tab was bootstrapping. Re-read the shared browser session
      // before showing an authentication error.
      if (!(loginError instanceof ApiError) || (loginError.status !== 401 && loginError.status !== 403)) {
        throw loginError;
      }

      const retryCsrf = await bootstrapCsrf();
      try {
        const session = await refreshSession(retryCsrf);
        return { csrfToken: session.csrfToken ?? retryCsrf, session };
      } catch {
        throw loginError;
      }
    }
  })();

  return bootstrapPromise;
}

function authErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === 'COOKIES_UNAVAILABLE') {
    return 'Telegram не сохраняет cookies для DiaryTrader. Обновите Telegram и повторно откройте приложение.';
  }
  if (error instanceof ApiError && error.status === 401) {
    return 'Не удалось подтвердить Telegram-аккаунт. Закройте приложение и откройте его снова из Telegram.';
  }
  if (error instanceof ApiError && error.status === 403) {
    return 'Проверка безопасности не пройдена. Повторно откройте приложение из Telegram.';
  }
  return 'Не удалось подключиться к серверу DiaryTrader. Проверьте соединение и повторите запуск.';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { isReady, isTelegram, initData } = useTelegram();
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const statusRef = useRef<AuthStatus>('loading');
  const accessTokenRef = useRef<string | null>(null);
  const accessTokenExpiresAtRef = useRef(0);
  const csrfTokenRef = useRef<string | null>(null);
  const refreshPromiseRef = useRef<Promise<string> | null>(null);
  const appOpenedSentRef = useRef(false);

  const updateStatus = useCallback((next: AuthStatus, message: string | null = null) => {
    statusRef.current = next;
    setStatus(next);
    setError(message);
  }, []);

  const acceptSession = useCallback((csrfToken: string, session: AuthResponse) => {
    csrfTokenRef.current = csrfToken;
    accessTokenRef.current = session.accessToken;
    accessTokenExpiresAtRef.current = Date.now() + session.expiresIn * 1000;
    updateStatus('authenticated');
  }, [updateStatus]);

  useEffect(() => {
    if (!isReady) return;

    if (!isTelegram) {
      if (import.meta.env.DEV) {
        updateStatus('dev');
      } else {
        updateStatus('error', 'Откройте DiaryTrader через Telegram.');
      }
      return;
    }

    if (!initData) {
      updateStatus('error', 'Telegram не передал данные запуска. Закройте приложение и откройте его снова из Telegram.');
      return;
    }

    let cancelled = false;
    updateStatus('loading');

    void bootstrapTelegramSession(initData)
      .then(({ csrfToken, session }) => {
        if (!cancelled) acceptSession(session.csrfToken ?? csrfToken, session);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          accessTokenRef.current = null;
          updateStatus('error', authErrorMessage(cause));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isReady, isTelegram, initData, acceptSession, updateStatus]);

  const refreshAccessToken = useCallback(async (): Promise<string> => {
    if (refreshPromiseRef.current !== null) return refreshPromiseRef.current;

    const csrfToken = csrfTokenRef.current;
    if (!csrfToken) throw new Error('Session CSRF token is unavailable');

    const pending = refreshSession(csrfToken)
      .then((session) => {
        accessTokenRef.current = session.accessToken;
        accessTokenExpiresAtRef.current = Date.now() + session.expiresIn * 1000;
        if (session.csrfToken) csrfTokenRef.current = session.csrfToken;
        return session.accessToken;
      })
      .catch((cause: unknown) => {
        accessTokenRef.current = null;
        updateStatus('error', authErrorMessage(cause));
        throw cause;
      })
      .finally(() => {
        refreshPromiseRef.current = null;
      });

    refreshPromiseRef.current = pending;
    return pending;
  }, [updateStatus]);

  const getValidAccessToken = useCallback(async (): Promise<string | null> => {
    if (statusRef.current !== 'authenticated') return null;

    const token = accessTokenRef.current;
    if (token && accessTokenExpiresAtRef.current - Date.now() > 30_000) return token;

    return refreshAccessToken();
  }, [refreshAccessToken]);

  const requestApi = useCallback(async (path: string, init: RequestInit = {}): Promise<Response> => {
    let token = await getValidAccessToken();
    if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required');

    const send = async (accessToken: string): Promise<Response> => {
      const csrfToken = csrfTokenRef.current;
      if (!csrfToken) throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required');
      return authenticatedFetch(path, accessToken, csrfToken, init);
    };

    let response = await send(token);
    if (response.status === 401) {
      token = await refreshAccessToken();
      response = await send(token);
    }
    return response;
  }, [getValidAccessToken, refreshAccessToken]);

  const sendProductEvent = useCallback(async (
    eventType: 'app_opened' | 'section_viewed',
    sectionKey?: string,
  ): Promise<void> => {
    if (statusRef.current !== 'authenticated') return;

    const csrfToken = csrfTokenRef.current;
    if (!csrfToken) return;

    const eventId = createEventId();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        let token = await getValidAccessToken();
        if (!token) return;

        try {
          await postAnalyticsEvent(token, csrfToken, eventId, eventType, sectionKey);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 401 && attempt === 0) {
            token = await refreshAccessToken();
            await postAnalyticsEvent(token, csrfToken, eventId, eventType, sectionKey);
          } else {
            throw cause;
          }
        }
        return;
      } catch {
        if (attempt === 1) {
          // Analytics must never interrupt the journal UI. The event ID is
          // retained for the one retry and no event payload is logged.
          console.warn('DiaryTrader product analytics event was not accepted.');
        }
      }
    }
  }, [getValidAccessToken, refreshAccessToken]);

  useEffect(() => {
    if (status !== 'authenticated' || appOpenedSentRef.current) return;
    appOpenedSentRef.current = true;
    void sendProductEvent('app_opened');
  }, [status, sendProductEvent]);

  const value = useMemo<AuthContextValue>(
    () => ({ status, error, sendProductEvent, requestApi }),
    [status, error, sendProductEvent, requestApi],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
}
