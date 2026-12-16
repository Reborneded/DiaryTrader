import { useState } from 'react';
import { Header } from './Header';
import { BottomNav, type TabKey } from './BottomNav';
import { JournalPage } from '../pages/JournalPage';
import { SettingsPage } from '../pages/SettingsPage';
import { PlaceholderPage } from '../pages/PlaceholderPage';
import { useTelegram } from '../hooks/useTelegram';

export function AppShell() {
  const { isReady } = useTelegram();
  const [tab, setTab] = useState<TabKey>('journal');

  if (!isReady) {
    return (
      <div className="flex items-center justify-center min-h-screen" style={{ backgroundColor: 'var(--bg)' }}>
        <div
          className="w-8 h-8 border-2 rounded-full animate-spin"
          style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }}
        />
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
