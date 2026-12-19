import { useState } from 'react';
import { format } from 'date-fns';
import { ru, enUS, tr, es, ptBR, id as idLocale, zhCN } from 'date-fns/locale';
import { Trash2, ArrowUpRight, ArrowDownRight, Pencil } from 'lucide-react';
import type { Locale } from 'date-fns';
import type { Trade } from '../types/trade';
import { useI18n } from '../i18n/I18nProvider';
import type { Language } from '../i18n/languages';
import {
  DIRECTION_LABEL_KEYS,
  MARKET_LABEL_KEYS,
  directionTermKey,
} from '../constants/trading';

const DATE_LOCALES: Record<Language, Locale> = {
  ru,
  en: enUS,
  tr,
  es,
  'pt-BR': ptBR,
  id: idLocale,
  'zh-CN': zhCN,
};

interface TradeCardProps {
  trade: Trade;
  onDelete: (id: string) => void | Promise<void>;
  onEdit: (trade: Trade) => void;
}

export function TradeCard({ trade, onDelete, onEdit }: TradeCardProps) {
  const { t, language } = useI18n();
  const [showConfirm, setShowConfirm] = useState(false);
  const [showImage, setShowImage] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState(false);

  const isUp = trade.direction === 'up';
  const directionLabel = t(DIRECTION_LABEL_KEYS[trade.direction]);
  const directionTerm = t(directionTermKey(trade.tradeType, trade.direction));

  const resultColor =
    trade.result === 'win' ? 'var(--up)' : trade.result === 'loss' ? 'var(--down)' : 'var(--hint)';
  const resultBg =
    trade.result === 'win'
      ? 'rgba(34,197,94,0.15)'
      : trade.result === 'loss'
        ? 'rgba(239,68,68,0.15)'
        : 'var(--surface-2)';
  const resultLabel =
    trade.result === 'win'
      ? t('trade.result.win')
      : trade.result === 'loss'
        ? t('trade.result.loss')
        : t('trade.result.pending');

  const handleDelete = async () => {
    if (showConfirm) {
      try {
        await onDelete(trade.id);
        setShowConfirm(false);
        setDeleteError(false);
      } catch {
        setDeleteError(true);
      }
    } else {
      setShowConfirm(true);
      setTimeout(() => setShowConfirm(false), 3000);
    }
  };

  return (
    <>
      <div
        className="relative rounded-2xl p-4 border transition-all active:scale-[0.98]"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        {deleteError && <p className="text-xs mb-2" style={{ color: 'var(--danger)' }}>{t('trade.delete.error')}</p>}
        {/* Верхняя строка: актив и направление */}
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2 min-w-0">
            <div
              className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
              style={{ backgroundColor: isUp ? 'rgba(34,197,94,0.18)' : 'rgba(239,68,68,0.18)' }}
            >
              {isUp ? (
                <ArrowUpRight size={16} style={{ color: 'var(--up)' }} />
              ) : (
                <ArrowDownRight size={16} style={{ color: 'var(--down)' }} />
              )}
            </div>
            <div className="min-w-0">
              <span className="font-bold text-base truncate" style={{ color: 'var(--text)' }}>
                {trade.asset}
              </span>
              <span
                className="ml-2 text-xs font-medium px-2 py-0.5 rounded-full"
                style={{ backgroundColor: isUp ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)', color: isUp ? 'var(--up)' : 'var(--down)' }}
              >
                {directionLabel} · {directionTerm}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            <button
              type="button"
              onClick={() => onEdit(trade)}
              className="w-8 h-8 rounded-full flex items-center justify-center"
              style={{ backgroundColor: 'var(--surface-2)', color: 'var(--hint)' }}
              aria-label={t('common.edit')}
            >
              <Pencil size={14} />
            </button>
            <button
            type="button"
            onClick={() => { setDeleteError(false); void handleDelete(); }}
            aria-label={t('common.delete')}
            className="w-8 h-8 rounded-full flex items-center justify-center transition-all flex-shrink-0"
            style={{
              backgroundColor: showConfirm ? 'var(--danger)' : 'var(--surface-2)',
              color: showConfirm ? '#fff' : 'var(--hint)',
            }}
          >
            <Trash2 size={14} />
            </button>
          </div>
        </div>

        {/* Мета: платформа, рынок, таймфрейм, экспирация, время */}
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs mb-2" style={{ color: 'var(--hint)' }}>
          <span>{trade.platform}</span>
          <span>·</span>
          <span>{t(MARKET_LABEL_KEYS[trade.market])}</span>
          <span>·</span>
          <span>{trade.timeframe}</span>
          {trade.expiration && (
            <>
              <span>·</span>
              <span>{t('trade.field.expiration')}: {trade.expiration}</span>
            </>
          )}
        </div>
        <div className="text-xs mb-2" style={{ color: 'var(--hint)' }}>
          {format(new Date(trade.openedAt), 'd MMMM yyyy, HH:mm', { locale: DATE_LOCALES[language] })}
        </div>

        {/* Сумма и результат */}
        <div className="flex items-center gap-2 mb-3">
          {typeof trade.amount === 'number' && (
            <span className="text-sm font-medium" style={{ color: 'var(--text)' }}>
              {trade.amount} {trade.currency ?? ''}
            </span>
          )}
          <span
            className="text-xs font-medium px-2 py-0.5 rounded-full"
            style={{ backgroundColor: resultBg, color: resultColor }}
          >
            {resultLabel}
          </span>
        </div>

        {/* Причина */}
        {trade.reason && (
          <div className="text-sm leading-relaxed mb-3" style={{ color: 'var(--text)', opacity: 0.85 }}>
            {trade.reason}
          </div>
        )}

        {/* Скриншоты */}
        {(trade.entryScreenshot || trade.resultScreenshot) && (
          <div className="flex gap-2 mt-2">
            {trade.entryScreenshot && (
              <button
                onClick={() => setShowImage(trade.entryScreenshot!)}
                className="relative w-16 h-16 rounded-lg overflow-hidden border flex-shrink-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <img src={trade.entryScreenshot} alt={t('trade.screenshot.entry')} className="w-full h-full object-cover" />
                <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-[9px] text-white text-center py-0.5">
                  {t('trade.screenshot.entry')}
                </div>
              </button>
            )}
            {trade.resultScreenshot && (
              <button
                onClick={() => setShowImage(trade.resultScreenshot!)}
                className="relative w-16 h-16 rounded-lg overflow-hidden border flex-shrink-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <img src={trade.resultScreenshot} alt={t('trade.screenshot.result')} className="w-full h-full object-cover" />
                <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-[9px] text-white text-center py-0.5">
                  {t('trade.screenshot.result')}
                </div>
              </button>
            )}
          </div>
        )}

        {/* Подтверждение удаления */}
        {showConfirm && (
          <div
            className="absolute inset-0 rounded-2xl flex items-center justify-center"
            style={{ backgroundColor: 'rgba(239,68,68,0.12)', backdropFilter: 'blur(2px)' }}
          >
            <button
              onClick={handleDelete}
              className="px-4 py-2 rounded-xl text-sm font-medium text-white"
              style={{ backgroundColor: 'var(--danger)' }}
            >
              {t('trade.delete.confirm')}
            </button>
          </div>
        )}
      </div>

      {/* Просмотр изображения */}
      {showImage && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4"
          onClick={() => setShowImage(null)}
        >
          <img src={showImage} alt="" className="max-w-full max-h-full rounded-xl object-contain" />
        </div>
      )}
    </>
  );
}
