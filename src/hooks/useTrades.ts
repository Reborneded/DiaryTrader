import { useState, useEffect, useCallback } from 'react';
import { Trade } from '../types/trade';

const STORAGE_KEY = 'trader_diary_trades';

export function useTrades(userId: number | undefined) {
  const [trades, setTrades] = useState<Trade[]>([]);

  // Загрузка сделок из localStorage
  useEffect(() => {
    if (userId === undefined) return;
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const allTrades: Trade[] = JSON.parse(stored);
        // Фильтруем сделки только для текущего пользователя
        setTrades(allTrades.filter(t => t.userId === userId));
      }
    } catch (e) {
      console.error('Error loading trades:', e);
    }
  }, [userId]);

  // Сохранение в localStorage
  const saveToStorage = useCallback((newTrades: Trade[]) => {
    try {
      // Получаем все сделки из хранилища
      const stored = localStorage.getItem(STORAGE_KEY);
      let allTrades: Trade[] = stored ? JSON.parse(stored) : [];
      
      // Заменяем сделки текущего пользователя
      allTrades = allTrades.filter(t => t.userId !== userId);
      allTrades = [...allTrades, ...newTrades];
      
      localStorage.setItem(STORAGE_KEY, JSON.stringify(allTrades));
    } catch (e) {
      console.error('Error saving trades:', e);
    }
  }, [userId]);

  // Добавить сделку
  const addTrade = useCallback((trade: Omit<Trade, 'id' | 'userId' | 'createdAt'>) => {
    if (userId === undefined) return;
    
    const newTrade: Trade = {
      ...trade,
      id: crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).substr(2),
      userId,
      createdAt: new Date().toISOString(),
    };

    setTrades(prev => {
      const updated = [newTrade, ...prev];
      saveToStorage(updated);
      return updated;
    });

    return newTrade;
  }, [userId, saveToStorage]);

  // Удалить сделку
  const deleteTrade = useCallback((tradeId: string) => {
    setTrades(prev => {
      const updated = prev.filter(t => t.id !== tradeId);
      saveToStorage(updated);
      return updated;
    });
  }, [saveToStorage]);

  return { trades, addTrade, deleteTrade };
}
