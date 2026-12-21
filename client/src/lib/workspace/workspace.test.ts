import { describe, expect, it } from 'vitest';
import { sampleGraph } from '@/lib/graph/__fixtures__/graph';
import { architectureTemplates } from '@/lib/graph/templates';
import { appendAuditEvent, verifyAuditChain } from '@/lib/audit/audit';
import { buildDocument, parseWorkspace, serializeWorkspace, validateGraph } from './codec';
import { BLANK_INTENT, type WorkspaceContent } from './format';
import { KEYS, LocalStorageWorkspacePersistence, MemoryStorage } from './persistence';

const content = (over: Partial<WorkspaceContent> = {}): WorkspaceContent => ({
  graph: { ...sampleGraph(), metadata: { ...sampleGraph().metadata, revision: 3 } },
  versions: [],
  events: [],
  adrDrafts: [],
  intent: { ...BLANK_INTENT, businessGoal: 'pay' },
  plannerPrompt: 'add cache',
  audit: [],
  ...over,
});
const doc = (c = content(), projectId = 'prj_testproject01') =>
  buildDocument(c, { projectId, createdAt: '2026-01-01T00:00:00.000Z', savedAt: '2026-01-02T00:00:00.000Z' });

// Exactly what the pre-v2 app wrote to localStorage.
const legacyV1 = () => ({
  version: 1,
  savedAt: '2025-12-01T00:00:00.000Z',
  graph: sampleGraph(),
  versions: [
    { id: 'ver_abc123', label: 'v1', message: 'm', author: 'You (local)', createdAt: '2025-12-01T00:00:00.000Z', graph: sampleGraph() },
  ],
  events: [{ id: 'evt_1', kind: 'version.saved', message: 'Saved v1', at: '2025-12-01T00:00:00.000Z', actor: 'user' }],
  adrDrafts: [],
  intent: { ...BLANK_INTENT, budget: '$10k' },
  plannerPrompt: 'hello',
});

describe('.asx codec', () => {
  it('round-trips losslessly', () => {
    const d = doc();
    const parsed = parseWorkspace(serializeWorkspace(d, true));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.projectId).toBe('prj_testproject01');
    expect(parsed.doc.content).toEqual(d.content);
    expect(parsed.doc.integrity.contentHash).toBe(d.integrity.contentHash);
  });

  it('detects a single flipped value via checksum', () => {
    const text = serializeWorkspace(doc()).replace('"Orders Service"', '"Orders Servicf"');
    const r = parseWorkspace(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('checksum-mismatch');
  });

  it.each([
    ['truncated JSON', (t: string) => t.slice(0, t.length / 2), 'invalid-json'],
    ['foreign JSON', () => '{"hello":"world"}', 'unknown-format'],
    ['newer schema', (t: string) => t.replace('"schemaVersion":2', '"schemaVersion":9'), 'unsupported-version'],
    ['bad project id', (t: string) => t.replace('prj_testproject01', 'x'), 'schema-invalid'],
  ])('rejects %s explicitly', (_n, mutate, kind) => {
    const r = parseWorkspace(mutate(serializeWorkspace(doc())));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe(kind);
  });

  it('rejects structurally invalid content even with a matching checksum', () => {
    const c = content();
    c.graph.connections.push({ id: 'dangling', source: 'svc', target: 'ghost', protocol: 'grpc', direction: 'unidirectional', encryption: 'tls' });
    const r = parseWorkspace(serializeWorkspace(doc(c)));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe('schema-invalid');
      expect(r.error.details?.join(' ')).toMatch(/missing service/);
    }
  });

  it('normalizes intent and warns instead of failing on cosmetic issues', () => {
    const c = content({ intent: { ...BLANK_INTENT, model: 'skynet' as never } });
    const r = parseWorkspace(serializeWorkspace(doc(c)));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.doc.content.intent.model).toBe('auto');
      expect(r.warnings.join(' ')).toMatch(/intent.model/);
    }
  });

  it('flags a tampered audit chain', () => {
    let audit = appendAuditEvent([], { type: 'document.created', actor: { type: 'user', id: 'u' }, projectId: 'p' });
    audit = appendAuditEvent(audit, { type: 'plan.approved', actor: { type: 'user', id: 'u' }, projectId: 'p', decision: 'approved' });
    audit[0] = { ...audit[0], actor: { type: 'user', id: 'mallory' } };
    const r = parseWorkspace(serializeWorkspace(doc(content({ audit }))));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warnings.join(' ')).toMatch(/audit chain failed/);
  });

  it('all shipped templates are valid graphs', () => {
    for (const t of architectureTemplates) expect(validateGraph(t.build()), t.id).toEqual([]);
  });
});

describe('v1 → v2 migration', () => {
  it('reads existing v1 workspaces and preserves their content', () => {
    const r = parseWorkspace(JSON.stringify(legacyV1()), { newProjectId: () => 'prj_migrated0001' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.migratedFrom).toBe(1);
    expect(r.doc.projectId).toBe('prj_migrated0001');
    expect(r.doc.content.graph.services.map((s) => s.id)).toEqual(sampleGraph().services.map((s) => s.id));
    expect(r.doc.content.graph.metadata.revision).toBe(0);
    expect(r.doc.content.versions).toHaveLength(1);
    expect(r.doc.content.intent.budget).toBe('$10k');
    expect(r.doc.content.plannerPrompt).toBe('hello');
    expect(r.doc.content.audit).toEqual([]);
    // and the migrated document is itself a valid v2 document
    expect(parseWorkspace(serializeWorkspace(r.doc)).ok).toBe(true);
  });

  it('repairs data the v1 executor allowed (bad ids, enums, dangling edges)', () => {
    const v1 = legacyV1();
    v1.graph.services.push({ id: 'Audit Service!', type: 'mainframe', name: 'Audit', runtime: 'k8s', region: 'mars', criticality: 'high', tags: [] } as never);
    v1.graph.connections.push(
      { id: 'cx', source: 'svc', target: 'Audit Service!', protocol: 'smtp', direction: 'unidirectional', encryption: 'tls' } as never,
      { id: 'cy', source: 'svc', target: 'deleted-long-ago', protocol: 'grpc', direction: 'unidirectional', encryption: 'tls' },
    );
    const r = parseWorkspace(JSON.stringify(v1));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const g = r.doc.content.graph;
    const audit = g.services.find((s) => s.name === 'Audit')!;
    expect(audit.id).toMatch(/^svc_m\d+_Audit-Service/);
    expect(audit.type).toBe('compute');
    expect(g.connections.find((c) => c.id === 'cx')!.target).toBe(audit.id);
    expect(g.connections.find((c) => c.id === 'cy')).toBeUndefined();
    expect(r.warnings.join('\n')).toMatch(/remapped[\s\S]*dropped/);
  });
});

describe('localStorage persistence', () => {
  it('saves, verifies and loads', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    expect(p.save(doc()).ok).toBe(true);
    const out = p.load();
    expect(out.source).toBe('primary');
    expect(out.doc?.projectId).toBe('prj_testproject01');
    expect(st.getItem(KEYS.tmp)).toBeNull();
  });

  it('recovers from a corrupt primary using the previous good copy and quarantines it', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    p.save(doc(content({ plannerPrompt: 'first' })));
    p.save(doc(content({ plannerPrompt: 'second' })));
    st.setItem(KEYS.primary, st.getItem(KEYS.primary)!.slice(0, 100)); // torn write
    const out = p.load();
    expect(out.source).toBe('previous');
    expect(out.doc?.content.plannerPrompt).toBe('first');
    expect(out.failures[0]).toMatchObject({ slot: 'primary', error: { kind: 'invalid-json' } });
    expect(out.warnings[0]).toMatch(/Recovered workspace from the previous slot/);
    expect(JSON.parse(p.quarantined()!).slot).toBe('primary');
    // Next save must not rotate the corrupt primary into "previous".
    p.save(doc(content({ plannerPrompt: 'third' })));
    expect(p.load().doc?.content.plannerPrompt).toBe('third');
    expect(parseWorkspace(st.getItem(KEYS.previous)!).ok).toBe(true);
  });

  it('never overwrites the first quarantined payload', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    st.setItem(KEYS.primary, 'corrupt-1');
    p.load();
    st.setItem(KEYS.primary, 'corrupt-2');
    p.load();
    expect(JSON.parse(p.quarantined()!).raw).toBe('corrupt-1');
  });

  it('reports quota exhaustion explicitly and keeps the previous save', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    p.save(doc(content({ plannerPrompt: 'small' })));
    st.quotaBytes = st.getItem(KEYS.primary)!.length * 2 + 50;
    const big = doc(content({ plannerPrompt: 'x'.repeat(50_000) }));
    const out = p.save(big);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.kind).toBe('quota-exceeded');
    expect(p.load().doc?.content.plannerPrompt).toBe('small');
  });

  it('migrates a legacy v1 slot and removes it only after a verified v2 save', () => {
    const st = new MemoryStorage();
    st.setItem(KEYS.legacy, JSON.stringify(legacyV1()));
    const p = new LocalStorageWorkspacePersistence(st);
    const out = p.load();
    expect(out.source).toBe('legacy-v1');
    expect(st.getItem(KEYS.legacy)).not.toBeNull();
    expect(p.save(out.doc!).ok).toBe(true);
    expect(st.getItem(KEYS.legacy)).toBeNull();
    expect(p.load().source).toBe('primary');
  });

  it('keeps an explicit backup that autosave does not touch', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    p.save(doc(content({ plannerPrompt: 'old project' })));
    p.backup(doc(content({ plannerPrompt: 'old project' })));
    p.save(doc(content({ plannerPrompt: 'new' }), 'prj_otherproject1'));
    p.save(doc(content({ plannerPrompt: 'newer' }), 'prj_otherproject1'));
    const backup = parseWorkspace(st.getItem(KEYS.backup)!);
    expect(backup.ok && backup.doc.content.plannerPrompt).toBe('old project');
  });

  it('preserves a different project found in the primary slot', () => {
    const st = new MemoryStorage();
    const p = new LocalStorageWorkspacePersistence(st);
    p.save(doc(content({ plannerPrompt: 'tab A' }), 'prj_tabAproject01'));
    p.save(doc(content({ plannerPrompt: 'tab B' }), 'prj_tabBproject01'));
    const backup = parseWorkspace(st.getItem(KEYS.backup)!);
    expect(backup.ok && backup.doc.projectId).toBe('prj_tabAproject01');
  });
});

describe('audit chain', () => {
  it('is verifiable and detects deletion and reordering', () => {
    let chain = appendAuditEvent([], { type: 'document.created', actor: { type: 'user', id: 'u' }, projectId: 'p' }, '2026-01-01T00:00:00Z');
    chain = appendAuditEvent(chain, { type: 'plan.proposed', actor: { type: 'ai', id: 'demo' }, projectId: 'p', planId: 'plan_1' });
    chain = appendAuditEvent(chain, {
      type: 'plan.approved', actor: { type: 'user', id: 'u' }, projectId: 'p', planId: 'plan_1', decision: 'approved',
      previousRevision: 0, newRevision: 1, beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64),
    });
    expect(verifyAuditChain(chain)).toEqual({ ok: true, length: 3 });
    expect(verifyAuditChain([chain[0], chain[2]]).ok).toBe(false);
    expect(verifyAuditChain([chain[1], chain[0], chain[2]]).ok).toBe(false);
    expect(verifyAuditChain(JSON.parse(JSON.stringify(chain))).ok).toBe(true);
  });
});
