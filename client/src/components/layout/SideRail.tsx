import {
  Box,
  FileText,
  Layers,
  Settings,
  ShieldCheck,
  TrendingUp,
  Workflow,
} from 'lucide-react';
import clsx from 'clsx';
import { useState } from 'react';
import { useUIStore } from '@/store/uiStore';

const items = [
  { icon: Layers, label: 'Architecture' },
  { icon: FileText, label: 'Documents' },
  { icon: Workflow, label: 'Flows' },
  { icon: ShieldCheck, label: 'Security' },
  { icon: Box, label: 'Components' },
  { icon: TrendingUp, label: 'Insights' },
];

export default function SideRail() {
  const [active, setActive] = useState(0);
  const openSettings = useUIStore((s) => s.openSettings);

  return (
    <aside className="w-14 shrink-0 flex flex-col items-center pt-1 pb-1 gap-1">
      {items.map((it, i) => {
        const Icon = it.icon;
        const isActive = i === active;
        return (
          <button
            key={it.label}
            title={it.label}
            onClick={() => setActive(i)}
            className={clsx(
              'relative w-9 h-9 inline-flex items-center justify-center rounded-lg text-ink-2 hover:text-ink-0 hover:bg-bg-3 transition-colors',
              isActive && 'text-accent-violet bg-panel shadow-control border border-line/70',
            )}
          >
            <Icon className="w-[18px] h-[18px]" />
          </button>
        );
      })}
      <div className="flex-1" />
      <button
        className="w-9 h-9 inline-flex items-center justify-center rounded-md text-ink-2 hover:text-ink-0 hover:bg-bg-3 transition-colors"
        title="Settings"
        onClick={openSettings}
      >
        <Settings className="w-[18px] h-[18px]" />
      </button>
    </aside>
  );
}
