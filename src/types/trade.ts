export interface Trade {
  id: string;
  userId: number;
  pair: string;
  timestamp: string;
  direction: 'buy' | 'sell';
  reason: string;
  entryScreenshot?: string;
  resultScreenshot?: string;
  createdAt: string;
}

export interface TelegramUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
}
