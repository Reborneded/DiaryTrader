import { useTelegram } from '../hooks/useTelegram';
import { TrendingUp } from 'lucide-react';

export function Header() {
  const { user } = useTelegram();

  const getInitials = () => {
    if (!user) return '?';
    const first = user.first_name?.[0] || '';
    const last = user.last_name?.[0] || '';
    return (first + last).toUpperCase() || user.username?.[0]?.toUpperCase() || '?';
  };

  const getDisplayName = () => {
    if (!user) return 'Пользователь';
    return `${user.first_name} ${user.last_name || ''}`.trim();
  };

  return (
    <header className="sticky top-0 z-10 backdrop-blur-lg border-b border-white/10"
      style={{ backgroundColor: 'var(--tg-theme-bg-color, #1a1a2e)' }}>
      <div className="flex items-center justify-between px-4 py-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center text-white font-bold text-sm shadow-lg">
            {getInitials()}
          </div>
          <div>
            <h1 className="text-base font-semibold leading-tight">{getDisplayName()}</h1>
            <p className="text-xs opacity-60">Дневник Трейдера</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-full bg-green-500/20 flex items-center justify-center">
            <TrendingUp size={16} className="text-green-400" />
          </div>
        </div>
      </div>
    </header>
  );
}
