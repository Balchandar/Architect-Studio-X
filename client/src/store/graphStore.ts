import { create } from 'zustand';
import type { ArchitectureGraph, Connection, ServiceNode } from '@/types/graph';
import type { GraphMutation, MutationPlan, MutationResult } from '@/types/mutations';
import { applyLayout } from '@/lib/graph/layout';
import { applyPlan, commitMutations, createMutation } from '@/lib/graph/mutations';
import { graphRevision } from '@/lib/graph/integrity';

/** Build a fresh, empty graph for "New Project" workflows. */
export function createEmptyGraph(name = 'Untitled Project'): ArchitectureGraph {
  const now = new Date().toISOString();
  return {
    metadata: { name, description: '', createdAt: now, updatedAt: now, revision: 0 },
    services: [],
    connections: [],
    constraints: [],
    decisions: [],
  };
}

const HISTORY_LIMIT = 50;

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x));
}

interface GraphState {
  graph: ArchitectureGraph;
  /** Monotonic counter bumped on every *semantic* graph change (services,
   *  connections, constraints, decisions, name). Purely cosmetic updates —
   *  node drags, auto-layout — deliberately leave it untouched so downstream
   *  subscribers (e.g. the insights store) can ignore them. */
  semanticRev: number;
  /** Last committed semantic change (for audit subscribers). */
  lastCommit: {
    seq: number;
    mutations: GraphMutation[];
    result: MutationResult;
    planId?: string;
  } | null;
  selectedNodeId: string | null;
  selectedConnectionId: string | null;
  highlightedNodeIds: string[];

  /** Past + future graph snapshots. Pushed BEFORE every structural change.
   *  Cosmetic position updates do not push history. */
  past: ArchitectureGraph[];
  future: ArchitectureGraph[];

  // Source-of-truth API. Semantic edits go through the executor
  // (apply*ToGraph and the convenience wrappers). `setGraph` is the one
  // DOCUMENT REPLACEMENT path (new project, template, restore, load, undo of
  // an applied plan) — it swaps which document is open rather than editing
  // it, and is recorded as an event by its callers.
  //   lineage 'new'      → a new project; revision taken from the incoming graph
  //   lineage 'continue' → same project; revision = current + 1 (monotonic)
  setGraph: (
    graph: ArchitectureGraph,
    opts?: { history?: boolean; lineage?: 'new' | 'continue' },
  ) => void;
  setGraphName: (name: string) => void;
  autoLayout: () => void;
  selectNode: (id: string | null) => void;
  selectConnection: (id: string | null) => void;
  highlight: (ids: string[]) => void;
  resetHistory: () => void;

  // The mutation pipeline. These are the ONLY graph-mutating entry points.
  applyMutationToGraph: (mutation: GraphMutation) => MutationResult;
  applyMutationsToGraph: (mutations: GraphMutation[]) => MutationResult;
  applyPlanToGraph: (plan: MutationPlan) => MutationResult;

  undo: () => boolean;
  redo: () => boolean;
  canUndo: () => boolean;
  canRedo: () => boolean;

  // Convenience wrappers used by the canvas / inspector. They build a
  // typed mutation under the hood so the executor stays the single path.
  addService: (partial?: Partial<ServiceNode>) => string;
  removeService: (id: string) => void;
  updateService: (id: string, patch: Partial<ServiceNode>) => void;
  setNodePosition: (id: string, pos: { x: number; y: number }) => void;
  addConnection: (partial: Omit<Connection, 'id'> & { id?: string }) => string;
  removeConnection: (id: string) => void;
  updateConnection: (id: string, patch: Partial<Connection>) => void;
}

const initialGraph = createEmptyGraph();

export const useGraphStore = create<GraphState>((set, get) => {
  /**
   * Push the current graph onto the past stack and clear the redo stack.
   * Called before any structural mutation; positional-only updates skip it.
   */
  function pushHistory() {
    const current = get().graph;
    set((s) => ({
      past: [...s.past, clone(current)].slice(-HISTORY_LIMIT),
      future: [],
    }));
  }

  /** Advance the semantic revision. Call from every path that changes graph
   *  meaning; skip it for position-only / layout updates. */
  function bumpRev() {
    set((s) => ({ semanticRev: s.semanticRev + 1 }));
  }

  return {
    graph: initialGraph,
    semanticRev: 0,
    lastCommit: null,
    selectedNodeId: null,
    selectedConnectionId: null,
    highlightedNodeIds: [],
    past: [],
    future: [],

    setGraph: (graph, opts) => {
      // Document replacements reset undo history unless asked otherwise.
      if (opts?.history) pushHistory();
      else set({ past: [], future: [] });
      const revision =
        opts?.lineage === 'continue' ? graphRevision(get().graph) + 1 : graphRevision(graph);
      set({ graph: { ...graph, metadata: { ...graph.metadata, revision } } });
      bumpRev();
    },

    setGraphName: (name) => {
      const m = createMutation('update_metadata', { name }, { source: 'user' });
      get().applyMutationToGraph(m);
    },

    autoLayout: () => set({ graph: applyLayout(get().graph) }),

    selectNode: (id) => set({ selectedNodeId: id, selectedConnectionId: null }),
    selectConnection: (id) => set({ selectedConnectionId: id, selectedNodeId: null }),
    highlight: (ids) => set({ highlightedNodeIds: ids }),
    resetHistory: () => set({ past: [], future: [] }),

    applyMutationToGraph: (mutation) => get().applyMutationsToGraph([mutation]),

    applyMutationsToGraph: (mutations) => {
      const { graph: next, result } = commitMutations(get().graph, mutations);
      if (result.ok) {
        pushHistory();
        set((s) => ({ graph: next, lastCommit: { seq: (s.lastCommit?.seq ?? 0) + 1, mutations, result } }));
        bumpRev();
      }
      return result;
    },

    applyPlanToGraph: (plan) => {
      // Approval path: the plan's base precondition is always enforced.
      const { graph: next, result } = applyPlan(get().graph, plan, { enforceBase: true });
      if (result.ok) {
        pushHistory();
        set((s) => ({
          graph: next,
          lastCommit: { seq: (s.lastCommit?.seq ?? 0) + 1, mutations: plan.mutations, result, planId: plan.id },
        }));
        bumpRev();
      }
      return result;
    },

    undo: () => {
      const { past, graph } = get();
      if (past.length === 0) return false;
      const prev = past[past.length - 1];
      set({
        past: past.slice(0, -1),
        future: [clone(graph), ...get().future].slice(0, HISTORY_LIMIT),
        graph: { ...prev, metadata: { ...prev.metadata, revision: graphRevision(graph) + 1 } },
        selectedNodeId: null,
        selectedConnectionId: null,
      });
      bumpRev();
      return true;
    },

    redo: () => {
      const { future, graph } = get();
      if (future.length === 0) return false;
      const next = future[0];
      set({
        past: [...get().past, clone(graph)].slice(-HISTORY_LIMIT),
        future: future.slice(1),
        graph: { ...next, metadata: { ...next.metadata, revision: graphRevision(graph) + 1 } },
        selectedNodeId: null,
        selectedConnectionId: null,
      });
      bumpRev();
      return true;
    },

    canUndo: () => get().past.length > 0,
    canRedo: () => get().future.length > 0,

    addService: (partial) => {
      const m = createMutation(
        'add_service',
        {
          service: {
            name: partial?.name ?? 'New Service',
            type: partial?.type ?? 'compute',
            runtime: partial?.runtime,
            region: partial?.region,
            criticality: partial?.criticality,
            tags: partial?.tags,
            exposure: partial?.exposure,
            encryption: partial?.encryption,
            observability: partial?.observability,
            position: partial?.position ?? {
              x: 100 + Math.random() * 80,
              y: 100 + Math.random() * 80,
            },
            group: partial?.group,
          },
        },
        { source: 'user' },
      );
      const result = get().applyMutationToGraph(m);
      if (!result.ok) throw new Error(result.errors[0]?.message ?? 'add_service failed');
      return m.payload.service.id ?? '';
    },

    removeService: (id) => {
      const m = createMutation('remove_service', { id }, { source: 'user' });
      get().applyMutationToGraph(m);
      set((s) => ({
        selectedNodeId: s.selectedNodeId === id ? null : s.selectedNodeId,
      }));
    },

    updateService: (id, patch) => {
      const m = createMutation('update_service', { id, patch }, { source: 'user' });
      get().applyMutationToGraph(m);
    },

    setNodePosition: (id, pos) =>
      // Position is purely visual; bypassing the executor + history avoids
      // spamming the semantic event stream with cosmetic changes.
      set((s) => ({
        graph: {
          ...s.graph,
          services: s.graph.services.map((x) =>
            x.id === id ? { ...x, position: pos } : x,
          ),
        },
      })),

    addConnection: ({ id, ...rest }) => {
      const m = createMutation(
        'add_connection',
        { connection: { id, ...rest } },
        { source: 'user' },
      );
      const result = get().applyMutationToGraph(m);
      if (!result.ok) throw new Error(result.errors[0]?.message ?? 'add_connection failed');
      return m.payload.connection.id ?? '';
    },

    removeConnection: (id) => {
      const m = createMutation('remove_connection', { id }, { source: 'user' });
      get().applyMutationToGraph(m);
      set((s) => ({
        selectedConnectionId:
          s.selectedConnectionId === id ? null : s.selectedConnectionId,
      }));
    },

    updateConnection: (id, patch) => {
      const m = createMutation('update_connection', { id, patch }, { source: 'user' });
      get().applyMutationToGraph(m);
    },
  };
});
