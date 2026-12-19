import { format } from 'date-fns';
import { ru, enUS, tr, es, ptBR, id as idLocale, zhCN } from 'date-fns/locale';
import type { Locale } from 'date-fns';
import type { Trade } from '../types/trade';
import { TradeCard } from './TradeCard';
import { EmptyState } from './EmptyState';
import { BarChart3, ArrowUpRight, ArrowDownRight } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';
import type { Language } from '../i18n/languages';

const DATE_LOCALES: Record<Language, Locale> = {
  ru,
  en: enUS,
  tr,
  es,
  'pt-BR': ptBR,
  id: idLocale,
  'zh-CN': zhCN,
};

interface TradeListProps {
  trades: Trade[];
  onDelete: (id: string) => void;
  onEdit: (trade: Trade) => void;
}

export function TradeList({ trades, onDelete, onEdit }: TradeListProps) {
  const { t, language } = useI18n();

  if (trades.length === 0) {
    return <EmptyState />;
  }

  const upCount = trades.filter((tr) => tr.direction === 'up').length;
  const downCount = trades.filter((tr) => tr.direction === 'down').length;

  const groupedTrades = trades.reduce(
    (groups, trade) => {
      const date = format(new Date(trade.openedAt), 'd MMMM yyyy', { locale: DATE_LOCALES[language] });
      if (!groups[date]) groups[date] = [];
      groups[date].push(trade);
      return groups;
    },
    {} as Record<string, Trade[]>,
  );

  return (
    <div className="px-4 pb-28">
      {/* Статистика */}
      <div className="grid grid-cols-3 gap-3 mb-5">
        <div
          className="rounded-xl p-3 text-center border"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-center mb-1">
            <BarChart3 size={14} style={{ color: 'var(--primary)' }} />
          </div>
          <div className="text-xl font-bold" style={{ color: 'var(--text)' }}>
            {trades.length}
          </div>
          <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--hint)' }}>
            {t('journal.stats.total')}
          </div>
        </div>
        <div
          className="rounded-xl p-3 text-center border"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-center mb-1">
            <ArrowUpRight size={14} style={{ color: 'var(--up)' }} />
          </div>
          <div className="text-xl font-bold" style={{ color: 'var(--up)' }}>
            {upCount}
          </div>
          <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--hint)' }}>
            {t('journal.stats.up')}
          </div>
        </div>
        <div
          className="rounded-xl p-3 text-center border"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-center mb-1">
            <ArrowDownRight size={14} style={{ color: 'var(--down)' }} />
          </div>
          <div className="text-xl font-bold" style={{ color: 'var(--down)' }}>
            {downCount}
          </div>
          <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--hint)' }}>
            {t('journal.stats.down')}
          </div>
        </div>
      </div>

      {/* Список сделок по датам */}
      <div className="space-y-5">
        {Object.entries(groupedTrades).map(([date, dateTrades]) => (
          <div key={date}>
            <div
              className="text-xs font-medium uppercase tracking-wider mb-2 px-1"
              style={{ color: 'var(--hint)' }}
            >
              {date}
            </div>
            <div className="space-y-3">
              {dateTrades.map((trade) => (
                <TradeCard key={trade.id} trade={trade} onDelete={onDelete} onEdit={onEdit} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
