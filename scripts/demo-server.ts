/**
 * Start a seeded simulation-mode Herd server for exploring or recording the console.
 *
 *   npm run demo:server
 *   open http://127.0.0.1:7788/ and sign in with the key printed below
 *
 * Set HERD_PORT to change the port. Everything is in memory / a temporary SQLite database and is removed on exit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { startHerd } from "../src/app.ts";
import { createLogger } from "../src/logger.ts";

const KEY = "hrd_demo_ui_0001";
const ADMIN_KEY = "herd_demo_ui_admin";
const PORT = Number(process.env.HERD_PORT ?? "7788");
const dataDir = process.env.HERD_DATA_DIR ?? mkdtempSync(join(tmpdir(), "herd-demo-ui-"));
const removeOnExit = process.env.HERD_DATA_DIR === undefined;

async function main(): Promise<void> {
  const config = loadConfig(
    {
      ...process.env,
      HERD_SIMULATE: "1",
      HERD_HOST: "127.0.0.1",
      HERD_PORT: String(PORT),
      HERD_DATA_DIR: dataDir,
      HERD_DEFAULT_API_KEY: KEY,
      HERD_ADMIN_KEY: ADMIN_KEY,
      HERD_TICK_MS: "1000",
      HERD_RECONCILE_MS: "600000",
      HERD_LOG_LEVEL: "error",
      HERD_LOG_FORMAT: "text",
    },
    process.cwd(),
  );
  const app = await startHerd(config, { logger: createLogger({ level: "error" }) });
  const base = app.url;

  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const payload = text === "" ? {} : JSON.parse(text);
    if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${text}`);
    return payload;
  };

  // Template one: Python agent image, with a real setup command and a two-machine warm pool.
  const python = await api("POST", "/v1/templates", {
    name: "python-agent",
    image: "python:3.12-slim",
    command: ["sleep"],
    args: ["infinity"],
    setup: [["python3", "-c", "print('baking numpy, pandas and the agent runtime')"]],
    vcpus: 2,
    memory_mib: 1024,
    warm_pool: 2,
    pin: true,
    egress: false,
  });

  // Three callers arrive together: two claim warm machines, the third clones cold from the pinned point.
  const arrivals = await Promise.all([
    api("POST", "/v1/sandboxes", {
      template: "python-agent",
      name: "eval-run-17",
      ttl_seconds: 1800,
      idle_timeout_seconds: 300,
      metadata: { suite: "agentbench", shard: "17" },
      egress: [
        { action: "allow", to: "203.0.113.0/24", protocol: "tcp", ports: [443] },
        { action: "deny", to: "0.0.0.0/0" },
      ],
    }),
    api("POST", "/v1/sandboxes", { template: "python-agent", name: "nightly-agent", ttl_seconds: 1800, idle_timeout_seconds: 300, metadata: { suite: "nightly" } }),
    api("POST", "/v1/sandboxes", { template: "python-agent", name: "quick-check", ttl_seconds: 1800, idle_timeout_seconds: 300, metadata: { suite: "smoke" } }),
  ]);
  const evalSandbox = arrivals[0].sandbox;
  const nightly = arrivals[1].sandbox;
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
  await api("POST", "/v1/sandboxes", { template: "python-agent", name: "batch-04", ttl_seconds: 1800, idle_timeout_seconds: 300, metadata: { batch: "4" } });
  await api("POST", "/v1/sandboxes", { template: "python-agent", name: "facts-agent", ttl_seconds: 1800, idle_timeout_seconds: 300, metadata: { suite: "facts" } });

  // Give one sandbox some files and checkpoints so the inspector has something to show.
  await fetch(`${base}/v1/sandboxes/${evalSandbox.id}/files?path=${encodeURIComponent("/workspace/hello.txt")}&mode=0644`, {
    method: "PUT",
    headers: { authorization: `Bearer ${KEY}` },
    body: "hello from herd\nweight = 6 * 7\n",
  });
  await api("POST", `/v1/sandboxes/${evalSandbox.id}/checkpoints`, { name: "pre-finetune", pin: true });
  await api("POST", `/v1/sandboxes/${evalSandbox.id}/checkpoints`, { name: "baseline", pin: false });

  // One sandbox is asleep, showing the hibernated state and a free worker.
  await api("POST", `/v1/sandboxes/${nightly.id}/hibernate`, {});

  // Template two: a Node worker image, warming one machine.
  await api("POST", "/v1/templates", {
    name: "node-worker",
    image: "node:22-slim",
    command: ["sleep"],
    args: ["infinity"],
    setup: [["node", "-e", "console.log('warming node worker')"]],
    vcpus: 2,
    memory_mib: 1024,
    warm_pool: 1,
    pin: true,
    egress: false,
  });

  const overview = await api("GET", "/v1/overview");
  process.stdout.write(`\nHerd demo server is ready.\n\n`);
  process.stdout.write(`  Console    ${base}/\n`);
  process.stdout.write(`  API key    ${KEY}\n`);
  process.stdout.write(`  Admin key  ${ADMIN_KEY}\n`);
  process.stdout.write(`  Metrics    ${base}/metrics\n\n`);
  process.stdout.write(`  Seeded ${overview.templates.length} templates (${python.template.name}, node-worker) and ${overview.sandboxes.length} sandboxes.\n`);
  process.stdout.write(`  Mode: simulation (virtax/testing control plane + scratch runner). Not VMs.\n`);
  process.stdout.write(`  Press Ctrl+C to stop and remove the temporary database.\n\n`);

  const shutdown = async () => {
    await app.close().catch(() => {});
    if (removeOnExit) rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  process.stderr.write(`demo-server failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
