#!/usr/bin/env node
/**
 * End-to-end browser smoke test for the Herd console.
 *
 * Starts a seeded simulation server on an ephemeral port, drives the real UI with Chromium through playwright-core,
 * and asserts console errors are empty. Requires a Chromium binary: set HERD_CHROMIUM=/path/to/chrome, or run
 * `npx playwright install chromium` once. This is optional and separate from `npm test`.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.HERD_BROWSER_PORT ?? "7797");
const KEY = "hrd_demo_ui_0001";
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function findChromium() {
  const explicit = process.env.HERD_CHROMIUM;
  if (explicit !== undefined && existsSync(explicit)) return explicit;
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  const versions = readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse();
  for (const version of versions) {
    for (const suffix of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
      const candidate = join(cache, version, suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function check(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

async function waitForServer(port, output) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (output.text.includes("Herd demo server is ready.")) return;
    if (output.exitCode !== null) throw new Error(`demo server exited early (${output.exitCode}): ${output.text}`);
    await sleep(150);
  }
  throw new Error(`demo server did not become ready:\n${output.text}`);
}

async function main() {
  const executablePath = findChromium();
  if (executablePath === undefined) {
    console.error("No Chromium binary found. Set HERD_CHROMIUM or run `npx playwright install chromium`.");
    process.exitCode = 2;
    return;
  }
  const output = { text: "", exitCode: null };
  const serverEnv = { ...process.env, HERD_PORT: String(PORT), NO_COLOR: "1" };
  delete serverEnv.HERD_DATA_DIR;
  const server = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "scripts/demo-server.ts"], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  output.text += "";
  server.stdout.on("data", (chunk) => { output.text += chunk.toString(); });
  server.stderr.on("data", (chunk) => { output.text += chunk.toString(); });
  server.on("exit", (code) => { output.exitCode = code; });

  let browser;
  try {
    await waitForServer(PORT, output);
    const base = `http://127.0.0.1:${PORT}`;
    browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));

    await page.goto(`${base}/`, { waitUntil: "networkidle" });
    await page.waitForSelector("#login-form");
    check((await page.title()).includes("Herd"), "login page title");
    await page.fill("#api-key-input", "hrd_wrong_key");
    await page.click("#login-submit");
    await page.waitForFunction(() => !document.querySelector("#login-error").hidden);
    check((await page.locator("#login-error").innerText()).includes("not accepted") || (await page.locator("#login-error").innerText()).includes("invalid"), "bad key is rejected in the form");
    errors.length = 0; // the intentional 401 above shows up as a browser resource error
    await page.fill("#api-key-input", KEY);
    await page.click("#login-submit");
    await page.waitForSelector("#app-view:not([hidden])");
    await page.waitForSelector(".sandbox-row");
    console.log("✓ sign in and seeded overview");
    check((await page.locator("#stat-running").innerText()) === "4", "4 running sandboxes");
    check((await page.locator("#stat-asleep").innerText()) === "1", "1 asleep sandbox");
    check((await page.locator("#stat-warm").innerText()) === "3", "3 warm machines");
    check((await page.locator(".sandbox-row").count()) === 5, "5 sandbox rows");
    check((await page.locator(".template-card").count()) === 2, "2 template cards");

    // Inspector and terminal.
    await page.locator(".sandbox-row", { hasText: "eval-run-17" }).click();
    await page.waitForSelector("#drawer.open");
    await page.waitForFunction(() => document.querySelector("#checkpoint-list")?.textContent.includes("pre-finetune"), null, { timeout: 8000 });
    check((await page.locator("#drawer-egress").innerText()).includes("allow 203.0.113.0/24"), "egress rules shown");
    await page.fill("#terminal-input", `python3 -c "print(open('/workspace/hello.txt').read().strip().upper())"`);
    await page.press("#terminal-input", "Enter");
    await page.waitForFunction(() => document.querySelector("#terminal-out")?.textContent.includes("HELLO FROM HERD"), null, { timeout: 8000 });
    console.log("✓ open inspector and run a command in the terminal");
    await page.click("#drawer-close");
    await page.waitForTimeout(300);

    // Launch through the form.
    await page.fill("#launch-name", "browser-agent");
    await page.fill("#launch-ttl", "240");
    await page.fill("#launch-idle", "90");
    await page.selectOption("#launch-egress", "allow");
    await page.fill("#launch-allow", "203.0.113.0/24:443, 198.51.100.7:80");
    await page.click("#launch-submit");
    await page.waitForSelector("#drawer.open");
    await page.waitForFunction(() => document.querySelector("#drawer-title")?.textContent === "browser-agent", null, { timeout: 8000 });
    check((await page.locator("#drawer-egress").innerText()).includes("allow 198.51.100.7 tcp 80"), "allow list serialized to egress rules");
    console.log("✓ launch a sandbox from the form with an egress allow list");

    // Hibernate, wake on command, pause and resume.
    await page.click('[data-action="hibernate"]');
    await page.waitForFunction(() => document.querySelector("#drawer-meta")?.textContent.includes("none, hibernated"), null, { timeout: 8000 });
    await page.fill("#terminal-input", "hostname");
    await page.press("#terminal-input", "Enter");
    await page.waitForFunction(() => document.querySelector("#terminal-out")?.textContent.includes("woke from hibernation"), null, { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('[data-action="pause"]') !== null, null, { timeout: 8000 });
    await page.click('[data-action="pause"]');
    await page.waitForFunction(() => document.querySelector('[data-action="resume"]') !== null && document.querySelector("#terminal-input").disabled, null, { timeout: 8000 });
    await page.click('[data-action="resume"]');
    await page.waitForFunction(() => document.querySelector('[data-action="pause"]') !== null && !document.querySelector("#terminal-input").disabled, null, { timeout: 8000 });
    console.log("✓ hibernate, command auto-wake, pause and resume");

    // Checkpoint and fork.
    await page.fill("#checkpoint-name", "browser-checkpoint");
    await page.check("#checkpoint-pin");
    await page.click("#checkpoint-submit");
    await page.waitForFunction(() => document.querySelector("#checkpoint-list")?.textContent.includes("browser-checkpoint"), null, { timeout: 8000 });
    const sourceId = await page.locator("#drawer-id").innerText();
    await page.click('[data-fork-cp]');
    await page.waitForFunction((oldId) => {
      const id = document.querySelector("#drawer-id")?.textContent ?? "";
      return id !== oldId && id.startsWith("sbx_");
    }, sourceId, { timeout: 8000 });
    const forkId = await page.locator("#drawer-id").innerText();
    check(forkId !== sourceId, "fork has its own id");
    await page.waitForTimeout(400);
    await page.click("#drawer-close");
    await page.waitForTimeout(300);
    console.log("✓ checkpoint and fork from the inspector");

    // Build a template via the dialog.
    await page.click("#open-template-btn");
    await page.waitForSelector("#template-dialog[open]");
    await page.fill("#tpl-name", "browser-built");
    await page.fill("#tpl-image", "python:3.12-slim");
    await page.fill("#tpl-warm", "1");
    await page.fill("#tpl-setup", "python3 -c \"print('browser template')\"");
    await page.click("#template-submit");
    await page.waitForFunction(() => !document.querySelector("#template-dialog").open, null, { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelector("#template-list")?.textContent.includes("browser-built"), null, { timeout: 8000 });
    await page.waitForTimeout(400);
    console.log("✓ build a template from the dialog");

    // Persisted sign-in and mobile layout.
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector("#app-view:not([hidden])");
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobile.newPage();
    const mobileErrors = [];
    mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));
    await mobilePage.goto(`${base}/`, { waitUntil: "networkidle" });
    await mobilePage.fill("#api-key-input", KEY);
    await mobilePage.click("#login-submit");
    await mobilePage.waitForSelector("#app-view:not([hidden])");
    await mobilePage.waitForSelector(".sandbox-row");
    const overflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 1, `mobile layout does not overflow horizontally (overflow ${overflow}px)`);
    await mobile.close();
    await page.close();
    check(errors.length === 0, `no browser console errors: ${JSON.stringify(errors)}`);
    check(mobileErrors.length === 0, `no mobile page errors: ${JSON.stringify(mobileErrors)}`);
    console.log("✓ persisted sign-in, mobile layout and zero console errors");
    console.log("\nBrowser test passed.");
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {});
    server.kill("SIGTERM");
    await sleep(300);
    if (server.exitCode === null) server.kill("SIGKILL");
  }
}

main().catch((error) => {
  console.error(`Browser test failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
