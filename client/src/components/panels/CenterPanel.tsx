import clsx from 'clsx';
import ArchitectureCanvas from '@/components/canvas/ArchitectureCanvas';
import DataFlowView from './DataFlowView';
import { useUIStore } from '@/store/uiStore';
import { Building2, Workflow } from 'lucide-react';

const TABS = [
  { value: 'canvas' as const, label: 'Architecture', icon: Building2 },
  { value: 'dataflow' as const, label: 'Data flow', icon: Workflow },
];

export default function CenterPanel() {
  const tab = useUIStore((s) => s.centerTab);
  const setTab = useUIStore((s) => s.setCenterTab);
  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 surface">
      <div className="h-12 shrink-0 flex items-center px-3">
        <div className="segmented" role="tablist">
          {TABS.map((t) => {
            const active = tab === t.value;
            const Icon = t.icon;
            return (
              <button
                key={t.value}
                role="tab"
                aria-selected={active}
                data-active={active}
                onClick={() => setTab(t.value)}
                className="segmented-item"
              >
                <Icon className={clsx('w-3.5 h-3.5', active && 'text-accent-violet')} />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex-1 relative bg-canvas border-t border-line/60">
        {tab === 'canvas' ? <ArchitectureCanvas /> : <DataFlowView />}
      </div>
    </div>
  );
}
