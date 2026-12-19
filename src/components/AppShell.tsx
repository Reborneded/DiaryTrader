import { useEffect, useRef, useState } from 'react';
import { Header } from './Header';
import { BottomNav, type TabKey } from './BottomNav';
import { JournalPage } from '../pages/JournalPage';
import { SettingsPage } from '../pages/SettingsPage';
import { PlaceholderPage } from '../pages/PlaceholderPage';
import { useTelegram } from '../hooks/useTelegram';
import { useAuth } from '../auth/AuthProvider';

export function AppShell() {
  const { isReady, isTelegram } = useTelegram();
  const { status, error, sendProductEvent } = useAuth();
  const [tab, setTab] = useState<TabKey>('journal');
  const reportedTabRef = useRef<TabKey | null>(null);

  useEffect(() => {
    if (status !== 'authenticated' || reportedTabRef.current === tab) return;
    reportedTabRef.current = tab;
    void sendProductEvent('section_viewed', tab);
  }, [status, tab, sendProductEvent]);

  if (!isReady || (isTelegram && status === 'loading')) {
    return (
      <div className="flex items-center justify-center min-h-screen" style={{ backgroundColor: 'var(--bg)' }}>
        <div
          className="w-8 h-8 border-2 rounded-full animate-spin"
          style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }}
        />
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen px-6 text-center" style={{ backgroundColor: 'var(--bg)', color: 'var(--text)' }}>
        <h1 className="text-lg font-semibold mb-2">Не удалось войти в DiaryTrader</h1>
        <p className="text-sm mb-5" style={{ color: 'var(--hint)' }}>{error}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-xl px-5 py-3 text-white font-medium"
          style={{ backgroundColor: 'var(--primary)' }}
        >
          Повторить
        </button>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--bg)' }}>
      <Header />

      <main className="flex-1">
        {tab === 'journal' && <JournalPage />}
        {tab === 'analytics' && <PlaceholderPage />}
        {tab === 'calendar' && <PlaceholderPage />}
        {tab === 'settings' && <SettingsPage />}
      </main>

      <BottomNav active={tab} onChange={setTab} />
    </div>
  );
}
