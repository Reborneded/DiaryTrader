import type {
  Direction,
  Expiration,
  Market,
  Timeframe,
  TradeType,
} from '../constants/trading';

/** Результат сделки. */
export type TradeResult = 'win' | 'loss' | 'pending';

/**
 * Сделка в журнале DiaryTrader.
 *
 * ВАЖНО (текущий этап): модель описывает данные сделки, но хранение пока
 * локальное (см. useTrades) — серверное хранилище/БД ещё не реализованы.
 */
export interface Trade {
  id: string;
  userId: number;
  /** Торговая платформа (например, Pocket Option, Binance). */
  platform: string;
  /** Рынок: обычный или OTC. */
  market: Market;
  /** Тип торговли: обычная торговля (BUY/SELL) или бинарные опционы (CALL/PUT). */
  tradeType: TradeType;
  /** Актив (например, EUR/USD, BTC/USDT). */
  asset: string;
  /** Таймфрейм сделки. */
  timeframe: Timeframe;
  /** Экспирация — только для секундных значений бинарных опционов. */
  expiration?: Expiration;
  /** Направление: семантически up/down; терминология зависит от tradeType. */
  direction: Direction;
  /** Сумма сделки. */
  amount?: number;
  /** Валюта. */
  currency?: string;
  /** Результат. */
  result: TradeResult;
  /** Причина входа. */
  reason: string;
  /** Время сделки (ISO). */
  openedAt: string;
  /** Скриншот входа (data URL, локально). */
  entryScreenshot?: string;
  /** Скриншот результата (data URL, локально). */
  resultScreenshot?: string;
  createdAt: string;
}

/** Данные для создания сделки (без служебных полей). */
export type NewTradeInput = Omit<Trade, 'id' | 'userId' | 'createdAt'>;

export interface TelegramUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  language_code?: string;
}
