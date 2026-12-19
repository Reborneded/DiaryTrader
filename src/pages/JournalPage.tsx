import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useTelegram } from '../hooks/useTelegram';
import { useTrades } from '../hooks/useTrades';
import { TradeList } from '../components/TradeList';
import { AddTradeModal } from '../components/AddTradeModal';
import type { Trade, NewTradeInput } from '../types/trade';
import { useI18n } from '../i18n/I18nProvider';

export function JournalPage() {
  const { user, hapticFeedback } = useTelegram();
  const { t } = useI18n();
  const { trades, addTrade, updateTrade, deleteTrade, loading, error } = useTrades(user?.id);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingTrade, setEditingTrade] = useState<Trade | undefined>();

  const closeModal = () => {
    setIsModalOpen(false);
    setEditingTrade(undefined);
  };

  const submitTrade = async (data: NewTradeInput) => {
    if (editingTrade) await updateTrade(editingTrade.id, data);
    else await addTrade(data);
  };

  return (
    <div className="pt-4">
      {loading && (
        <div className="px-4 py-8 text-center text-sm" style={{ color: 'var(--hint)' }}>
          {t('journal.loading')}
        </div>
      )}
      {error && (
        <div className="mx-4 mb-4 rounded-xl p-3 text-sm" style={{ backgroundColor: 'var(--surface-2)', color: 'var(--danger)' }}>
          {t('journal.load.error')}
        </div>
      )}
      {!loading && <TradeList trades={trades} onDelete={deleteTrade} onEdit={(trade) => {
        setEditingTrade(trade);
        setIsModalOpen(true);
      }} />}

      <button
        onClick={() => {
          hapticFeedback('medium');
          setEditingTrade(undefined);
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
        onClose={closeModal}
        initialTrade={editingTrade}
        onSubmit={submitTrade}
      />
    </div>
  );
}
