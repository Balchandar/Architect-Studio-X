import { useUIStore } from '@/store/uiStore';
import VersionHistoryView from './bottom/VersionHistoryView';
import JsonStateView from './bottom/JsonStateView';
import DiffViewerView from './bottom/DiffViewerView';
import EventLogView from './bottom/EventLogView';
import { Minus, Plus } from 'lucide-react';

const TABS = [
  { value: 'history', label: 'Versions' },
  { value: 'json', label: 'JSON' },
  { value: 'diff', label: 'Diff' },
  { value: 'events', label: 'Activity' },
] as const;

export default function BottomPanel() {
  const tab = useUIStore((s) => s.bottomTab);
  const setTab = useUIStore((s) => s.setBottomTab);
  const open = useUIStore((s) => s.bottomPanelOpen);
  const toggle = useUIStore((s) => s.toggleBottomPanel);

  return (
    <div className="flex flex-col shrink-0 surface">
      <div className="flex items-center px-3 h-11 shrink-0">
        <div className="segmented" role="tablist">
          {TABS.map((t) => {
            const active = tab === t.value && open;
            return (
              <button
                key={t.value}
                role="tab"
                aria-selected={active}
                data-active={active}
                onClick={() => {
                  if (tab === t.value && open) {
                    toggle();
                  } else {
                    setTab(t.value);
                  }
                }}
                className="segmented-item"
              >
                {t.label}
              </button>
            );
          })}
        </div>
        <div className="flex-1" />
        <button onClick={toggle} className="icon-btn" title={open ? 'Collapse' : 'Expand'} aria-label={open ? 'Collapse panel' : 'Expand panel'}>
          {open ? <Minus className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
        </button>
      </div>
      {open && (
        <div className="h-[240px] border-t border-line/60 overflow-hidden">
          {tab === 'history' && <VersionHistoryView />}
          {tab === 'json' && <JsonStateView />}
          {tab === 'diff' && <DiffViewerView />}
          {tab === 'events' && <EventLogView />}
        </div>
      )}
    </div>
  );
}
