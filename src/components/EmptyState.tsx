import { BookOpen } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';

export function EmptyState() {
  const { t } = useI18n();

  return (
    <div className="flex flex-col items-center justify-center py-16 px-8 text-center">
      <div
        className="w-20 h-20 rounded-full flex items-center justify-center mb-6"
        style={{ backgroundColor: 'rgba(94,143,255,0.12)' }}
      >
        <BookOpen size={36} style={{ color: 'var(--primary)' }} />
      </div>
      <h3 className="text-lg font-semibold mb-2" style={{ color: 'var(--text)' }}>
        {t('journal.empty.title')}
      </h3>
      <p className="text-sm max-w-[250px] leading-relaxed" style={{ color: 'var(--hint)' }}>
        {t('journal.empty.subtitle')}
      </p>
    </div>
  );
}
