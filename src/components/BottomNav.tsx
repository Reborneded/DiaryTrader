import { BookOpen, BarChart3, CalendarDays, Settings as SettingsIcon } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';
import type { TranslationKey } from '../i18n/translations';

export type TabKey = 'journal' | 'analytics' | 'calendar' | 'settings';

interface TabDef {
  key: TabKey;
  labelKey: TranslationKey;
  Icon: typeof BookOpen;
}

const TABS: TabDef[] = [
  { key: 'journal', labelKey: 'nav.journal', Icon: BookOpen },
  { key: 'analytics', labelKey: 'nav.analytics', Icon: BarChart3 },
  { key: 'calendar', labelKey: 'nav.calendar', Icon: CalendarDays },
  { key: 'settings', labelKey: 'nav.settings', Icon: SettingsIcon },
];

interface BottomNavProps {
  active: TabKey;
  onChange: (tab: TabKey) => void;
}

export function BottomNav({ active, onChange }: BottomNavProps) {
  const { t } = useI18n();

  return (
    <nav
      className="fixed bottom-0 left-0 right-0 z-30 border-t safe-bottom"
      style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-stretch justify-around max-w-md mx-auto">
        {TABS.map(({ key, labelKey, Icon }) => {
          const isActive = active === key;
          return (
            <button
              key={key}
              onClick={() => onChange(key)}
              className="flex-1 flex flex-col items-center gap-1 py-2 transition-colors"
              style={{ color: isActive ? 'var(--primary)' : 'var(--hint)' }}
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon size={20} strokeWidth={isActive ? 2.5 : 2} />
              <span className="text-[10px] font-medium">{t(labelKey)}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
