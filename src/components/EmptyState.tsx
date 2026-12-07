import { BookOpen } from 'lucide-react';

export function EmptyState() {
  return (
    <div className="flex flex-col items-center justify-center py-16 px-8 text-center">
      <div className="w-20 h-20 rounded-full bg-blue-500/10 flex items-center justify-center mb-6">
        <BookOpen size={36} className="text-blue-400" />
      </div>
      <h3 className="text-lg font-semibold mb-2">Дневник пуст</h3>
      <p className="text-sm opacity-50 max-w-[250px] leading-relaxed">
        Нажмите кнопку «+» ниже, чтобы записать вашу первую сделку и начать вести дневник трейдера
      </p>
    </div>
  );
}
