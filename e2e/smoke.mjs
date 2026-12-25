// End-to-end smoke test against the production build served by the API
// server (the real deployment shape). Exercises offline/local-first flows:
// v1 migration, demo-planner compose → approve, persistence, export,
// corruption recovery, new-project backup, import, tamper rejection.
//
// Usage: npm run build && npm run e2e
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const port = 3900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-e2e-'));

const server = spawn(process.execPath, ['server/dist/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(port),
    HOST: '127.0.0.1',
    AUTH_MODE: 'none',
    SERVE_CLIENT_DIR: path.join(root, 'client/dist'),
    CORS_ALLOWED_ORIGINS: base,
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/api/ready`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become ready');
}

const steps = [];
const step = async (name, fn) => {
  await fn();
  steps.push(name);
  console.log(`  ✓ ${name}`);
};

let browser;
try {
  await waitReady();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const ls = (k) => page.evaluate((key) => localStorage.getItem(key), k);
  const doc = async (k = 'asx.workspace.v2') => JSON.parse(await ls(k));

  await page.goto(base);

  await step('legacy v1 workspace migrates to v2', async () => {
    const v1 = {
      version: 1,
      savedAt: '2025-12-01T00:00:00.000Z',
      graph: {
        services: [
          { id: 'api', type: 'gateway', name: 'Legacy API', runtime: 'managed', region: 'us-east-1', criticality: 'high', tags: [], exposure: 'public' },
          { id: 'db', type: 'data', name: 'Legacy DB', runtime: 'managed', region: 'us-east-1', criticality: 'critical', tags: [] },
        ],
        connections: [{ id: 'c1', source: 'api', target: 'db', protocol: 'sql', direction: 'unidirectional', encryption: 'tls' }],
        constraints: [],
        decisions: [],
        metadata: { name: 'Legacy Project', createdAt: '2025-11-01T00:00:00Z', updatedAt: '2025-11-01T00:00:00Z' },
      },
      versions: [], events: [], adrDrafts: [], intent: { businessGoal: 'legacy goal' }, plannerPrompt: '',
    };
    await page.evaluate((d) => { localStorage.clear(); localStorage.setItem('asx.workspace.v1', JSON.stringify(d)); }, v1);
    await page.reload();
    await page.getByText('Legacy API').first().waitFor({ timeout: 10000 });
    await page.waitForFunction(() => !!localStorage.getItem('asx.workspace.v2'));
    const d = await doc();
    assert.equal(d.format, 'architect-studio-x.workspace');
    assert.equal(d.schemaVersion, 2);
    assert.match(d.projectId, /^prj_/);
    assert.equal(await ls('asx.workspace.v1'), null, 'v1 key removed after successful v2 write');
  });

  await step('demo planner compose → approve commits a revision with audit trail', async () => {
    await page.getByPlaceholder('Describe an architectural change…').fill('add a cache for hot reads');
    await page.keyboard.press('Enter');
    await page.getByText('Approve & Apply').waitFor({ timeout: 10000 });
    await page.getByText('Approve & Apply').click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('asx.workspace.v2')).content.graph.metadata.revision >= 1, null, { timeout: 5000 });
    const d = await doc();
    const types = d.content.audit.map((a) => a.type);
    assert.ok(types.includes('plan.proposed') && types.includes('plan.approved'), `audit: ${types}`);
    assert.ok(d.content.graph.services.some((s) => /redis/i.test(s.name)));
  });

  await step('state persists across reload', async () => {
    await page.reload();
    await page.getByText('Redis Cache').first().waitFor({ timeout: 10000 });
  });

  const exportPath = path.join(tmp, 'export.asx');
  let exported;
  await step('export produces a checksummed .asx', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export' }).click()]);
    await dl.saveAs(exportPath);
    exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.match(dl.suggestedFilename(), /\.asx$/);
    assert.match(exported.integrity.contentHash, /^[0-9a-f]{64}$/);
  });

  await step('corrupt primary recovers from previous save and is quarantined', async () => {
    await page.evaluate(() => localStorage.setItem('asx.workspace.v2', '{"format":"architect-studio-x.workspace", trunc'));
    await page.reload();
    await page.getByText('Legacy API').first().waitFor({ timeout: 10000 });
    assert.ok(await ls('asx.workspace.v2.quarantine'), 'corrupt copy quarantined');
    JSON.parse(await ls('asx.workspace.v2')); // primary rewritten & valid
  });

  await step('new project backs up the previous project', async () => {
    page.on('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'New project' }).click();
    await page.getByText('Blank workspace').click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('asx.workspace.v2')).content.graph.services.length === 0, null, { timeout: 5000 });
    const bk = await doc('asx.workspace.v2.backup');
    const cur = await doc();
    assert.equal(bk.content.graph.metadata.name, 'Legacy Project');
    assert.notEqual(bk.projectId, cur.projectId);
  });

  await step('import restores an exported workspace', async () => {
    await page.locator('input[type=file]').setInputFiles(exportPath);
    await page.waitForFunction((id) => JSON.parse(localStorage.getItem('asx.workspace.v2')).projectId === id, exported.projectId, { timeout: 5000 });
  });

  await step('tampered import is rejected by checksum', async () => {
    const bad = path.join(tmp, 'tampered.asx');
    fs.writeFileSync(bad, fs.readFileSync(exportPath, 'utf8').replace('Legacy DB', 'Legacy DX'));
    await page.locator('input[type=file]').setInputFiles(bad);
    await page.getByText(/checksum/i).first().waitFor({ timeout: 5000 });
    assert.equal((await doc()).projectId, exported.projectId, 'current workspace unchanged');
  });

  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  console.log(`E2E smoke: ${steps.length} steps passed`);
} catch (e) {
  console.error('E2E smoke FAILED:', e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
