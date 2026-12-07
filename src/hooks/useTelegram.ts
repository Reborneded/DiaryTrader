import { useEffect, useState } from 'react';
import { TelegramUser } from '../types/trade';

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        ready: () => void;
        expand: () => void;
        close: () => void;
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
        colorScheme: 'light' | 'dark';
        HapticFeedback: {
          impactOccurred: (style: 'light' | 'medium' | 'heavy') => void;
          notificationOccurred: (type: 'success' | 'warning' | 'error') => void;
        };
      };
    };
  }
}

export function useTelegram() {
  const [user, setUser] = useState<TelegramUser | null>(null);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      if (tg.initDataUnsafe?.user) {
        setUser(tg.initDataUnsafe.user);
      }
      setIsReady(true);
    } else {
      // Fallback для тестирования вне Telegram
      setUser({
        id: 12345,
        first_name: 'Тестовый',
        last_name: 'Пользователь',
        username: 'test_user',
      });
      setIsReady(true);
    }
  }, []);

  const hapticFeedback = (type: 'light' | 'medium' | 'heavy' = 'light') => {
    window.Telegram?.WebApp?.HapticFeedback?.impactOccurred(type);
  };

  const hapticNotification = (type: 'success' | 'warning' | 'error') => {
    window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred(type);
  };

  return { tg: window.Telegram?.WebApp, user, isReady, hapticFeedback, hapticNotification };
}
