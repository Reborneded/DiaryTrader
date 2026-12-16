import { Construction } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';

/**
 * Явно обозначенная заглушка для ещё не реализованных разделов.
 * Используется, чтобы не оставлять критические функции без пометки.
 */
export function PlaceholderPage() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col items-center justify-center py-20 px-8 text-center">
      <div
        className="w-20 h-20 rounded-full flex items-center justify-center mb-6"
        style={{ backgroundColor: 'var(--surface-2)' }}
      >
        <Construction size={36} style={{ color: 'var(--hint)' }} />
      </div>
      <h3 className="text-lg font-semibold mb-2" style={{ color: 'var(--text)' }}>
        {t('placeholder.title')}
      </h3>
      <p className="text-sm max-w-[280px] leading-relaxed" style={{ color: 'var(--hint)' }}>
        {t('placeholder.description')}
      </p>
    </div>
  );
}
