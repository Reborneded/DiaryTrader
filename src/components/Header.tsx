import { useTelegram } from '../hooks/useTelegram';
import { useI18n } from '../i18n/I18nProvider';
import { TrendingUp } from 'lucide-react';

export function Header() {
  const { user } = useTelegram();
  const { t } = useI18n();

  const getInitials = () => {
    if (!user) return '?';
    const first = user.first_name?.[0] || '';
    const last = user.last_name?.[0] || '';
    return (first + last).toUpperCase() || user.username?.[0]?.toUpperCase() || '?';
  };

  const getDisplayName = () => {
    if (!user) return '—';
    return `${user.first_name} ${user.last_name || ''}`.trim();
  };

  return (
    <header
      className="sticky top-0 z-20 backdrop-blur-lg border-b safe-top"
      style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center justify-between px-4 py-3 max-w-md mx-auto">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center text-white font-bold text-sm shadow-lg flex-shrink-0"
            style={{ background: 'linear-gradient(135deg, var(--primary), #8b5cf6)' }}
          >
            {getInitials()}
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold leading-tight truncate" style={{ color: 'var(--text)' }}>
              {getDisplayName()}
            </h1>
            <p className="text-xs truncate" style={{ color: 'var(--hint)' }}>
              {t('app.name')}
            </p>
          </div>
        </div>
        <div
          className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
          style={{ backgroundColor: 'rgba(34,197,94,0.18)' }}
        >
          <TrendingUp size={16} style={{ color: 'var(--up)' }} />
        </div>
      </div>
    </header>
  );
}
