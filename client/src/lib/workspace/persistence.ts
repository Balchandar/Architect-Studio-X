// Workspace persistence abstraction + browser localStorage adapter.
//
// The interface is deliberately small so file-based (File System Access API)
// and server-backed adapters can implement it without touching graph/domain
// code. All results are explicit — nothing is silently swallowed.
//
// localStorage adapter slots:
//   asx.workspace.v2            primary
//   asx.workspace.v2.prev       last known-good primary (rotated on each save)
//   asx.workspace.v2.backup     explicit backup (e.g. before New Project)
//   asx.workspace.v2.quarantine corrupt payload moved aside, never overwritten
//                               by autosave; kept for manual recovery/export
//   asx.workspace.v2.tmp        staging slot used for write verification
//   asx.workspace.v1            legacy; read for migration, removed only after
//                               a verified v2 save

import { parseWorkspace, serializeWorkspace } from './codec';
import type { WorkspaceDocument, WorkspaceError } from './format';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type LoadSource = 'primary' | 'previous' | 'backup' | 'legacy-v1' | 'none';

export interface LoadOutcome {
  doc: WorkspaceDocument | null;
  source: LoadSource;
  /** Non-fatal notes (migration, repairs, audit-chain warnings). */
  warnings: string[];
  /** Problems with slots that could not be loaded (each was quarantined). */
  failures: { slot: LoadSource; error: WorkspaceError }[];
}

export type SaveOutcome =
  | { ok: true; bytes: number }
  | { ok: false; error: { kind: 'quota-exceeded' | 'storage-unavailable' | 'verify-failed' | 'blocked'; message: string } };

export interface WorkspacePersistence {
  load(): LoadOutcome;
  save(doc: WorkspaceDocument): SaveOutcome;
  /** Keep a copy that autosave never overwrites (e.g. before New Project). */
  backup(doc: WorkspaceDocument): SaveOutcome;
  /** Raw payload that failed to load, for manual recovery/export. */
  quarantined(): string | null;
}

export const KEYS = {
  primary: 'asx.workspace.v2',
  previous: 'asx.workspace.v2.prev',
  backup: 'asx.workspace.v2.backup',
  quarantine: 'asx.workspace.v2.quarantine',
  tmp: 'asx.workspace.v2.tmp',
  legacy: 'asx.workspace.v1',
} as const;

function isQuotaError(err: unknown): boolean {
  const e = err as { name?: string; code?: number };
  return e?.name === 'QuotaExceededError' || e?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e?.code === 22 || e?.code === 1014;
}

export class LocalStorageWorkspacePersistence implements WorkspacePersistence {
  constructor(private readonly storage: StorageLike) {}

  private read(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  private quarantine(raw: string, slot: LoadSource, error: WorkspaceError) {
    try {
      // Never clobber an earlier quarantined payload: the first corruption
      // is usually the most valuable one to recover from.
      if (this.storage.getItem(KEYS.quarantine) === null) {
        this.storage.setItem(
          KEYS.quarantine,
          JSON.stringify({ quarantinedAt: new Date().toISOString(), slot, error, raw }),
        );
      }
    } catch {
      // storage full: the original slot is left in place (we never delete it here)
    }
  }

  load(): LoadOutcome {
    const failures: LoadOutcome['failures'] = [];
    const slots: [LoadSource, string][] = [
      ['primary', KEYS.primary],
      ['previous', KEYS.previous],
      ['backup', KEYS.backup],
      ['legacy-v1', KEYS.legacy],
    ];
    for (const [slot, key] of slots) {
      const raw = this.read(key);
      if (raw === null) continue;
      const parsed = parseWorkspace(raw);
      if (parsed.ok) {
        const warnings = [...parsed.warnings];
        if (failures.length) {
          warnings.unshift(
            `Recovered workspace from the ${slot} slot after ${failures.map((f) => `${f.slot}: ${f.error.message}`).join('; ')}`,
          );
        }
        return { doc: parsed.doc, source: slot, warnings, failures };
      }
      failures.push({ slot, error: parsed.error });
      this.quarantine(raw, slot, parsed.error);
    }
    return { doc: null, source: 'none', warnings: [], failures };
  }

  private writeVerified(key: string, doc: WorkspaceDocument): SaveOutcome {
    const text = serializeWorkspace(doc);
    try {
      this.storage.setItem(KEYS.tmp, text);
      const check = parseWorkspace(this.storage.getItem(KEYS.tmp) ?? '');
      if (!check.ok || check.doc.integrity.contentHash !== doc.integrity.contentHash) {
        this.storage.removeItem(KEYS.tmp);
        return { ok: false, error: { kind: 'verify-failed', message: 'Read-back verification failed; previous save kept' } };
      }
      this.storage.setItem(key, text);
      this.storage.removeItem(KEYS.tmp);
      return { ok: true, bytes: text.length };
    } catch (err) {
      try {
        this.storage.removeItem(KEYS.tmp);
      } catch {
        /* ignore */
      }
      if (isQuotaError(err)) {
        return {
          ok: false,
          error: {
            kind: 'quota-exceeded',
            message: `Browser storage is full (${Math.round(text.length / 1024)} KB workspace). Export the workspace to a file to keep your work.`,
          },
        };
      }
      return { ok: false, error: { kind: 'storage-unavailable', message: (err as Error).message || 'Storage unavailable' } };
    }
  }

  save(doc: WorkspaceDocument): SaveOutcome {
    const current = this.read(KEYS.primary);
    if (current !== null) {
      const parsed = parseWorkspace(current);
      if (!parsed.ok) {
        // Corrupt primary: move it aside (if nothing is quarantined yet) and
        // do NOT rotate it into the known-good "previous" slot.
        this.quarantine(current, 'primary', parsed.error);
      } else {
        if (parsed.doc.projectId !== doc.projectId && this.read(KEYS.backup) === null) {
          // A different project occupies the slot (e.g. another tab). Keep it.
          try {
            this.storage.setItem(KEYS.backup, current);
          } catch {
            /* still preserved in "previous" below */
          }
        }
        try {
          this.storage.setItem(KEYS.previous, current);
        } catch (err) {
          if (!isQuotaError(err)) return { ok: false, error: { kind: 'storage-unavailable', message: (err as Error).message } };
          // No room for two copies; the verified write below still protects
          // against torn writes, and the old primary stays until replaced.
          try {
            this.storage.removeItem(KEYS.previous);
          } catch {
            /* ignore */
          }
        }
      }
    }
    const out = this.writeVerified(KEYS.primary, doc);
    if (out.ok) {
      try {
        this.storage.removeItem(KEYS.legacy);
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  backup(doc: WorkspaceDocument): SaveOutcome {
    const out = this.writeVerified(KEYS.backup, doc);
    return out;
  }

  quarantined(): string | null {
    return this.read(KEYS.quarantine);
  }
}

export class MemoryStorage implements StorageLike {
  data = new Map<string, string>();
  quotaBytes = Infinity;
  getItem(k: string) {
    return this.data.has(k) ? this.data.get(k)! : null;
  }
  setItem(k: string, v: string) {
    const used = [...this.data.entries()].reduce((n, [kk, vv]) => (kk === k ? n : n + vv.length), 0);
    if (used + v.length > this.quotaBytes) {
      const e = new Error('quota');
      e.name = 'QuotaExceededError';
      throw e;
    }
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

/** Trigger a browser download of the workspace as a `.asx` file. */
export function downloadWorkspace(doc: WorkspaceDocument): string {
  const slug =
    doc.content.graph.metadata.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) ||
    'workspace';
  const filename = `${slug}.asx`;
  const blob = new Blob([serializeWorkspace(doc, true)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
