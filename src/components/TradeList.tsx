import { Trade } from '../types/trade';
import { TradeCard } from './TradeCard';
import { EmptyState } from './EmptyState';
import { BarChart3, TrendingUp, TrendingDown } from 'lucide-react';

interface TradeListProps {
  trades: Trade[];
  onDelete: (id: string) => void;
}

export function TradeList({ trades, onDelete }: TradeListProps) {
  if (trades.length === 0) {
    return <EmptyState />;
  }

  const buyCount = trades.filter(t => t.direction === 'buy').length;
  const sellCount = trades.filter(t => t.direction === 'sell').length;

  // Группируем сделки по дате
  const groupedTrades = trades.reduce((groups, trade) => {
    const date = new Date(trade.timestamp).toLocaleDateString('ru-RU', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    if (!groups[date]) {
      groups[date] = [];
    }
    groups[date].push(trade);
    return groups;
  }, {} as Record<string, Trade[]>);

  return (
    <div className="px-4 pb-24">
      {/* Статистика */}
      <div className="grid grid-cols-3 gap-3 mb-5">
        <div className="rounded-xl p-3 text-center border border-white/10"
          style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}>
          <div className="flex items-center justify-center gap-1 mb-1">
            <BarChart3 size={14} className="text-blue-400" />
          </div>
          <div className="text-xl font-bold">{trades.length}</div>
          <div className="text-[10px] opacity-50 uppercase tracking-wider">Всего</div>
        </div>
        <div className="rounded-xl p-3 text-center border border-white/10"
          style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}>
          <div className="flex items-center justify-center gap-1 mb-1">
            <TrendingUp size={14} className="text-green-400" />
          </div>
          <div className="text-xl font-bold text-green-400">{buyCount}</div>
          <div className="text-[10px] opacity-50 uppercase tracking-wider">Покупки</div>
        </div>
        <div className="rounded-xl p-3 text-center border border-white/10"
          style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}>
          <div className="flex items-center justify-center gap-1 mb-1">
            <TrendingDown size={14} className="text-red-400" />
          </div>
          <div className="text-xl font-bold text-red-400">{sellCount}</div>
          <div className="text-[10px] opacity-50 uppercase tracking-wider">Продажи</div>
        </div>
      </div>

      {/* Список сделок по датам */}
      <div className="space-y-5">
        {Object.entries(groupedTrades).map(([date, dateTrades]) => (
          <div key={date}>
            <div className="text-xs font-medium opacity-40 uppercase tracking-wider mb-2 px-1">
              {date}
            </div>
            <div className="space-y-3">
              {dateTrades.map(trade => (
                <TradeCard key={trade.id} trade={trade} onDelete={onDelete} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
