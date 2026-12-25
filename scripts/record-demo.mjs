// Records docs/screenshots/workspace-demo.gif source video from the production build.
// Usage: npm run build && node scripts/record-demo.mjs "$PWD" /tmp/rec
// then: ffmpeg -ss 0.6 -i /tmp/rec/*.webm -vf "fps=8,scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" docs/screenshots/workspace-demo.gif
// Uses the offline Demo Planner; no provider keys needed.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
const root = process.argv[2], out = process.argv[3];
const srv = spawn(process.execPath, ['server/dist/index.js'], { cwd: root, env: { ...process.env, NODE_ENV: 'development', PORT: '3957', HOST: '127.0.0.1', AUTH_MODE: 'none', SERVE_CLIENT_DIR: root + '/client/dist', CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:3957', LOG_LEVEL: 'warn' }, stdio: 'inherit' });
await new Promise(r => setTimeout(r, 1500));
const b = await chromium.launch();
const W = 1280, H = 780;
// Warm-up context (not recorded) to set storage.
const ctx = await b.newContext({ viewport: { width: W, height: H }, recordVideo: { dir: out, size: { width: W, height: H } } });
const p = await ctx.newPage();
const errs = []; p.on('pageerror', e => errs.push(e.message));
p.on('dialog', d => d.accept());
await p.goto('http://127.0.0.1:3957');
await p.evaluate(() => { localStorage.clear(); localStorage.setItem('asx.theme', 'light'); });
await p.reload(); await p.waitForTimeout(600);
const t0 = Date.now();
const marks = [];
const mark = (label) => marks.push({ label, t: (Date.now() - t0) / 1000 });

// Caption pill, injected via CDP (the app's CSP blocks inline scripts, not this).
const caption = async (text) => {
  await p.evaluate((text) => {
    let el = document.getElementById('demo-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-caption';
      Object.assign(el.style, {
        position: 'fixed', left: '50%', bottom: '86px', transform: 'translateX(-50%)', zIndex: 99999,
        padding: '9px 16px', borderRadius: '999px', font: '600 14px/1.2 Inter, system-ui, sans-serif',
        color: '#fff', background: 'rgba(17,24,39,0.88)', boxShadow: '0 8px 24px rgba(16,24,40,0.25)',
        transition: 'opacity .25s', pointerEvents: 'none', letterSpacing: '0.01em',
      });
      document.body.appendChild(el);
    }
    el.style.opacity = '0';
    setTimeout(() => { el.textContent = text; el.style.opacity = '1'; }, 180);
  }, text);
  await p.waitForTimeout(250);
};
const zoomIn = async () => {
  await p.getByRole('button', { name: /fit view/i }).click().catch(() => {});
  await p.waitForTimeout(1100);
  // Zoom around the gateway node so it stays in view (clear of the toolbar).
  const box = await p.locator('.react-flow__node').filter({ hasText: 'API Gateway' }).first().boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height * 2.5);
  for (let i = 0; i < 6; i++) { await p.mouse.wheel(0, -110); await p.waitForTimeout(120); }
};
const slowType = async (loc, text) => { await loc.click(); for (const ch of text) { await p.keyboard.type(ch); await p.waitForTimeout(55); } };

mark('start');
await caption('1 · Start from a reference architecture');
await p.waitForTimeout(900);
await p.getByRole('button', { name: 'New project' }).click(); await p.waitForTimeout(700);
await p.getByText('From a template').click(); await p.waitForTimeout(700);
await p.getByText('Event-Driven Commerce').first().hover(); await p.waitForTimeout(400);
await p.getByText('Event-Driven Commerce').first().click(); await p.waitForTimeout(700);
// Give the canvas room: collapse the bottom panel, then fit.
await p.getByRole('button', { name: 'Collapse panel' }).click().catch(() => {});
await p.waitForTimeout(400);
await p.getByRole('button', { name: 'Collapse left panel' }).first().click().catch(() => {});
await p.waitForTimeout(1800);
await zoomIn();
await p.waitForTimeout(1200);

await caption('2 · Deterministic validation — rules, not an LLM');
await p.waitForTimeout(700);
await p.getByRole('button', { name: /^validate/i }).first().click(); await p.waitForTimeout(2200);

await caption('3 · Inspect any service: dependencies & blast radius');
await p.locator('.react-flow__node').filter({ hasText: 'API Gateway' }).first().click(); await p.waitForTimeout(2300);

await caption('4 · Ask AI for a change in plain language');
await slowType(p.getByPlaceholder('Describe an architectural change…'), 'add observability with prometheus and grafana');
await p.waitForTimeout(400);
await p.keyboard.press('Enter');
await p.getByText('Approve & Apply').waitFor({ timeout: 10000 });
await caption('5 · Nothing changes until you approve the plan');
await p.waitForTimeout(2600);
await p.getByText('Approve & Apply').hover(); await p.waitForTimeout(400);
await p.getByText('Approve & Apply').click(); await p.waitForTimeout(700);
// New services are placed above the existing graph: pan down to reveal them.
{
  const box = await p.locator('.react-flow').first().boundingBox();
  const x = box.x + box.width * 0.72, y = box.y + box.height * 0.45;
  await p.mouse.move(x, y); await p.mouse.down();
  for (let i = 1; i <= 15; i++) { await p.mouse.move(x - i * 4, y + i * 17); await p.waitForTimeout(25); }
  await p.mouse.up();
}
await caption('6 · Applied, versioned and re-validated');
await p.waitForTimeout(2400);

await caption('Light & dark, local-first, works offline');
await p.getByTitle('Switch to dark theme').click(); await p.waitForTimeout(2400);
mark('end');
console.log('errors', errs, 'duration', marks.at(-1).t);
await ctx.close(); await b.close(); srv.kill();
