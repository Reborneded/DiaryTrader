import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

/**
 * Темы оформления DiaryTrader.
 * Значения CSS-переменных задаются в src/index.css для атрибута [data-theme].
 * Здесь хранится только идентификатор темы и метаданные.
 */

export const THEMES = ['light', 'dark', 'amoled'] as const;

export type Theme = (typeof THEMES)[number];

export const DEFAULT_THEME: Theme = 'dark';

const STORAGE_KEY = 'diarytrader_theme';

export function isTheme(value: string): value is Theme {
  return (THEMES as readonly string[]).includes(value);
}

interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function detectInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && isTheme(stored)) return stored;
  } catch {
    /* localStorage может быть недоступен */
  }

  // Если тема не выбрана вручную — учитываем схему Telegram.
  const tgScheme = (window as unknown as { Telegram?: { WebApp?: { colorScheme?: string } } })
    .Telegram?.WebApp?.colorScheme;
  if (tgScheme === 'light') return 'light';
  if (tgScheme === 'dark') return 'dark';

  return DEFAULT_THEME;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => detectInitialTheme());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
  }, []);

  const value = useMemo<ThemeContextValue>(() => ({ theme, setTheme }), [theme, setTheme]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within ThemeProvider');
  }
  return ctx;
}
