import { useEffect } from 'react';
import TopBar from '@/components/layout/TopBar';
import SideRail from '@/components/layout/SideRail';
import LeftPanel from '@/components/panels/LeftPanel';
import CenterPanel from '@/components/panels/CenterPanel';
import RightPanel from '@/components/panels/RightPanel';
import BottomPanel from '@/components/panels/BottomPanel';
import Toast from '@/components/common/Toast';
import MutationApprovalModal from '@/components/panels/MutationApprovalModal';
import NewProjectModal from '@/components/layout/NewProjectModal';
import SettingsModal from '@/components/layout/SettingsModal';
import ComposeBar from '@/components/compose/ComposeBar';
import { useUIStore } from '@/store/uiStore';
import { useGraphStore } from '@/store/graphStore';
import { initWorkspaceSession } from '@/store/workspaceSession';

export default function App() {
  const leftOpen = useUIStore((s) => s.leftPanelOpen);
  const rightOpen = useUIStore((s) => s.rightPanelOpen);
  const theme = useUIStore((s) => s.theme);

  // Apply theme class to <html> so CSS overrides target light mode.
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'light') root.classList.add('light');
    else root.classList.remove('light');
  }, [theme]);

  // Load the persisted workspace (validated, migrated, recovered if needed)
  // and start autosave. Persistence errors are surfaced, never swallowed.
  useEffect(() => initWorkspaceSession(), []);

  // Mark workspace as dirty on graph changes (manual edits).
  useEffect(() => {
    let prev = useGraphStore.getState().graph;
    const unsub = useGraphStore.subscribe((s) => {
      if (s.graph !== prev) {
        prev = s.graph;
        if (s.graph.services.length > 0) {
          useUIStore.getState().setDirty(true);
        }
      }
    });
    return unsub;
  }, []);

  return (
    <div className="h-full w-full flex flex-col bg-bg-0 text-ink-1 overflow-hidden">
      <TopBar />
      <div className="flex-1 flex min-h-0">
        <SideRail />
        {/* Left panel wrapper animates width; inner content stays at a
            fixed width so children don't reflow during the transition. */}
        <aside
          className="shrink-0 overflow-hidden transition-[width] duration-200 ease-out border-r border-line bg-bg-1"
          style={{ width: leftOpen ? 300 : 0 }}
          aria-hidden={!leftOpen}
        >
          <div className="w-[300px] h-full min-h-0 flex flex-col">
            <LeftPanel />
          </div>
        </aside>
        <main className="flex-1 flex flex-col min-w-0 min-h-0">
          <CenterPanel />
          <BottomPanel />
          <ComposeBar />
        </main>
        <aside
          className="shrink-0 overflow-hidden transition-[width] duration-200 ease-out border-l border-line bg-bg-1"
          style={{ width: rightOpen ? 330 : 0 }}
          aria-hidden={!rightOpen}
        >
          <div className="w-[330px] h-full min-h-0 flex flex-col">
            <RightPanel />
          </div>
        </aside>
      </div>
      <Toast />
      <MutationApprovalModal />
      <NewProjectModal />
      <SettingsModal />
    </div>
  );
}
