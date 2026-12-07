import { Trade } from '../types/trade';
import { format } from 'date-fns';
import { ru } from 'date-fns/locale';
import { Trash2, ArrowUpRight, ArrowDownRight, Image as ImageIcon } from 'lucide-react';
import { useState } from 'react';

interface TradeCardProps {
  trade: Trade;
  onDelete: (id: string) => void;
}

export function TradeCard({ trade, onDelete }: TradeCardProps) {
  const [showConfirm, setShowConfirm] = useState(false);
  const [showImage, setShowImage] = useState<string | null>(null);

  const isBuy = trade.direction === 'buy';
  const tradeDate = new Date(trade.timestamp);

  const handleDelete = () => {
    if (showConfirm) {
      onDelete(trade.id);
    } else {
      setShowConfirm(true);
      setTimeout(() => setShowConfirm(false), 3000);
    }
  };

  return (
    <>
      <div className="relative rounded-2xl p-4 border border-white/10 transition-all active:scale-[0.98]"
        style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}>
        
        {/* Верхняя строка: пара и направление */}
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
              isBuy ? 'bg-green-500/20' : 'bg-red-500/20'
            }`}>
              {isBuy 
                ? <ArrowUpRight size={16} className="text-green-400" />
                : <ArrowDownRight size={16} className="text-red-400" />
              }
            </div>
            <div>
              <span className="font-bold text-base">{trade.pair}</span>
              <span className={`ml-2 text-xs font-medium px-2 py-0.5 rounded-full ${
                isBuy 
                  ? 'bg-green-500/20 text-green-400' 
                  : 'bg-red-500/20 text-red-400'
              }`}>
                {isBuy ? 'Покупка' : 'Продажа'}
              </span>
            </div>
          </div>
          
          <button 
            onClick={handleDelete}
            className={`w-8 h-8 rounded-full flex items-center justify-center transition-all ${
              showConfirm 
                ? 'bg-red-500 text-white animate-pulse' 
                : 'bg-white/5 hover:bg-red-500/20 text-white/40 hover:text-red-400'
            }`}
          >
            <Trash2 size={14} />
          </button>
        </div>

        {/* Время */}
        <div className="text-xs opacity-50 mb-2">
          {format(tradeDate, "d MMMM yyyy, HH:mm", { locale: ru })}
        </div>

        {/* Причина */}
        {trade.reason && (
          <div className="text-sm opacity-80 leading-relaxed mb-3">
            {trade.reason}
          </div>
        )}

        {/* Скриншоты */}
        {(trade.entryScreenshot || trade.resultScreenshot) && (
          <div className="flex gap-2 mt-2">
            {trade.entryScreenshot && (
              <button 
                onClick={() => setShowImage(trade.entryScreenshot!)}
                className="relative w-16 h-16 rounded-lg overflow-hidden border border-white/10 flex-shrink-0"
              >
                <img src={trade.entryScreenshot} alt="Вход" className="w-full h-full object-cover" />
                <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-[9px] text-center py-0.5">
                  Вход
                </div>
              </button>
            )}
            {trade.resultScreenshot && (
              <button 
                onClick={() => setShowImage(trade.resultScreenshot!)}
                className="relative w-16 h-16 rounded-lg overflow-hidden border border-white/10 flex-shrink-0"
              >
                <img src={trade.resultScreenshot} alt="Результат" className="w-full h-full object-cover" />
                <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-[9px] text-center py-0.5">
                  Результат
                </div>
              </button>
            )}
          </div>
        )}

        {/* Подтверждение удаления */}
        {showConfirm && (
          <div className="absolute inset-0 rounded-2xl bg-red-500/10 backdrop-blur-sm flex items-center justify-center">
            <button 
              onClick={handleDelete}
              className="bg-red-500 text-white px-4 py-2 rounded-xl text-sm font-medium"
            >
              Удалить сделку?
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
          <img 
            src={showImage} 
            alt="Скриншот" 
            className="max-w-full max-h-full rounded-xl object-contain"
          />
        </div>
      )}
    </>
  );
}
