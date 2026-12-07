import { useState, useRef } from 'react';
import { X, Camera, ArrowUpRight, ArrowDownRight, Image as ImageIcon } from 'lucide-react';
import { useTelegram } from '../hooks/useTelegram';

interface AddTradeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: {
    pair: string;
    timestamp: string;
    direction: 'buy' | 'sell';
    reason: string;
    entryScreenshot?: string;
    resultScreenshot?: string;
  }) => void;
}

export function AddTradeModal({ isOpen, onClose, onSubmit }: AddTradeModalProps) {
  const { hapticFeedback, hapticNotification } = useTelegram();
  const [pair, setPair] = useState('');
  const [timestamp, setTimestamp] = useState(() => {
    const now = new Date();
    now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
    return now.toISOString().slice(0, 16);
  });
  const [direction, setDirection] = useState<'buy' | 'sell'>('buy');
  const [reason, setReason] = useState('');
  const [entryScreenshot, setEntryScreenshot] = useState<string | undefined>();
  const [resultScreenshot, setResultScreenshot] = useState<string | undefined>();
  
  const entryInputRef = useRef<HTMLInputElement>(null);
  const resultInputRef = useRef<HTMLInputElement>(null);

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>, type: 'entry' | 'result') => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Сжимаем изображение
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const maxSize = 800;
        let width = img.width;
        let height = img.height;

        if (width > maxSize || height > maxSize) {
          if (width > height) {
            height = (height / width) * maxSize;
            width = maxSize;
          } else {
            width = (width / height) * maxSize;
            height = maxSize;
          }
        }

        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(img, 0, 0, width, height);
        
        const compressed = canvas.toDataURL('image/jpeg', 0.7);
        
        if (type === 'entry') {
          setEntryScreenshot(compressed);
        } else {
          setResultScreenshot(compressed);
        }
      };
      img.src = event.target?.result as string;
    };
    reader.readAsDataURL(file);
    hapticFeedback('light');
  };

  const handleSubmit = () => {
    if (!pair.trim()) {
      hapticNotification('warning');
      return;
    }

    onSubmit({
      pair: pair.trim().toUpperCase(),
      timestamp: new Date(timestamp).toISOString(),
      direction,
      reason: reason.trim(),
      entryScreenshot,
      resultScreenshot,
    });

    hapticNotification('success');
    
    // Reset form
    setPair('');
    setReason('');
    setEntryScreenshot(undefined);
    setResultScreenshot(undefined);
    setDirection('buy');
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex flex-col" style={{ backgroundColor: 'var(--tg-theme-bg-color, #1a1a2e)' }}>
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/10">
        <button onClick={onClose} className="w-10 h-10 rounded-full flex items-center justify-center bg-white/5">
          <X size={20} />
        </button>
        <h2 className="text-lg font-bold">Новая сделка</h2>
        <button 
          onClick={handleSubmit}
          disabled={!pair.trim()}
          className={`px-4 py-2 rounded-xl text-sm font-medium transition-all ${
            pair.trim() 
              ? 'bg-blue-500 text-white' 
              : 'bg-white/10 text-white/30'
          }`}
        >
          Сохранить
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-5">
        {/* Валютная пара */}
        <div>
          <label className="text-xs font-medium opacity-60 uppercase tracking-wider mb-2 block">
            Валютная пара
          </label>
          <input
            type="text"
            value={pair}
            onChange={(e) => setPair(e.target.value)}
            placeholder="Например: BTC/USDT"
            className="w-full px-4 py-3 rounded-xl text-base font-medium border border-white/10 focus:border-blue-500 focus:outline-none transition-colors"
            style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}
          />
        </div>

        {/* Время сделки */}
        <div>
          <label className="text-xs font-medium opacity-60 uppercase tracking-wider mb-2 block">
            Время сделки
          </label>
          <input
            type="datetime-local"
            value={timestamp}
            onChange={(e) => setTimestamp(e.target.value)}
            className="w-full px-4 py-3 rounded-xl text-base border border-white/10 focus:border-blue-500 focus:outline-none transition-colors"
            style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)', colorScheme: 'dark' }}
          />
        </div>

        {/* Направление */}
        <div>
          <label className="text-xs font-medium opacity-60 uppercase tracking-wider mb-2 block">
            Направление
          </label>
          <div className="flex gap-3">
            <button
              onClick={() => { setDirection('buy'); hapticFeedback('light'); }}
              className={`flex-1 py-3 rounded-xl font-medium text-sm flex items-center justify-center gap-2 transition-all ${
                direction === 'buy'
                  ? 'bg-green-500 text-white shadow-lg shadow-green-500/20'
                  : 'bg-white/5 border border-white/10 opacity-60'
              }`}
            >
              <ArrowUpRight size={18} />
              Купить (Long)
            </button>
            <button
              onClick={() => { setDirection('sell'); hapticFeedback('light'); }}
              className={`flex-1 py-3 rounded-xl font-medium text-sm flex items-center justify-center gap-2 transition-all ${
                direction === 'sell'
                  ? 'bg-red-500 text-white shadow-lg shadow-red-500/20'
                  : 'bg-white/5 border border-white/10 opacity-60'
              }`}
            >
              <ArrowDownRight size={18} />
              Продать (Short)
            </button>
          </div>
        </div>

        {/* Причина входа */}
        <div>
          <label className="text-xs font-medium opacity-60 uppercase tracking-wider mb-2 block">
            Причина входа в сделку
          </label>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Опишите вашу логику входа: какие сигналы увидели, какой анализ провели..."
            rows={4}
            className="w-full px-4 py-3 rounded-xl text-sm border border-white/10 focus:border-blue-500 focus:outline-none transition-colors resize-none"
            style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}
          />
        </div>

        {/* Скриншоты */}
        <div>
          <label className="text-xs font-medium opacity-60 uppercase tracking-wider mb-2 block">
            Скриншоты (необязательно)
          </label>
          <div className="flex gap-3">
            {/* Скриншот входа */}
            <button
              onClick={() => entryInputRef.current?.click()}
              className="flex-1 aspect-square rounded-xl border border-dashed border-white/20 flex flex-col items-center justify-center gap-2 transition-all hover:border-blue-500/50 active:scale-95"
              style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}
            >
              {entryScreenshot ? (
                <div className="relative w-full h-full">
                  <img src={entryScreenshot} alt="Вход" className="w-full h-full object-cover rounded-xl" />
                  <div className="absolute bottom-1 left-1 right-1 bg-black/60 text-[10px] text-center py-0.5 rounded">
                    Вход ✓
                  </div>
                </div>
              ) : (
                <>
                  <Camera size={24} className="opacity-40" />
                  <span className="text-xs opacity-40">Вход</span>
                </>
              )}
            </button>
            <input
              ref={entryInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => handleImageUpload(e, 'entry')}
            />

            {/* Скриншот результата */}
            <button
              onClick={() => resultInputRef.current?.click()}
              className="flex-1 aspect-square rounded-xl border border-dashed border-white/20 flex flex-col items-center justify-center gap-2 transition-all hover:border-blue-500/50 active:scale-95"
              style={{ backgroundColor: 'var(--tg-theme-secondary-bg-color, #16213e)' }}
            >
              {resultScreenshot ? (
                <div className="relative w-full h-full">
                  <img src={resultScreenshot} alt="Результат" className="w-full h-full object-cover rounded-xl" />
                  <div className="absolute bottom-1 left-1 right-1 bg-black/60 text-[10px] text-center py-0.5 rounded">
                    Результат ✓
                  </div>
                </div>
              ) : (
                <>
                  <ImageIcon size={24} className="opacity-40" />
                  <span className="text-xs opacity-40">Результат</span>
                </>
              )}
            </button>
            <input
              ref={resultInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => handleImageUpload(e, 'result')}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
