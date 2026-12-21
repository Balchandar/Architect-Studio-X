import { useRef } from 'react';
import {
  AlertTriangle,
  Download,
  FilePlus2,
  Upload,
  Moon,
  PanelLeft,
  PanelRight,
  Sun,
} from 'lucide-react';
import clsx from 'clsx';
import { useUIStore } from '@/store/uiStore';
import Logo from '@/components/branding/Logo';
import ProjectNameEdit from './ProjectNameEdit';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { exportWorkspace, importWorkspaceFile } from '@/store/workspaceSession';
import { WORKSPACE_FILE_EXTENSION } from '@/lib/workspace/format';

export default function TopBar() {
  const openNewProject = useUIStore((s) => s.openNewProject);
  const leftOpen = useUIStore((s) => s.leftPanelOpen);
  const rightOpen = useUIStore((s) => s.rightPanelOpen);
  const toggleLeft = useUIStore((s) => s.toggleLeftPanel);
  const toggleRight = useUIStore((s) => s.toggleRightPanel);
  const theme = useUIStore((s) => s.theme);
  const toggleTheme = useUIStore((s) => s.toggleTheme);
  const dirty = useUIStore((s) => s.dirty);
  const saveStatus = useWorkspaceStore((s) => s.status);
  const saveError = useWorkspaceStore((s) => s.lastError);
  const notices = useWorkspaceStore((s) => s.notices);
  const fileInput = useRef<HTMLInputElement>(null);

  const onNewProject = () => {
    if (dirty) {
      const ok = window.confirm(
        'Start a new project? The current project will be backed up in this browser; export it to keep a portable copy.',
      );
      if (!ok) return;
    }
    openNewProject();
  };

  return (
    <header className="h-12 shrink-0 flex items-center px-3 border-b border-line bg-bg-1/90 backdrop-blur z-30">
      <div className="flex items-center gap-2 pr-3 mr-1 border-r border-line">
        <Logo />
        <span className="text-[13px] font-semibold text-ink-0 tracking-tight">
          Architect Studio X
        </span>
      </div>

      <ProjectNameEdit />

      <div className="flex-1" />

      <div className="flex items-center gap-1 mr-2 text-[11px]">
        {(saveStatus === 'error' || saveStatus === 'blocked') && (
          <span className="inline-flex items-center gap-1 text-accent-red" title={saveError ?? ''}>
            <AlertTriangle className="w-3.5 h-3.5" />
            {saveStatus === 'blocked' ? 'Autosave paused' : 'Not saved'}
          </span>
        )}
        {saveStatus === 'saved' && <span className="text-ink-3">Saved locally</span>}
        {notices.length > 0 && saveStatus !== 'error' && saveStatus !== 'blocked' && (
          <span className="inline-flex items-center gap-1 text-accent-yellow" title={notices.slice(0, 20).join('\n')}>
            <AlertTriangle className="w-3.5 h-3.5" />
            {notices.length} notice{notices.length > 1 ? 's' : ''}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1">
        <button className="btn" onClick={() => exportWorkspace()} title="Export workspace as a portable .asx file">
          <Download className="w-3.5 h-3.5" />
          Export
        </button>
        <button className="btn" onClick={() => fileInput.current?.click()} title="Open a .asx workspace file">
          <Upload className="w-3.5 h-3.5" />
          Import
        </button>
        <input
          ref={fileInput}
          type="file"
          accept={`${WORKSPACE_FILE_EXTENSION},application/json`}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            if (dirty && !window.confirm('Importing replaces the open project (it will be backed up first). Continue?')) return;
            void importWorkspaceFile(f);
          }}
        />
        <button
          className="btn"
          onClick={onNewProject}
          title="Start a new project"
        >
          <FilePlus2 className="w-3.5 h-3.5 text-accent-violet" />
          New Project
        </button>
      </div>

      <div className="ml-3 flex items-center gap-0.5 pl-2 border-l border-line">
        <PanelToggle
          icon={PanelLeft}
          active={leftOpen}
          onClick={toggleLeft}
          label={leftOpen ? 'Collapse left panel' : 'Expand left panel'}
        />
        <PanelToggle
          icon={PanelRight}
          active={rightOpen}
          onClick={toggleRight}
          label={rightOpen ? 'Collapse right panel' : 'Expand right panel'}
        />
        <button
          className="btn-ghost btn !px-2"
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          onClick={toggleTheme}
        >
          {theme === 'dark' ? (
            <Sun className="w-3.5 h-3.5" />
          ) : (
            <Moon className="w-3.5 h-3.5" />
          )}
        </button>
      </div>
    </header>
  );
}

function PanelToggle({
  icon: Icon,
  active,
  onClick,
  label,
}: {
  icon: typeof PanelLeft;
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      className={clsx(
        'btn-ghost btn !px-2 transition-colors',
        active ? 'text-ink-0' : 'text-ink-3',
      )}
      title={label}
      onClick={onClick}
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  );
}
