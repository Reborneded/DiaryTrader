import { useState, useRef, useEffect, type ChangeEvent } from 'react';
import { X, Camera, ArrowUpRight, ArrowDownRight, Image as ImageIcon } from 'lucide-react';
import { useTelegram } from '../hooks/useTelegram';
import { useI18n } from '../i18n/I18nProvider';
import type { NewTradeInput, Trade, TradeResult } from '../types/trade';
import {
  DIRECTIONS,
  EXPIRATIONS,
  MARKETS,
  MARKET_LABEL_KEYS,
  TIMEFRAMES,
  TRADE_TYPES,
  TRADE_TYPE_LABEL_KEYS,
  DIRECTION_LABEL_KEYS,
  directionTermKey,
  type Direction,
  type Expiration,
  type Market,
  type Timeframe,
  type TradeType,
} from '../constants/trading';

interface AddTradeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: NewTradeInput) => void | Promise<void>;
  initialTrade?: Trade;
}

const RESULTS: readonly TradeResult[] = ['win', 'loss', 'pending'];

export function AddTradeModal({ isOpen, onClose, onSubmit, initialTrade }: AddTradeModalProps) {
  const { hapticFeedback, hapticNotification } = useTelegram();
  const { t } = useI18n();

  const [asset, setAsset] = useState('');
  const [platform, setPlatform] = useState('');
  const [market, setMarket] = useState<Market>('regular');
  const [tradeType, setTradeType] = useState<TradeType>('binary');
  const [timeframe, setTimeframe] = useState<Timeframe>('M1');
  const [expiration, setExpiration] = useState<Expiration>('S5');
  const [direction, setDirection] = useState<Direction>('up');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [result, setResult] = useState<TradeResult>('pending');
  const [reason, setReason] = useState('');
  const [openedAt, setOpenedAt] = useState(() => {
    const now = new Date();
    now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
    return now.toISOString().slice(0, 16);
  });
  const [entryScreenshot, setEntryScreenshot] = useState<string | undefined>();
  const [resultScreenshot, setResultScreenshot] = useState<string | undefined>();
  const [existingEntryScreenshot, setExistingEntryScreenshot] = useState<string | undefined>();
  const [existingResultScreenshot, setExistingResultScreenshot] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const entryInputRef = useRef<HTMLInputElement>(null);
  const resultInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setAsset(initialTrade?.asset ?? '');
    setPlatform(initialTrade?.platform ?? '');
    setMarket(initialTrade?.market ?? 'regular');
    setTradeType(initialTrade?.tradeType ?? 'binary');
    setTimeframe(initialTrade?.timeframe ?? 'M1');
    setExpiration(initialTrade?.expiration ?? 'S5');
    setDirection(initialTrade?.direction ?? 'up');
    setAmount(initialTrade?.amount === undefined ? '' : String(initialTrade.amount));
    setCurrency(initialTrade?.currency ?? 'USD');
    setResult(initialTrade?.result ?? 'pending');
    setReason(initialTrade?.reason ?? '');
    const date = initialTrade ? new Date(initialTrade.openedAt) : new Date();
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    setOpenedAt(date.toISOString().slice(0, 16));
    setEntryScreenshot(undefined);
    setResultScreenshot(undefined);
    setExistingEntryScreenshot(initialTrade?.entryScreenshot);
    setExistingResultScreenshot(initialTrade?.resultScreenshot);
    setSubmitError(null);
  }, [isOpen, initialTrade]);

  const resultLabel = (r: TradeResult) =>
    r === 'win' ? t('trade.result.win') : r === 'loss' ? t('trade.result.loss') : t('trade.result.pending');

  const handleImageUpload = (e: ChangeEvent<HTMLInputElement>, type: 'entry' | 'result') => {
    const file = e.target.files?.[0];
    if (!file) return;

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
        if (type === 'entry') setEntryScreenshot(compressed);
        else setResultScreenshot(compressed);
      };
      img.src = event.target?.result as string;
    };
    reader.readAsDataURL(file);
    hapticFeedback('light');
  };

  const handleSubmit = async () => {
    if (!asset.trim()) {
      hapticNotification('warning');
      return;
    }

    const parsedOpenedAt = new Date(openedAt);
    const openedAtIso = Number.isNaN(parsedOpenedAt.getTime())
      ? new Date().toISOString()
      : parsedOpenedAt.toISOString();

    setSaving(true);
    setSubmitError(null);
    try {
      await onSubmit({
        asset: asset.trim().toUpperCase(),
        platform: platform.trim(),
        market,
        tradeType,
        timeframe,
        expiration: tradeType === 'binary' ? expiration : undefined,
        direction,
        amount: amount.trim() ? Number(amount) : undefined,
        currency: currency.trim() || undefined,
        result,
        reason: reason.trim(),
        openedAt: openedAtIso,
        ...(entryScreenshot === undefined ? {} : { entryScreenshot }),
        ...(resultScreenshot === undefined ? {} : { resultScreenshot }),
      });
      hapticNotification('success');
      onClose();
    } catch {
      setSubmitError(t('trade.save.error'));
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const selectStyle = {
    backgroundColor: 'var(--surface-2)',
    color: 'var(--text)',
    borderColor: 'var(--border)',
  } as const;

  return (
    <div className="fixed inset-0 z-50 flex flex-col" style={{ backgroundColor: 'var(--bg)' }}>
      {/* Header */}
      <div
        className="flex items-center justify-between px-4 py-3 border-b safe-top"
        style={{ borderColor: 'var(--border)' }}
      >
        <button
          onClick={onClose}
          className="w-10 h-10 rounded-full flex items-center justify-center"
          style={{ backgroundColor: 'var(--surface-2)', color: 'var(--text)' }}
        >
          <X size={20} />
        </button>
        <h2 className="text-lg font-bold" style={{ color: 'var(--text)' }}>
          {initialTrade ? t('trade.edit') : t('trade.new')}
        </h2>
        <button
          onClick={handleSubmit}
          disabled={!asset.trim() || saving}
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{
            backgroundColor: asset.trim() ? 'var(--primary)' : 'var(--surface-2)',
            color: asset.trim() ? 'var(--primary-contrast)' : 'var(--hint)',
          }}
        >
          {saving ? t('common.saving') : t('common.save')}
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-5 max-w-md mx-auto w-full">
        {submitError && <p className="text-sm" style={{ color: 'var(--danger)' }}>{submitError}</p>}
        {/* Актив */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.asset')}
          </label>
          <input
            type="text"
            value={asset}
            onChange={(e) => setAsset(e.target.value)}
            placeholder="EUR/USD"
            className="w-full px-4 py-3 rounded-xl text-base font-medium border focus:outline-none"
            style={selectStyle}
          />
        </div>

        {/* Платформа */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.platform')}
          </label>
          <input
            type="text"
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
            placeholder="Pocket Option"
            className="w-full px-4 py-3 rounded-xl text-base border focus:outline-none"
            style={selectStyle}
          />
        </div>

        {/* Тип торговли + Рынок */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
              {t('trade.type.standard')} / {t('trade.type.binary')}
            </label>
            <select
              value={tradeType}
              onChange={(e) => setTradeType(e.target.value as TradeType)}
              className="w-full px-3 py-3 rounded-xl text-sm border focus:outline-none"
              style={selectStyle}
            >
              {TRADE_TYPES.map((tt) => (
                <option key={tt} value={tt}>
                  {t(TRADE_TYPE_LABEL_KEYS[tt])}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
              {t('trade.field.market')}
            </label>
            <select
              value={market}
              onChange={(e) => setMarket(e.target.value as Market)}
              className="w-full px-3 py-3 rounded-xl text-sm border focus:outline-none"
              style={selectStyle}
            >
              {MARKETS.map((m) => (
                <option key={m} value={m}>
                  {t(MARKET_LABEL_KEYS[m])}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Таймфрейм + Экспирация */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
              {t('trade.field.timeframe')}
            </label>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full px-3 py-3 rounded-xl text-sm border focus:outline-none"
              style={selectStyle}
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>
          {tradeType === 'binary' && (
            <div>
              <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
                {t('trade.field.expiration')}
              </label>
              <select
                value={expiration}
                onChange={(e) => setExpiration(e.target.value as Expiration)}
                className="w-full px-3 py-3 rounded-xl text-sm border focus:outline-none"
                style={selectStyle}
              >
                {EXPIRATIONS.map((ex) => (
                  <option key={ex} value={ex}>
                    {ex}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Направление */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.direction')}
          </label>
          <div className="flex gap-3">
            {DIRECTIONS.map((dir) => {
              const isActive = direction === dir;
              const isUp = dir === 'up';
              const color = isUp ? 'var(--up)' : 'var(--down)';
              return (
                <button
                  key={dir}
                  onClick={() => {
                    setDirection(dir);
                    hapticFeedback('light');
                  }}
                  className="flex-1 py-3 rounded-xl font-medium text-sm flex items-center justify-center gap-2 transition-all border"
                  style={{
                    backgroundColor: isActive ? color : 'var(--surface-2)',
                    color: isActive ? '#fff' : 'var(--text)',
                    borderColor: isActive ? color : 'var(--border)',
                  }}
                >
                  {isUp ? <ArrowUpRight size={18} /> : <ArrowDownRight size={18} />}
                  {t(DIRECTION_LABEL_KEYS[dir])} · {t(directionTermKey(tradeType, dir))}
                </button>
              );
            })}
          </div>
        </div>

        {/* Сумма + Валюта */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
              {t('trade.field.amount')}
            </label>
            <input
              type="number"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="10"
              className="w-full px-4 py-3 rounded-xl text-base border focus:outline-none"
              style={selectStyle}
            />
          </div>
          <div>
            <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
              {t('trade.field.currency')}
            </label>
            <input
              type="text"
              value={currency}
              onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              placeholder="USD"
              className="w-full px-4 py-3 rounded-xl text-base border focus:outline-none"
              style={selectStyle}
            />
          </div>
        </div>

        {/* Результат */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.result')}
          </label>
          <div className="flex gap-3">
            {RESULTS.map((r) => {
              const isActive = result === r;
              const color = r === 'win' ? 'var(--up)' : r === 'loss' ? 'var(--down)' : 'var(--hint)';
              return (
                <button
                  key={r}
                  onClick={() => {
                    setResult(r);
                    hapticFeedback('light');
                  }}
                  className="flex-1 py-2.5 rounded-xl text-sm font-medium border transition-all"
                  style={{
                    backgroundColor: isActive ? color : 'var(--surface-2)',
                    color: isActive ? '#fff' : 'var(--text)',
                    borderColor: isActive ? color : 'var(--border)',
                  }}
                >
                  {resultLabel(r)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Время сделки */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.openedAt')}
          </label>
          <input
            type="datetime-local"
            value={openedAt}
            onChange={(e) => setOpenedAt(e.target.value)}
            className="w-full px-4 py-3 rounded-xl text-base border focus:outline-none"
            style={selectStyle}
          />
        </div>

        {/* Причина входа */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.reason')}
          </label>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={4}
            className="w-full px-4 py-3 rounded-xl text-sm border focus:outline-none resize-none"
            style={selectStyle}
          />
        </div>

        {/* Скриншоты */}
        <div>
          <label className="text-xs font-medium uppercase tracking-wider mb-2 block" style={{ color: 'var(--hint)' }}>
            {t('trade.field.screenshots')} ({t('common.optional')})
          </label>
          <div className="flex gap-3">
            <button
              onClick={() => entryInputRef.current?.click()}
              className="flex-1 aspect-square rounded-xl border border-dashed flex flex-col items-center justify-center gap-2 active:scale-95"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--hint)' }}
            >
              {(entryScreenshot || existingEntryScreenshot) ? (
                <div className="relative w-full h-full">
                  <img src={entryScreenshot ?? existingEntryScreenshot ?? ''} alt="" className="w-full h-full object-cover rounded-xl" />
                  <div className="absolute bottom-1 left-1 right-1 bg-black/60 text-[10px] text-white text-center py-0.5 rounded">
                    {t('trade.screenshot.entry')} ✓
                  </div>
                </div>
              ) : (
                <>
                  <Camera size={24} />
                  <span className="text-xs">{t('trade.screenshot.entry')}</span>
                </>
              )}
            </button>
            <input ref={entryInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => handleImageUpload(e, 'entry')} />

            <button
              onClick={() => resultInputRef.current?.click()}
              className="flex-1 aspect-square rounded-xl border border-dashed flex flex-col items-center justify-center gap-2 active:scale-95"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--hint)' }}
            >
              {(resultScreenshot || existingResultScreenshot) ? (
                <div className="relative w-full h-full">
                  <img src={resultScreenshot ?? existingResultScreenshot ?? ''} alt="" className="w-full h-full object-cover rounded-xl" />
                  <div className="absolute bottom-1 left-1 right-1 bg-black/60 text-[10px] text-white text-center py-0.5 rounded">
                    {t('trade.screenshot.result')} ✓
                  </div>
                </div>
              ) : (
                <>
                  <ImageIcon size={24} />
                  <span className="text-xs">{t('trade.screenshot.result')}</span>
                </>
              )}
            </button>
            <input ref={resultInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => handleImageUpload(e, 'result')} />
          </div>
        </div>
      </div>
    </div>
  );
}
