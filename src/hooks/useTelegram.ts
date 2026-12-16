import { useEffect, useState } from 'react';
import type { TelegramUser } from '../types/trade';

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        ready: () => void;
        expand: () => void;
        close: () => void;
        initData: string;
        colorScheme: 'light' | 'dark';
        MainButton: {
          text: string;
          show: () => void;
          hide: () => void;
          onClick: (fn: () => void) => void;
          offClick: (fn: () => void) => void;
          setText: (text: string) => void;
          setParams: (params: { text?: string; color?: string; text_color?: string; is_visible?: boolean }) => void;
        };
        BackButton: {
          show: () => void;
          hide: () => void;
          onClick: (fn: () => void) => void;
          offClick: (fn: () => void) => void;
        };
        themeParams: {
          bg_color?: string;
          text_color?: string;
          hint_color?: string;
          link_color?: string;
          button_color?: string;
          button_text_color?: string;
          secondary_bg_color?: string;
        };
        initDataUnsafe: {
          user?: TelegramUser;
        };
        HapticFeedback: {
          impactOccurred: (style: 'light' | 'medium' | 'heavy') => void;
          notificationOccurred: (type: 'success' | 'warning' | 'error') => void;
        };
      };
    };
  }
}

/** Признак локального запуска вне Telegram. */
export const DEV_FALLBACK_USER: TelegramUser = {
  id: 12345,
  first_name: 'Dev',
  last_name: 'Local',
  username: 'dev_local',
};

/**
 * Доступ к Telegram WebApp.
 *
 * ВАЖНО (текущий этап): серверная проверка Telegram `initData` (HMAC + auth_date)
 * НЕ реализована — это отдельный этап аутентификации (см. спецификацию, §12).
 * Данные пользователя берутся из `initDataUnsafe` ТОЛЬКО как временное
 * представление профиля для интерфейса и НЕ считаются подтверждённой идентичностью.
 * При запуске вне Telegram используется DEV_FALLBACK_USER — это демонстрационный
 * пользователь, помеченный как локальный, а не реальный аккаунт.
 */
export function useTelegram() {
  const [user, setUser] = useState<TelegramUser | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [isTelegram, setIsTelegram] = useState(false);

  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      if (tg.initDataUnsafe?.user) {
        setUser(tg.initDataUnsafe.user);
      }
      setIsTelegram(true);
      setIsReady(true);
    } else {
      // Локальный запуск вне Telegram: только для разработки/предпросмотра.
      setUser(DEV_FALLBACK_USER);
      setIsTelegram(false);
      setIsReady(true);
    }
  }, []);

  const hapticFeedback = (type: 'light' | 'medium' | 'heavy' = 'light') => {
    window.Telegram?.WebApp?.HapticFeedback?.impactOccurred(type);
  };

  const hapticNotification = (type: 'success' | 'warning' | 'error') => {
    window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred(type);
  };

  return {
    tg: window.Telegram?.WebApp,
    user,
    isReady,
    isTelegram,
    hapticFeedback,
    hapticNotification,
  };
}
