import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  DEFAULT_LANGUAGE,
  isLanguage,
  normalizeLanguage,
  type Language,
} from './languages';
import { translations, type TranslationKey } from './translations';

const STORAGE_KEY = 'diarytrader_lang';

interface I18nContextValue {
  language: Language;
  setLanguage: (lang: Language) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function detectInitialLanguage(): Language {
  // 1. Ручной выбор пользователя (имеет приоритет).
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && isLanguage(stored)) return stored;
  } catch {
    /* localStorage может быть недоступен */
  }

  // 2. Язык Telegram.
  const tgLang = normalizeLanguage(
    (window as unknown as { Telegram?: { WebApp?: { initDataUnsafe?: { user?: { language_code?: string } } } } })
      .Telegram?.WebApp?.initDataUnsafe?.user?.language_code,
  );
  if (tgLang) return tgLang;

  // 3. Язык браузера / системы.
  const navLang = normalizeLanguage(navigator.language);
  if (navLang) return navLang;

  // 4. Язык проекта по умолчанию.
  return DEFAULT_LANGUAGE;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    key in params ? String(params[key]) : `{${key}}`,
  );
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<Language>(() => detectInitialLanguage());

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, language);
    } catch {
      /* ignore */
    }
    document.documentElement.setAttribute('lang', language);
  }, [language]);

  const setLanguage = useCallback((lang: Language) => {
    setLanguageState(lang);
  }, []);

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) => {
      const dict = translations[language] ?? translations[DEFAULT_LANGUAGE];
      const value = dict[key] ?? translations[DEFAULT_LANGUAGE][key] ?? key;
      return interpolate(value, params);
    },
    [language],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ language, setLanguage, t }),
    [language, setLanguage, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within I18nProvider');
  }
  return ctx;
}
