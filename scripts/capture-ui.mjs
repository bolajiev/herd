#!/usr/bin/env node
/**
 * Records the browser segment used in the demo video:
 *   node scripts/capture-ui.mjs
 * Starts the seeded simulation server, drives Chromium via playwright-core with a visible DOM cursor, and writes
 * recordings/ui-raw.webm + recordings/ui-timing.json. Requires Chromium (HERD_CHROMIUM or npx playwright install).
 * Convert and feed into herd-demo/assets/ui.mp4 as described in docs/DEMO_SCRIPT.md.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.HERD_BROWSER_PORT ?? '7788');
const KEY = 'hrd_demo_ui_0001';
const OUT = join(ROOT, 'recordings', 'ui-raw');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromium() {
  if (process.env.HERD_CHROMIUM !== undefined && existsSync(process.env.HERD_CHROMIUM)) return process.env.HERD_CHROMIUM;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) throw new Error('No Chromium found. Set HERD_CHROMIUM or run npx playwright install chromium.');
  for (const version of readdirSync(cache).filter((name) => name.startsWith('chromium-')).sort().reverse()) {
    for (const suffix of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const candidate = join(cache, version, suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('No Chromium found. Set HERD_CHROMIUM or run npx playwright install chromium.');
}

const env = { ...process.env, HERD_PORT: String(PORT), NO_COLOR: '1' };
delete env.HERD_DATA_DIR;
const server = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'scripts/demo-server.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOut = '';
server.stdout.on('data', (d) => { serverOut += d.toString(); });
server.stderr.on('data', (d) => { serverOut += d.toString(); });
for (let i = 0; i < 200 && !serverOut.includes('Herd demo server is ready.'); i++) await sleep(100);
if (!serverOut.includes('Herd demo server is ready.')) { console.error(serverOut); process.exit(1); }

const browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
const context = await browser.newContext({
  viewport: { width: 1600, height: 900 },
  recordVideo: { dir: OUT, size: { width: 1600, height: 900 } },
});
await context.addInitScript(() => {
  const install = () => {
    if (document.getElementById('__demo_cursor')) return;
    const c = document.createElement('div');
    c.id = '__demo_cursor';
    c.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" style="display:block"><path d="M3 2.2l7.6 18.6 2.7-7.5 7.5-2.8z" fill="#ffffff" stroke="#0f2a26" stroke-width="1.7" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: '2147483647', pointerEvents: 'none', transform: 'translate(-50px,-50px)', transition: 'transform 70ms linear, opacity 180ms ease', filter: 'drop-shadow(0 2px 3px rgba(15,42,38,.35))', opacity: '0' });
    document.documentElement.appendChild(c);
    let visible = false;
    window.addEventListener('mousemove', (e) => {
      c.style.transform = `translate(${e.clientX - 2}px, ${e.clientY - 2}px) scale(${window.__cursorDown ? 0.86 : 1})`;
      if (!visible) { visible = true; c.style.opacity = '1'; }
    }, true);
    window.addEventListener('mousedown', () => { window.__cursorDown = true; c.style.transform = c.style.transform.replace(/scale\([^)]+\)/, 'scale(0.84)'); }, true);
    window.addEventListener('mouseup', () => { window.__cursorDown = false; c.style.transform = c.style.transform.replace(/scale\([^)]+\)/, 'scale(1)'); }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
});
const page = await context.newPage();
const t0 = Date.now();
const events = [];
const mark = (name) => { events.push({ name, at: Date.now() - t0 }); console.log(name, ((Date.now() - t0) / 1000).toFixed(2)); };

async function moveTo(x, y, steps = 10, settle = 70) {
  await page.mouse.move(x, y, { steps });
  await sleep(settle);
}
async function clickLocator(locator, settle = 180) {
  let box = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 2500 });
      box = await locator.boundingBox({ timeout: 1000 });
      if (box && box.width > 0 && box.height > 0) break;
    } catch { /* element was re-rendered while an overview poll landed; retry */ }
    await sleep(160);
  }
  if (!box) throw new Error('no bounding box for click target: ' + String(locator));
  await moveTo(box.x + box.width * 0.5, box.y + box.height * 0.55, 10, 70);
  await page.mouse.down();
  await sleep(50);
  await page.mouse.up();
  await sleep(settle);
}
async function typeInto(locator, text, delay = 28) {
  await clickLocator(locator, 80);
  await locator.pressSequentially(text, { delay });
  await sleep(90);
}

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await sleep(1700);
mark('login-visible');
await typeInto(page.locator('#api-key-input'), KEY, 24);
await clickLocator(page.locator('#login-submit'));
await page.waitForSelector('#app-view:not([hidden])');
await page.waitForSelector('.sandbox-row');
await sleep(1800);
mark('console-visible');

// Open seeded eval-run-17.
await clickLocator(page.locator('.sandbox-row', { hasText: 'eval-run-17' }));
await page.waitForSelector('#drawer.open');
await page.waitForFunction(() => document.querySelector('#checkpoint-list')?.textContent.includes('pre-finetune'), null, { timeout: 8000 });
await sleep(1000);
mark('inspector-open');

// Run a Python command through the quick command chip + Run button.
await clickLocator(page.locator('.quick-cmd').first(), 180);
await clickLocator(page.locator('#terminal-run'));
await page.waitForFunction(() => document.querySelector('#terminal-out')?.textContent.includes('42'), null, { timeout: 8000 });
await sleep(1200);
mark('python-ran');

// Hibernate, then wake with a command.
await clickLocator(page.locator('[data-action="hibernate"]'));
await page.waitForFunction(() => document.querySelector('#drawer-meta')?.textContent.includes('none, hibernated'), null, { timeout: 8000 });
await sleep(650);
await typeInto(page.locator('#terminal-input'), 'hostname', 42);
await clickLocator(page.locator('#terminal-run'));
await page.waitForFunction(() => document.querySelector('#terminal-out')?.textContent.includes('woke from hibernation'), null, { timeout: 8000 });
await sleep(1200);
mark('auto-woke');

// Checkpoint then fork it.
await typeInto(page.locator('#checkpoint-name'), 'before-finetune', 28);
await clickLocator(page.locator('#checkpoint-pin'), 170);
await clickLocator(page.locator('#checkpoint-submit'));
await page.waitForFunction(() => document.querySelector('#checkpoint-list')?.textContent.includes('before-finetune') && !document.querySelector('#checkpoint-submit').disabled, null, { timeout: 8000 });
await sleep(750);
const sourceId = await page.locator('#drawer-id').innerText();
await clickLocator(page.locator('.checkpoint-item', { hasText: 'before-finetune' }).locator('[data-fork-cp]'));
await page.waitForFunction((oldId) => { const id = document.querySelector('#drawer-id')?.textContent ?? ''; return id !== oldId && id.startsWith('sbx_'); }, sourceId, { timeout: 8000 });
await sleep(1400);
mark('forked');
await clickLocator(page.locator('#drawer-close'));
await sleep(380);

// Launch a sandbox with an egress allow list from the form.
await typeInto(page.locator('#launch-name'), 'agent-batch-07', 26);
await page.locator('#launch-ttl').fill('600');
await page.locator('#launch-idle').fill('120');
await clickLocator(page.locator('#launch-egress'));
await page.selectOption('#launch-egress', 'allow');
await sleep(220);
await typeInto(page.locator('#launch-allow'), '203.0.113.0/24:443', 24);
await sleep(160);
await clickLocator(page.locator('#launch-submit'));
await page.waitForSelector('#drawer.open');
await page.waitForFunction(() => document.querySelector('#drawer-title')?.textContent === 'agent-batch-07', null, { timeout: 8000 });
await sleep(1050);
mark('launched');
await clickLocator(page.locator('.quick-cmd', { hasText: 'hostname' }), 180);
await clickLocator(page.locator('#terminal-run'));
await page.waitForFunction(() => (document.querySelector('#terminal-out')?.textContent.match(/herd-/g) ?? []).length >= 1, null, { timeout: 8000 });
await sleep(850);
mark('launch-hostname');
await clickLocator(page.locator('#drawer-close'));
await sleep(400);

// Scroll to templates and build one through the dialog.
await page.mouse.move(1100, 650, { steps: 8 });
await page.mouse.wheel(0, 360);
await sleep(550);
await clickLocator(page.locator('#open-template-btn'));
await page.waitForSelector('#template-dialog[open]');
await sleep(400);
await typeInto(page.locator('#tpl-name'), 'data-worker', 28);
await clickLocator(page.locator('#tpl-warm'), 90);
await page.locator('#tpl-warm').fill('2');
await typeInto(page.locator('#tpl-setup'), `python3 -c "print('prepared')"`, 18);
await sleep(230);
mark('dialog-filled');
await clickLocator(page.locator('#template-submit'), 180);
await page.waitForFunction(() => !document.querySelector('#template-dialog').open, null, { timeout: 20000 });
await page.waitForFunction(() => document.querySelector('#template-list')?.textContent.includes('data-worker'), null, { timeout: 8000 });
await sleep(650);
await page.mouse.move(1180, 520, { steps: 8 });
await sleep(850);
mark('template-built');
await page.mouse.wheel(0, -480);
await sleep(1200);
mark('end');
writeFileSync(join(ROOT, 'recordings', 'ui-timing.json'), JSON.stringify({ t0, durationMs: Date.now() - t0, events }, null, 2));
const video = page.video();
await context.close();
const videoPath = await video.path();
copyFileSync(videoPath, join(ROOT, 'recordings', 'ui-raw.webm'));
await browser.close();
server.kill('SIGTERM');
await sleep(400);
if (server.exitCode === null) server.kill('SIGKILL');
console.log('saved recordings/ui-raw.webm');
