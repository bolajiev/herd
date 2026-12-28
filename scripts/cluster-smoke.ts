/**
 * Real-cluster smoke test. Runs the full Herd lifecycle against a Virtax cluster, through the official `virtax` SDK.
 *
 *   VIRTAX_API=https://api.example.com VIRTAX_API_KEY=... npm run smoke:cluster
 *
 * Optional:
 *   HERD_SMOKE_IMAGE   OCI image to bake (default docker.io/library/busybox:1.37)
 *   HERD_SMOKE_WARM    warm pool size (default 1)
 *   HERD_SMOKE_PIN     0 to skip pinning the template point (default: pin)
 *
 * The smoke test removes its sandboxes, checkpoints, template, point and disks when it finishes, including on failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { startHerd } from "../src/app.ts";
import { createLogger } from "../src/logger.ts";
import { HerdError } from "../src/errors.ts";
import type { TemplatePublic } from "../src/types.ts";

const COLOR = process.env.NO_COLOR === undefined;
const paint = (code: string) => (text: string) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const green = paint("32");
const red = paint("31");

const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

async function main(): Promise<void> {
  if (!process.env.VIRTAX_API) {
    process.stderr.write("VIRTAX_API is not set. Point it at your cluster's API (for example https://api.example.com) and set VIRTAX_API_KEY.\n");
    process.exitCode = 2;
    return;
  }
  const dataDir = mkdtempSync(join(tmpdir(), "herd-smoke-"));
  const key = "hrd_cluster_smoke_local";
  const config = {
    ...loadConfig({ ...process.env, HERD_SIMULATE: "0", HERD_DATA_DIR: dataDir, HERD_DEFAULT_API_KEY: key, HERD_TICK_MS: "5000", HERD_LOG_LEVEL: process.env.HERD_LOG_LEVEL ?? "warn" }, process.cwd()),
    port: 0,
  };
  const app = await startHerd(config, { logger: createLogger({ level: "warn" }), scheduler: false, reconcile: true });
  const say = (message: string) => process.stdout.write(`${message}\n`);
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const result = await fn();
    say(`  ${green("✓")} ${label} ${dim(`${Math.round(performance.now() - started)} ms`)}`);
    return result;
  };

  const image = process.env.HERD_SMOKE_IMAGE ?? "docker.io/library/busybox:1.37";
  const warm = Number(process.env.HERD_SMOKE_WARM ?? "1");
  const pin = process.env.HERD_SMOKE_PIN !== "0";
  const name = `herd-smoke-${Date.now().toString(36)}`;
  let templateId: string | undefined;
  const sandboxIds: string[] = [];
  const checkpointIds: string[] = [];

  try {
    say(`\n${bold("Herd cluster smoke test")}  ${dim(`image ${image}, warm pool ${warm}, pin ${pin}`)}`);
    say(`  API ${config.virtaxApi}  build ${(await app.engine.clusterInfo(true)).build}`);

    const template: TemplatePublic = await timed("template baked, captured, pinned and warmed", () =>
      app.engine.createTemplate(app.engine.db.getTenantByName("default")!.id, {
        name,
        image,
        command: ["sleep"],
        args: ["3600"],
        setup: [["sh", "-c", "echo baked > /tmp/herd-baked.txt"]],
        vcpus: 1,
        memory_mib: 512,
        warm_pool: warm,
        pin,
        egress: false,
      }),
    );
    templateId = template.id;
    say(`    template ${template.id}  point ${template.point_id}  warm ${template.warm.ready}/${template.warm_pool}  disk ${template.disk_gib} GiB`);

    const sandbox = await timed("sandbox created", () =>
      app.engine.createSandbox(app.engine.db.getTenantByName("default")!, { template: template.id, name: `${name}-1`, ttl_seconds: 600, idle_timeout_seconds: 120 }),
    );
    sandboxIds.push(sandbox.id);
    say(`    sandbox ${sandbox.id}  path ${sandbox.warm_claimed ? "warm claim" : "cold clone"}  machine ${sandbox.machine_id}  network ${sandbox.network_id}  worker ${sandbox.worker}`);

    const hostname = await timed("exec hostname", () => app.engine.execSandbox(sandbox.tenant_id, sandbox.id, { command: ["hostname"], timeout_seconds: 30 }));
    say(`    ${hostname.stdout.trim()}`);
    await app.engine.writeFile(sandbox.tenant_id, sandbox.id, "/tmp/herd-smoke.txt", new TextEncoder().encode("hello from herd\n"));
    const read = await timed("write + read /tmp/herd-smoke.txt", () => app.engine.readFile(sandbox.tenant_id, sandbox.id, "/tmp/herd-smoke.txt"));
    say(`    ${new TextDecoder().decode(read).trim()}`);

    const checkpoint = await timed("checkpoint captured", () => app.engine.checkpointSandbox(sandbox.tenant_id, sandbox.id, { name: "smoke", pin: false }));
    checkpointIds.push(checkpoint.id);
    say(`    checkpoint ${checkpoint.id} -> point ${checkpoint.point_id}`);

    const fork = await timed("fork created from checkpoint", () =>
      app.engine.forkSandbox(app.engine.db.getTenantByName("default")!, sandbox.id, { checkpoint_id: checkpoint.id, name: `${name}-fork`, ttl_seconds: 600, idle_timeout_seconds: 120 }),
    );
    sandboxIds.push(fork.id);
    say(`    fork ${fork.id}  machine ${fork.machine_id}  network ${fork.network_id}  worker ${fork.worker}`);
    await timed("exec inside fork", () => app.engine.execSandbox(fork.tenant_id, fork.id, { command: ["hostname"], timeout_seconds: 30 }));

    const slept = await timed("hibernate", () => app.engine.hibernateSandbox(sandbox.tenant_id, sandbox.id, "smoke"));
    say(`    state ${slept.state}  worker ${String(slept.worker)}`);
    const woken = await timed("command auto-wakes sandbox", () => app.engine.execSandbox(sandbox.tenant_id, sandbox.id, { command: ["hostname"], timeout_seconds: 30 }));
    say(`    woke=${woken.woke}  output ${woken.stdout.trim()}  worker ${app.engine.getSandbox(sandbox.tenant_id, sandbox.id).worker}`);

    say(`\n${green(bold("Cluster smoke test passed."))}`);
  } catch (error) {
    process.stderr.write(`\n${red("Cluster smoke test failed:")} ${error instanceof HerdError ? `${error.code}: ${error.message} ${JSON.stringify(error.details ?? {})}` : error instanceof Error ? (process.env.DEBUG ? error.stack : error.message) : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    // Best-effort cleanup, even after a failure halfway through.
    const tenant = app.engine.db.getTenantByName("default");
    if (tenant !== undefined) {
      for (const id of checkpointIds) await app.engine.deleteCheckpoint(tenant.id, id).catch(() => {});
      for (const id of sandboxIds) await app.engine.deleteSandbox(tenant.id, id, "smoke-cleanup").catch(() => {});
      if (templateId !== undefined) await app.engine.deleteTemplate(tenant.id, templateId).catch((error) => say(dim(`  cleanup: could not delete template ${templateId}: ${error instanceof Error ? error.message : String(error)}`)));
    }
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
    // Give libuv a moment to flush stdout on slow pipes.
    await sleep(20);
  }
}

void main();
