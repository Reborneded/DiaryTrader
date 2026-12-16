import type { TranslationKey } from '../i18n/translations';

/**
 * Доменные типы и константы трейдинга DiaryTrader.
 *
 * Направление хранится семантически как 'up' | 'down'.
 * Терминология зависит от типа торговли:
 *  - standard (обычная торговля): up = BUY, down = SELL;
 *  - binary (бинарные опционы):   up = CALL, down = PUT.
 * В интерфейсе направление отображается локализованно как «Вверх»/«Вниз».
 */

export type Market = 'regular' | 'otc';
export type TradeType = 'standard' | 'binary';
export type Direction = 'up' | 'down';

/** Таймфреймы сделки (согласованный набор). */
export type Timeframe = 'S5' | 'S10' | 'S15' | 'S30' | 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4';

/** Экспирация (только секундные значения, согласованный набор). */
export type Expiration = 'S5' | 'S10' | 'S15' | 'S30';

export const MARKETS: readonly Market[] = ['regular', 'otc'];
export const TRADE_TYPES: readonly TradeType[] = ['standard', 'binary'];
export const DIRECTIONS: readonly Direction[] = ['up', 'down'];

export const TIMEFRAMES: readonly Timeframe[] = [
  'S5',
  'S10',
  'S15',
  'S30',
  'M1',
  'M5',
  'M15',
  'M30',
  'H1',
  'H4',
];

export const EXPIRATIONS: readonly Expiration[] = ['S5', 'S10', 'S15', 'S30'];

/** Локализованные названия рынков. */
export const MARKET_LABEL_KEYS: Record<Market, TranslationKey> = {
  regular: 'trade.market.regular',
  otc: 'trade.market.otc',
};

/** Локализованные названия типов торговли. */
export const TRADE_TYPE_LABEL_KEYS: Record<TradeType, TranslationKey> = {
  standard: 'trade.type.standard',
  binary: 'trade.type.binary',
};

/** Локализованное отображение направления («Вверх»/«Вниз»). */
export const DIRECTION_LABEL_KEYS: Record<Direction, TranslationKey> = {
  up: 'trade.direction.up',
  down: 'trade.direction.down',
};

/** Техническая терминология направления в зависимости от типа торговли. */
export function directionTermKey(tradeType: TradeType, direction: Direction): TranslationKey {
  if (tradeType === 'binary') {
    return direction === 'up' ? 'trade.direction.term.call' : 'trade.direction.term.put';
  }
  return direction === 'up' ? 'trade.direction.term.buy' : 'trade.direction.term.sell';
}

/** Экспирация применима только к секундным значениям и бинарным опционам. */
export function isExpiration(value: string): value is Expiration {
  return (EXPIRATIONS as readonly string[]).includes(value);
}

export function isTimeframe(value: string): value is Timeframe {
  return (TIMEFRAMES as readonly string[]).includes(value);
}
