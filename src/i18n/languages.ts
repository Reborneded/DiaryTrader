/**
 * Список поддерживаемых языков DiaryTrader.
 * Согласованный набор: RU, EN, TR, ES, PT-BR, ID, ZH-CN.
 */

export const LANGUAGES = ['ru', 'en', 'tr', 'es', 'pt-BR', 'id', 'zh-CN'] as const;

export type Language = (typeof LANGUAGES)[number];

/** Язык проекта по умолчанию (используется, если язык Telegram не поддерживается). */
export const DEFAULT_LANGUAGE: Language = 'en';

/** Человекочитаемые названия языков для переключателя. */
export const LANGUAGE_LABELS: Record<Language, string> = {
  ru: 'Русский',
  en: 'English',
  tr: 'Türkçe',
  es: 'Español',
  'pt-BR': 'Português (BR)',
  id: 'Bahasa Indonesia',
  'zh-CN': '简体中文',
};

export function isLanguage(value: string): value is Language {
  return (LANGUAGES as readonly string[]).includes(value);
}

/**
 * Приводит произвольный код языка (например, из Telegram language_code
 * или navigator.language) к одному из поддерживаемых языков.
 * Возвращает null, если язык не поддерживается.
 */
export function normalizeLanguage(code: string | undefined | null): Language | null {
  if (!code) return null;
  const lower = code.toLowerCase().trim();

  if (lower.startsWith('pt')) return 'pt-BR';
  if (lower.startsWith('zh')) return 'zh-CN';

  const base = lower.split(/[-_]/)[0];
  switch (base) {
    case 'ru':
      return 'ru';
    case 'en':
      return 'en';
    case 'tr':
      return 'tr';
    case 'es':
      return 'es';
    case 'id':
      return 'id';
    default:
      return null;
  }
}
