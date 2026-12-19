import { useState, useEffect, useCallback } from 'react';
import type { Trade, TradeResult, NewTradeInput } from '../types/trade';
import { useAuth } from '../auth/AuthProvider';
import { ApiError, readApiJson } from '../auth/api';
import {
  isExpiration,
  isTimeframe,
  type Direction,
  type Expiration,
  type Market,
  type Timeframe,
  type TradeType,
} from '../constants/trading';

const STORAGE_KEY = 'trader_diary_trades';

function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function isValidDate(value: string): boolean {
  return Boolean(value) && !Number.isNaN(new Date(value).getTime());
}

function normalizeTrade(raw: unknown): Trade | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const userId = typeof r.userId === 'number' ? r.userId : undefined;
  if (userId === undefined) return null;

  let direction: Direction;
  if (r.direction === 'up' || r.direction === 'down') direction = r.direction;
  else if (r.direction === 'buy') direction = 'up';
  else if (r.direction === 'sell') direction = 'down';
  else direction = 'up';

  const market: Market = r.market === 'otc' ? 'otc' : 'regular';
  const tradeType: TradeType = r.tradeType === 'binary' ? 'binary' : 'standard';
  const asset = typeof r.asset === 'string' && r.asset
    ? r.asset
    : typeof r.pair === 'string' ? r.pair : '';
  const timeframe: Timeframe = typeof r.timeframe === 'string' && isTimeframe(r.timeframe) ? r.timeframe : 'M1';
  const expiration: Expiration | undefined =
    typeof r.expiration === 'string' && isExpiration(r.expiration) ? r.expiration : undefined;
  const result: TradeResult = r.result === 'win' || r.result === 'loss' ? r.result : 'pending';
  const openedAtRaw = typeof r.openedAt === 'string'
    ? r.openedAt
    : typeof r.timestamp === 'string' ? r.timestamp : '';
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
    const raw: unknown = JSON.parse(stored);
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeTrade).filter((trade): trade is Trade => trade !== null);
  } catch (error) {
    console.error('Error reading trades:', error);
    return [];
  }
}

function writeAll(trades: Trade[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(trades));
}

function tradePayload(trade: Trade | NewTradeInput): Record<string, unknown> {
  return {
    platform: trade.platform,
    market: trade.market,
    tradeType: trade.tradeType,
    asset: trade.asset,
    timeframe: trade.timeframe,
    expiration: trade.expiration ?? null,
    direction: trade.direction,
    amount: trade.amount ?? null,
    currency: trade.currency ?? null,
    result: trade.result,
    reason: trade.reason,
    openedAt: trade.openedAt,
    ...(trade.entryScreenshot === undefined ? {} : { entryScreenshot: trade.entryScreenshot }),
    ...(trade.resultScreenshot === undefined ? {} : { resultScreenshot: trade.resultScreenshot }),
  };
}

async function parseResponse<T>(response: Response): Promise<T> {
  return readApiJson<T>(response);
}

export function useTrades(userId: number | undefined) {
  const { status, requestApi } = useAuth();
  const [trades, setTrades] = useState<Trade[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      if (userId === undefined || status === 'loading') {
        setTrades([]);
        setLoading(status === 'loading');
        return;
      }
      if (status === 'dev') {
        setTrades(readAll().filter((trade) => trade.userId === userId));
        setLoading(false);
        return;
      }
      if (status !== 'authenticated') {
        setTrades([]);
        setLoading(false);
        return;
      }

      try {
        const localTrades = readAll().filter((trade) => trade.userId === userId);
        for (const legacy of localTrades) {
          const response = await requestApi('/trades', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...tradePayload(legacy), legacyId: legacy.id }),
          });
          await parseResponse<Trade>(response);
          // Remove only after the server confirms this legacy row. If the
          // response was lost, the idempotent legacyId makes the retry safe.
          writeAll(readAll().filter((trade) => !(trade.userId === userId && trade.id === legacy.id)));
        }

        const serverTrades: Trade[] = [];
        let offset = 0;
        while (true) {
          const response = await requestApi('/trades?limit=100&offset=' + String(offset));
          const payload = await parseResponse<{ items: Trade[] }>(response);
          serverTrades.push(...payload.items);
          if (payload.items.length < 100) break;
          offset += 100;
        }
        if (!cancelled) setTrades(serverTrades);
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof ApiError ? cause.message : 'Не удалось загрузить сделки с сервера.');
          // Do not discard local data when the server or migration is unavailable.
          setTrades(readAll().filter((trade) => trade.userId === userId));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [userId, status, requestApi]);

  const saveToStorage = useCallback((newTrades: Trade[]) => {
    try {
      const allTrades = readAll().filter((trade) => trade.userId !== userId);
      writeAll([...allTrades, ...newTrades]);
    } catch (cause) {
      console.error('Error saving trades:', cause);
    }
  }, [userId]);

  const addTrade = useCallback(async (input: NewTradeInput): Promise<Trade | undefined> => {
    if (userId === undefined) return undefined;
    if (status === 'authenticated') {
      const response = await requestApi('/trades', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tradePayload(input)),
      });
      const created = await parseResponse<Trade>(response);
      setTrades((previous) => [created, ...previous.filter((trade) => trade.id !== created.id)]);
      return created;
    }
    if (status !== 'dev') return undefined;

    const created: Trade = {
      ...input,
      id: generateId(),
      userId,
      createdAt: new Date().toISOString(),
    };
    setTrades((previous) => {
      const updated = [created, ...previous];
      saveToStorage(updated);
      return updated;
    });
    return created;
  }, [userId, status, requestApi, saveToStorage]);

  const updateTrade = useCallback(async (tradeId: string, input: NewTradeInput): Promise<void> => {
    if (status === 'authenticated') {
      const response = await requestApi('/trades/' + encodeURIComponent(tradeId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tradePayload(input)),
      });
      const updatedTrade = await parseResponse<Trade>(response);
      setTrades((previous) => previous.map((trade) => trade.id === tradeId ? updatedTrade : trade));
      return;
    }
    if (status !== 'dev') return;
    setTrades((previous) => {
      const updated = previous.map((trade) => trade.id === tradeId ? { ...trade, ...input } : trade);
      saveToStorage(updated);
      return updated;
    });
  }, [status, requestApi, saveToStorage]);

  const deleteTrade = useCallback(async (tradeId: string): Promise<void> => {
    if (status === 'authenticated') {
      const response = await requestApi('/trades/' + encodeURIComponent(tradeId), { method: 'DELETE' });
      await parseResponse<{ deleted: boolean }>(response);
    } else if (status !== 'dev') {
      return;
    }
    setTrades((previous) => {
      const updated = previous.filter((trade) => trade.id !== tradeId);
      if (status === 'dev') saveToStorage(updated);
      return updated;
    });
  }, [status, requestApi, saveToStorage]);

  return { trades, addTrade, updateTrade, deleteTrade, loading, error };
}
