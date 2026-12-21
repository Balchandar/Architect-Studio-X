// The portable `.asx` workspace document (schema version 2).
// Specification: docs/WORKSPACE_FORMAT.md. Domain-only — no React, no stores.

import type { ArchitectureGraph } from '@/types/graph';
import type { ArchitectureEvent, ArchitectureVersion } from '@/types/version';
import type { ADRDraft } from '@/types/adr';
import type { IntentState } from '@/types/intent';
import type { AuditEvent } from '@/lib/audit/audit';

export const WORKSPACE_FORMAT = 'architect-studio-x.workspace';
export const CURRENT_SCHEMA_VERSION = 2;
export const WORKSPACE_FILE_EXTENSION = '.asx';
export const MAX_WORKSPACE_BYTES = 25 * 1024 * 1024;

export interface WorkspaceContent {
  graph: ArchitectureGraph;
  versions: ArchitectureVersion[];
  events: ArchitectureEvent[];
  adrDrafts: ADRDraft[];
  intent: IntentState;
  plannerPrompt: string;
  audit: AuditEvent[];
}

export interface WorkspaceDocument {
  format: typeof WORKSPACE_FORMAT;
  schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  /** Stable identity of the project across saves, exports and machines. */
  projectId: string;
  createdAt: string;
  savedAt: string;
  generator: { app: 'architect-studio-x'; version: string };
  content: WorkspaceContent;
  integrity: { algorithm: 'sha256'; contentHash: string };
}

/** Shape written by the pre-v2 app to localStorage key `asx.workspace.v1`. */
export interface LegacyWorkspaceV1 {
  version: 1;
  savedAt: string;
  graph: ArchitectureGraph;
  versions?: ArchitectureVersion[];
  events?: ArchitectureEvent[];
  adrDrafts?: ADRDraft[];
  intent?: Partial<IntentState>;
  plannerPrompt?: string;
}

export const BLANK_INTENT: IntentState = {
  businessGoal: '',
  constraints: [],
  compliance: [],
  preferredStack: [],
  avoid: [],
  budget: '',
  scaleUsers: '',
  scalePeakRps: '',
  teamStrong: '',
  teamMedium: '',
  deploymentTargets: [],
  model: 'auto',
};

export type WorkspaceErrorKind =
  | 'invalid-json'
  | 'unknown-format'
  | 'unsupported-version'
  | 'checksum-mismatch'
  | 'schema-invalid'
  | 'too-large';

export interface WorkspaceError {
  kind: WorkspaceErrorKind;
  message: string;
  details?: string[];
}

export type ParseResult =
  | { ok: true; doc: WorkspaceDocument; migratedFrom?: 1; warnings: string[] }
  | { ok: false; error: WorkspaceError };
