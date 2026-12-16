import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTelegram } from '../hooks/useTelegram';
import { useTrades } from '../hooks/useTrades';
import { TradeList } from '../components/TradeList';
import { AddTradeModal } from '../components/AddTradeModal';

export function JournalPage() {
  const { user, hapticFeedback } = useTelegram();
  const { trades, addTrade, deleteTrade } = useTrades(user?.id);
  const [isModalOpen, setIsModalOpen] = useState(false);

  return (
    <div className="pt-4">
      <TradeList trades={trades} onDelete={deleteTrade} />

      {/* FAB */}
      <button
        onClick={() => {
          hapticFeedback('medium');
          setIsModalOpen(true);
        }}
        className="fixed bottom-20 right-6 w-14 h-14 rounded-full text-white shadow-xl flex items-center justify-center transition-all active:scale-90 z-40"
        style={{ background: 'linear-gradient(135deg, var(--primary), #8b5cf6)' }}
        aria-label="add trade"
      >
        <Plus size={28} strokeWidth={2.5} />
      </button>

      <AddTradeModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onSubmit={(data) => addTrade(data)}
      />
    </div>
  );
}
