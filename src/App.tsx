import { useState } from 'react';
import { Header } from './components/Header';
import { TradeList } from './components/TradeList';
import { AddTradeModal } from './components/AddTradeModal';
import { useTelegram } from './hooks/useTelegram';
import { useTrades } from './hooks/useTrades';
import { Plus } from 'lucide-react';

function App() {
  const { user, isReady, hapticFeedback } = useTelegram();
  const { trades, addTrade, deleteTrade } = useTrades(user?.id);
  const [isModalOpen, setIsModalOpen] = useState(false);

  if (!isReady) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="w-8 h-8 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      
      <main className="flex-1 pt-4">
        <TradeList trades={trades} onDelete={deleteTrade} />
      </main>

      {/* FAB - Кнопка добавления */}
      <button
        onClick={() => {
          hapticFeedback('medium');
          setIsModalOpen(true);
        }}
        className="fixed bottom-6 right-6 w-14 h-14 rounded-full bg-gradient-to-br from-blue-500 to-purple-600 text-white shadow-xl shadow-blue-500/30 flex items-center justify-center transition-all active:scale-90 hover:shadow-2xl hover:shadow-blue-500/40 z-40"
      >
        <Plus size={28} strokeWidth={2.5} />
      </button>

      {/* Модальное окно */}
      <AddTradeModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onSubmit={(data) => addTrade(data)}
      />
    </div>
  );
}

export default App;
