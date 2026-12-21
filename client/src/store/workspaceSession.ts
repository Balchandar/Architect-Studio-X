// Workspace session: glue between the persistence layer (lib/workspace) and
// the Zustand stores. Owns load-on-start, autosave, export/import, the
// pre-reset backup, multi-tab protection and audit hooks for document-level
// events. No React imports — callable from components and tests alike.

import { buildDocument, parseWorkspace } from '@/lib/workspace/codec';
import { newProjectId } from '@/lib/workspace/migrate';
import {
  KEYS,
  LocalStorageWorkspacePersistence,
  downloadWorkspace,
  type WorkspacePersistence,
} from '@/lib/workspace/persistence';
import type { WorkspaceContent, WorkspaceDocument } from '@/lib/workspace/format';
import type { ArchitectureGraph } from '@/types/graph';
import { useGraphStore } from './graphStore';
import { useVersionStore } from './versionStore';
import { useADRStore } from './adrStore';
import { useIntentStore } from './intentStore';
import { useMutationStore } from './mutationStore';
import { useUIStore } from './uiStore';
import { useAuditStore } from './auditStore';
import { useWorkspaceStore } from './workspaceStore';
import { useInsightsStore } from './insightsStore';

let persistence: WorkspacePersistence | null = null;
function store(): WorkspacePersistence {
  if (!persistence) persistence = new LocalStorageWorkspacePersistence(window.localStorage);
  return persistence;
}

/** For tests: swap in a memory-backed adapter. */
export function setPersistence(p: WorkspacePersistence) {
  persistence = p;
}

export function currentContent(): WorkspaceContent {
  const i = useIntentStore.getState();
  return {
    graph: useGraphStore.getState().graph,
    versions: useVersionStore.getState().versions,
    events: useVersionStore.getState().events,
    adrDrafts: useADRStore.getState().drafts,
    intent: {
      businessGoal: i.businessGoal,
      constraints: i.constraints,
      compliance: i.compliance,
      preferredStack: i.preferredStack,
      avoid: i.avoid,
      budget: i.budget,
      scaleUsers: i.scaleUsers,
      scalePeakRps: i.scalePeakRps,
      teamStrong: i.teamStrong,
      teamMedium: i.teamMedium,
      deploymentTargets: i.deploymentTargets,
      model: i.model,
    },
    plannerPrompt: useMutationStore.getState().plannerPrompt,
    audit: useAuditStore.getState().events,
  };
}

export function currentDocument(): WorkspaceDocument {
  const ws = useWorkspaceStore.getState();
  return buildDocument(currentContent(), { projectId: ws.projectId, createdAt: ws.createdAt });
}

/** Replace every store with the contents of a document (open / import / recover). */
function hydrate(doc: WorkspaceDocument) {
  const c = doc.content;
  useGraphStore.getState().selectNode(null);
  useGraphStore.getState().highlight([]);
  useGraphStore.getState().setGraph(c.graph, { lineage: 'new' });
  useVersionStore.setState({
    versions: c.versions,
    events: c.events,
    compareLeftId: c.versions.at(-2)?.id ?? null,
    compareRightId: c.versions.at(-1)?.id ?? null,
  });
  useADRStore.setState({ drafts: c.adrDrafts });
  useIntentStore.setState(c.intent);
  useMutationStore.getState().clearAll();
  useMutationStore.setState({ plannerPrompt: c.plannerPrompt });
  useAuditStore.getState().hydrate(c.audit, doc.projectId);
  useInsightsStore.getState().markIdle();
  useWorkspaceStore.getState().set({ projectId: doc.projectId, createdAt: doc.createdAt });
  useUIStore.getState().setDirty(false);
}

function startFresh() {
  const projectId = newProjectId();
  const createdAt = new Date().toISOString();
  useWorkspaceStore.getState().set({ projectId, createdAt });
  useAuditStore.getState().hydrate([], projectId);
  useAuditStore.getState().append({ type: 'document.created', evidence: { kind: 'blank' } });
}

// ---- Autosave ---------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let lastErrorKind: string | null = null;

export function saveNow(): boolean {
  const ws = useWorkspaceStore.getState();
  if (ws.status === 'blocked' || !ws.projectId) return false;
  ws.set({ status: 'saving' });
  const out = store().save(currentDocument());
  if (out.ok) {
    lastErrorKind = null;
    useWorkspaceStore.getState().set({ status: 'saved', lastSavedAt: new Date().toISOString(), lastError: null });
    return true;
  }
  useWorkspaceStore.getState().set({ status: 'error', lastError: out.error.message });
  if (lastErrorKind !== out.error.kind) {
    lastErrorKind = out.error.kind;
    useUIStore.getState().showToast(`Workspace NOT saved: ${out.error.message}`, 'error');
  }
  return false;
}

function schedule(delay = 750) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    saveNow();
  }, delay);
}

/**
 * Load the persisted workspace (with recovery) and start autosave.
 * Idempotent; returns an unsubscribe function.
 */
export function initWorkspaceSession(): () => void {
  if (started) return () => {};
  started = true;

  const out = store().load();
  if (out.doc) {
    hydrate(out.doc);
    if (out.source !== 'primary') {
      useAuditStore.getState().append({
        type: out.source === 'legacy-v1' ? 'document.imported' : 'document.recovered',
        actorType: 'system',
        evidence: { source: out.source, failures: out.failures.map((f) => f.error.kind) },
      });
      if (out.source !== 'legacy-v1') {
        useVersionStore.getState().pushEvent('workspace.recovered', `Workspace recovered from ${out.source} copy`, 'system');
      }
    }
  } else {
    startFresh();
  }
  const notices = [...out.failures.map((f) => `${f.slot}: ${f.error.message}`), ...out.warnings];
  useWorkspaceStore.getState().set({ notices });
  if (out.failures.length) {
    useUIStore
      .getState()
      .showToast(
        out.doc
          ? `Stored workspace was damaged; recovered from ${out.source} copy. The damaged copy was kept for recovery.`
          : 'Stored workspace could not be read; it was kept aside (not deleted). Starting a new project.',
        'warning',
      );
  } else if (out.source === 'legacy-v1') {
    useUIStore.getState().showToast('Workspace upgraded to format v2', 'info');
  }
  // A migrated or recovered document is written back immediately (the
  // damaged copy is already quarantined) so the primary slot is healthy.
  if (out.doc && out.source !== 'primary') saveNow();

  // Audit hook for direct (non-plan) semantic edits.
  const unsubCommit = useGraphStore.subscribe((s, prev) => {
    if (s.lastCommit && s.lastCommit !== prev.lastCommit && !s.lastCommit.planId) {
      const { mutations, result } = s.lastCommit;
      useAuditStore.getState().append({
        type: 'graph.mutated',
        mutationIds: mutations.map((m) => m.id),
        previousRevision: (result.revision ?? 1) - 1,
        newRevision: result.revision,
        beforeHash: result.beforeHash,
        afterHash: result.afterHash,
        evidence: { actions: mutations.map((m) => m.action) },
      });
    }
  });

  const unsubs = [
    useGraphStore.subscribe((s, p) => {
      if (s.graph !== p.graph) schedule();
    }),
    useVersionStore.subscribe(() => schedule()),
    useADRStore.subscribe(() => schedule()),
    useIntentStore.subscribe(() => schedule()),
    useMutationStore.subscribe((s, p) => {
      if (s.plannerPrompt !== p.plannerPrompt) schedule(1500);
    }),
    useAuditStore.subscribe(() => schedule()),
  ];

  // Multi-tab protection: if another tab writes the workspace, stop
  // autosaving here instead of silently overwriting its work.
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEYS.primary || e.newValue === null) return;
    const other = parseWorkspace(e.newValue);
    useWorkspaceStore.getState().set({
      status: 'blocked',
      lastError: 'This workspace was changed in another tab. Autosave is paused here; reload to continue, or export this tab’s copy.',
    });
    useUIStore
      .getState()
      .showToast(
        other.ok && other.doc.projectId !== useWorkspaceStore.getState().projectId
          ? 'Another tab opened a different project. Autosave paused in this tab.'
          : 'Workspace changed in another tab. Autosave paused in this tab.',
        'warning',
      );
  };
  const onUnload = () => {
    if (timer) {
      clearTimeout(timer);
      saveNow();
    }
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener('beforeunload', onUnload);

  return () => {
    started = false;
    unsubCommit();
    unsubs.forEach((u) => u());
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('beforeunload', onUnload);
    if (timer) clearTimeout(timer);
  };
}

// ---- Document lifecycle -------------------------------------------------

/** Back up the open project so a reset/import can never lose it. */
function backupCurrent(): boolean {
  const g = useGraphStore.getState().graph;
  if (g.services.length === 0 && useVersionStore.getState().versions.length === 0) return true;
  const out = store().backup(currentDocument());
  if (!out.ok) {
    useUIStore.getState().showToast(`Could not back up current project: ${out.error.message}`, 'error');
  }
  return out.ok;
}

/**
 * Start a new project. The previous project is backed up first; if the
 * backup fails, the user is asked to export before continuing.
 */
export function startNewProject(graph: ArchitectureGraph, opts: { keepIntent: boolean; label: string; meta?: Record<string, unknown> }): boolean {
  if (!backupCurrent()) {
    const proceed = window.confirm(
      'The current project could not be backed up (browser storage full?). Export it first to avoid losing it. Continue anyway?',
    );
    if (!proceed) return false;
  }
  const projectId = newProjectId();
  const createdAt = new Date().toISOString();
  useGraphStore.getState().selectNode(null);
  useGraphStore.getState().selectConnection(null);
  useGraphStore.getState().highlight([]);
  useGraphStore.getState().setGraph(graph, { lineage: 'new' });
  useVersionStore.getState().clearAll();
  useMutationStore.getState().clearAll();
  useADRStore.getState().clearAll();
  if (!opts.keepIntent) useIntentStore.getState().clearInputs();
  useInsightsStore.getState().markIdle();
  useWorkspaceStore.getState().set({ projectId, createdAt, notices: [] });
  useAuditStore.getState().hydrate([], projectId);
  useAuditStore.getState().append({ type: 'document.created', evidence: opts.meta });
  useUIStore.getState().setDirty(false);
  useVersionStore.getState().pushEvent('graph.template_loaded', opts.label, 'user', opts.meta);
  // Persist immediately so the new project replaces the old one in the
  // primary slot only after the backup above succeeded.
  saveNow();
  return true;
}

export function exportWorkspace(): string {
  const name = downloadWorkspace(currentDocument());
  useUIStore.getState().showToast(`Exported ${name}`, 'success');
  return name;
}

export async function importWorkspaceFile(file: File): Promise<boolean> {
  const text = await file.text();
  const parsed = parseWorkspace(text);
  if (!parsed.ok) {
    const detail = parsed.error.details?.length ? ` (${parsed.error.details.slice(0, 3).join('; ')})` : '';
    useUIStore.getState().showToast(`Import failed — ${parsed.error.message}${detail}`, 'error');
    return false;
  }
  if (!backupCurrent()) {
    if (!window.confirm('Could not back up the current project. Import anyway?')) return false;
  }
  hydrate(parsed.doc);
  useAuditStore.getState().append({
    type: 'document.imported',
    evidence: { file: file.name, migratedFrom: parsed.migratedFrom ?? null, warnings: parsed.warnings.length },
  });
  useVersionStore.getState().pushEvent('workspace.imported', `Imported ${file.name}`, 'user');
  useWorkspaceStore.getState().set({ notices: parsed.warnings, status: 'idle' });
  saveNow();
  useUIStore
    .getState()
    .showToast(
      parsed.warnings.length ? `Imported with ${parsed.warnings.length} warning(s) — see workspace notices` : `Imported ${file.name}`,
      parsed.warnings.length ? 'warning' : 'success',
    );
  return true;
}
