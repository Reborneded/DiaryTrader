import { useState, useEffect, useCallback } from 'react';
import type { Trade, TradeResult, NewTradeInput } from '../types/trade';
import {
  isExpiration,
  isTimeframe,
  type Direction,
  type Expiration,
  type Market,
  type Timeframe,
  type TradeType,
} from '../constants/trading';

/**
 * Локальное хранение сделок.
 *
 * ВАЖНО (текущий этап): данные сохраняются в localStorage браузера и НЕ
 * синхронизируются с сервером. Серверное хранилище (PostgreSQL) и API ещё
 * не реализованы — это отдельные этапы. Данные привязаны к userId.
 */
const STORAGE_KEY = 'trader_diary_trades';

function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function isValidDate(value: string): boolean {
  if (!value) return false;
  return !Number.isNaN(new Date(value).getTime());
}

/**
 * Приводит запись из localStorage к актуальной модели Trade.
 * Поддерживает как новый формат, так и устаревший (pair/timestamp/direction 'buy'|'sell'),
 * чтобы ранее сохранённые сделки не терялись и не приводили к падению при отображении.
 * Возвращает null для записей, которые невозможно привязать к пользователю.
 */
function normalizeTrade(raw: unknown): Trade | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  const userId = typeof r.userId === 'number' ? r.userId : undefined;
  if (userId === undefined) return null;

  // Направление: новый формат ('up'/'down') и устаревший ('buy'/'sell').
  let direction: Direction;
  if (r.direction === 'up' || r.direction === 'down') direction = r.direction;
  else if (r.direction === 'buy') direction = 'up';
  else if (r.direction === 'sell') direction = 'down';
  else direction = 'up';

  const market: Market = r.market === 'otc' ? 'otc' : 'regular';
  const tradeType: TradeType = r.tradeType === 'binary' ? 'binary' : 'standard';

  const asset =
    typeof r.asset === 'string' && r.asset
      ? r.asset
      : typeof r.pair === 'string'
        ? r.pair
        : '';

  const timeframe: Timeframe =
    typeof r.timeframe === 'string' && isTimeframe(r.timeframe) ? r.timeframe : 'M1';

  const expiration: Expiration | undefined =
    typeof r.expiration === 'string' && isExpiration(r.expiration) ? r.expiration : undefined;

  const result: TradeResult = r.result === 'win' || r.result === 'loss' ? r.result : 'pending';

  const openedAtRaw =
    typeof r.openedAt === 'string'
      ? r.openedAt
      : typeof r.timestamp === 'string'
        ? r.timestamp
        : '';
  const openedAt = isValidDate(openedAtRaw) ? openedAtRaw : new Date().toISOString();

  return {
    id: typeof r.id === 'string' && r.id ? r.id : generateId(),
    userId,
    platform: typeof r.platform === 'string' ? r.platform : '',
    market,
    tradeType,
    asset,
    timeframe,
    expiration,
    direction,
    amount: typeof r.amount === 'number' ? r.amount : undefined,
    currency: typeof r.currency === 'string' ? r.currency : undefined,
    result,
    reason: typeof r.reason === 'string' ? r.reason : '',
    openedAt,
    entryScreenshot: typeof r.entryScreenshot === 'string' ? r.entryScreenshot : undefined,
    resultScreenshot: typeof r.resultScreenshot === 'string' ? r.resultScreenshot : undefined,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
  };
}

function readAll(): Trade[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return [];
    const raw = JSON.parse(stored);
    if (!Array.isArray(raw)) return [];
    return raw
      .map(normalizeTrade)
      .filter((t): t is Trade => t !== null);
  } catch (e) {
    console.error('Error reading trades:', e);
    return [];
  }
}

export function useTrades(userId: number | undefined) {
  const [trades, setTrades] = useState<Trade[]>([]);

  // Загрузка сделок из localStorage
  useEffect(() => {
    if (userId === undefined) {
      setTrades([]);
      return;
    }
    setTrades(readAll().filter((t) => t.userId === userId));
  }, [userId]);

  // Сохранение в localStorage
  const saveToStorage = useCallback(
    (newTrades: Trade[]) => {
      try {
        const allTrades = readAll().filter((t) => t.userId !== userId);
        const merged = [...allTrades, ...newTrades];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
      } catch (e) {
        console.error('Error saving trades:', e);
      }
    },
    [userId],
  );

  // Добавить сделку
  const addTrade = useCallback(
    (input: NewTradeInput): Trade | undefined => {
      if (userId === undefined) return undefined;

      const newTrade: Trade = {
        ...input,
        id: generateId(),
        userId,
        createdAt: new Date().toISOString(),
      };

      setTrades((prev) => {
        const updated = [newTrade, ...prev];
        saveToStorage(updated);
        return updated;
      });

      return newTrade;
    },
    [userId, saveToStorage],
  );

  // Удалить сделку
  const deleteTrade = useCallback(
    (tradeId: string) => {
      setTrades((prev) => {
        const updated = prev.filter((t) => t.id !== tradeId);
        saveToStorage(updated);
        return updated;
      });
    },
    [saveToStorage],
  );

  return { trades, addTrade, deleteTrade };
}
