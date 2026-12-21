import { create } from 'zustand';

export type PersistenceStatus = 'idle' | 'saving' | 'saved' | 'error' | 'blocked';

interface WorkspaceState {
  projectId: string;
  createdAt: string;
  status: PersistenceStatus;
  lastSavedAt: string | null;
  lastError: string | null;
  /** Load-time problems the user should know about (recovery, migration). */
  notices: string[];
  set: (patch: Partial<Omit<WorkspaceState, 'set'>>) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  projectId: '',
  createdAt: '',
  status: 'idle',
  lastSavedAt: null,
  lastError: null,
  notices: [],
  set: (patch) => set(patch),
}));
