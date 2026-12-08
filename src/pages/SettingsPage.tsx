import { Check, Sun, Moon, Smartphone, Globe, User } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';
import { useTheme, THEMES, type Theme } from '../theme/ThemeProvider';
import { LANGUAGES, LANGUAGE_LABELS } from '../i18n/languages';
import { useTelegram } from '../hooks/useTelegram';
import type { TranslationKey } from '../i18n/translations';

const THEME_LABEL_KEYS: Record<Theme, TranslationKey> = {
  light: 'settings.theme.light',
  dark: 'settings.theme.dark',
  amoled: 'settings.theme.amoled',
};

const THEME_ICONS: Record<Theme, typeof Sun> = {
  light: Sun,
  dark: Moon,
  amoled: Smartphone,
};

export function SettingsPage() {
  const { t, language, setLanguage } = useI18n();
  const { theme, setTheme } = useTheme();
  const { user } = useTelegram();

  const displayName = user ? `${user.first_name} ${user.last_name || ''}`.trim() : '—';

  return (
    <div className="px-4 py-4 space-y-6 max-w-md mx-auto">
      {/* Профиль */}
      <section>
        <h2 className="text-xs font-medium uppercase tracking-wider mb-3" style={{ color: 'var(--hint)' }}>
          {t('settings.profile')}
        </h2>
        <div
          className="rounded-2xl p-4 border flex items-center gap-3"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div
            className="w-12 h-12 rounded-full flex items-center justify-center text-white"
            style={{ background: 'linear-gradient(135deg, var(--primary), #8b5cf6)' }}
          >
            <User size={20} />
          </div>
          <div className="min-w-0">
            <div className="font-semibold truncate" style={{ color: 'var(--text)' }}>
              {displayName}
            </div>
            {user?.username && (
              <div className="text-xs truncate" style={{ color: 'var(--hint)' }}>
                @{user.username}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Тема */}
      <section>
        <h2 className="text-xs font-medium uppercase tracking-wider mb-3" style={{ color: 'var(--hint)' }}>
          {t('settings.theme')}
        </h2>
        <div className="space-y-2">
          {THEMES.map((th) => {
            const Icon = THEME_ICONS[th];
            const isActive = theme === th;
            return (
              <button
                key={th}
                onClick={() => setTheme(th)}
                className="w-full rounded-2xl p-4 border flex items-center justify-between transition-all active:scale-[0.99]"
                style={{
                  backgroundColor: 'var(--surface)',
                  borderColor: isActive ? 'var(--primary)' : 'var(--border)',
                }}
              >
                <span className="flex items-center gap-3" style={{ color: 'var(--text)' }}>
                  <Icon size={20} style={{ color: isActive ? 'var(--primary)' : 'var(--hint)' }} />
                  {t(THEME_LABEL_KEYS[th])}
                </span>
                {isActive && <Check size={18} style={{ color: 'var(--primary)' }} />}
              </button>
            );
          })}
        </div>
      </section>

      {/* Язык */}
      <section>
        <h2 className="text-xs font-medium uppercase tracking-wider mb-3" style={{ color: 'var(--hint)' }}>
          {t('settings.language')}
        </h2>
        <div className="space-y-2">
          {LANGUAGES.map((lang) => {
            const isActive = language === lang;
            return (
              <button
                key={lang}
                onClick={() => setLanguage(lang)}
                className="w-full rounded-2xl p-4 border flex items-center justify-between transition-all active:scale-[0.99]"
                style={{
                  backgroundColor: 'var(--surface)',
                  borderColor: isActive ? 'var(--primary)' : 'var(--border)',
                }}
              >
                <span className="flex items-center gap-3" style={{ color: 'var(--text)' }}>
                  <Globe size={20} style={{ color: isActive ? 'var(--primary)' : 'var(--hint)' }} />
                  {LANGUAGE_LABELS[lang]}
                </span>
                {isActive && <Check size={18} style={{ color: 'var(--primary)' }} />}
              </button>
            );
          })}
        </div>
      </section>

      {/* О приложении */}
      <section>
        <h2 className="text-xs font-medium uppercase tracking-wider mb-3" style={{ color: 'var(--hint)' }}>
          {t('settings.about')}
        </h2>
        <div
          className="rounded-2xl p-4 border text-sm"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--hint)' }}
        >
          {t('settings.about.text')}
        </div>
      </section>
    </div>
  );
}
