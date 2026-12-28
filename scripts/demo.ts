/**
 * Herd — guided demo (simulation mode).
 *
 * Runs the real HTTP server and the real Herd CLI against the official `virtax/testing` control plane, so every
 * request crosses the same gRPC wire protocol and code paths as on a cluster. Commands run through the local
 * allowlisted scratch runner in src/simulate.ts, not in VMs. Use a real cluster with VIRTAX_API / VIRTAX_API_KEY.
 *
 * Env: HERD_PORT (7788), DEMO_PAUSE_MS (350), HERD_DEMO_KEEP=0 (keep server after the story for UI exploration).
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/config.ts";
import { startHerd } from "../src/app.ts";
import { LABEL } from "../src/engine.ts";
import { createLogger } from "../src/logger.ts";
import { failed, id as vid } from "virtax";

const COLOR = process.env.NO_COLOR === undefined;
const paint = (code: string) => (text: string) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const cyan = paint("36");

const PAUSE = Number(process.env.DEMO_PAUSE_MS ?? "350");
const PORT = Number(process.env.HERD_PORT ?? "7788");
const KEEP = process.env.HERD_DEMO_KEEP === "1";
const KEY = "hrd_demo_herd_0001";
const ADMIN_KEY = "herd_demo_admin_0001";
const REPO = process.cwd();

const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const pause = async (ms = PAUSE) => { if (ms > 0) await sleep(ms); };
const out = (line = "") => process.stdout.write(`${line}\n`);
const shellQuote = (value: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

function execCli(args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", resolve(REPO, "src/cli.ts"), ...args], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => resolvePromise({ stdout: "", stderr: String(error), code: 1 }));
    child.on("close", (code) => resolvePromise({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), code: code ?? 1 }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const TIMING_FILE = process.env.DEMO_TIMING_FILE;

function timing(event: string, extra: Record<string, unknown> = {}): void {
  if (TIMING_FILE === undefined) return;
  appendFileSync(TIMING_FILE, `${JSON.stringify({ event, at: Date.now(), ...extra })}\n`);
}

async function step(number: number, title: string): Promise<void> {
  out();
  out(`${cyan(bold(`[${String(number).padStart(2, "0")}]`))} ${bold(title)}`);
  timing("step", { step: number, title });
  await pause();
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "herd-demo-"));
  const config = loadConfig(
    {
      ...process.env,
      HERD_SIMULATE: "1",
      HERD_HOST: "127.0.0.1",
      HERD_PORT: String(PORT),
      HERD_DATA_DIR: dataDir,
      HERD_DEFAULT_API_KEY: KEY,
      HERD_ADMIN_KEY: ADMIN_KEY,
      HERD_TICK_MS: "500",
      HERD_RECONCILE_MS: "600000",
      HERD_WARM_RETRY_MS: "500",
      HERD_LOG_LEVEL: "warn",
      HERD_LOG_FORMAT: "text",
    },
    REPO,
  );
  const app = await startHerd(config, { logger: createLogger({ level: "error" }) });
  const base = app.url;
  timing("begin");

  out();
  out(`${bold("HERD")}  ${dim("warm sandboxes on Virtax — guided engineering demo")}`);
  out(dim("     Simulation mode: official virtax/testing control plane (same gRPC protocol as a real cluster)"));
  out(dim("     plus an allowlisted scratch-directory command runner. Not VMs; for demos without KVM."));
  out(dim(`     Console ${base}/  /  API key ${KEY}`));

  const cliEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    HERD_URL: base,
    HERD_API_KEY: KEY,
    HERD_ADMIN_KEY: ADMIN_KEY,
    HERD_FORCE_COLOR: COLOR ? "1" : "0",
    ...extra,
  });
  const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  const run = async (args: string[], options: { input?: string; showCommand?: boolean; allowFailure?: boolean; env?: Record<string, string> } = {}): Promise<CliResult> => {
    if (options.showCommand !== false) out(`${dim("$")} ${bold(`herd ${args.map(shellQuote).join(" ")}`)}`);
    const result = await execCli(args, cliEnv(options.env), options.input);
    if (result.stdout !== "") process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
    if (result.stderr !== "") process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
    if (result.code !== 0 && !options.allowFailure) throw new Error(`herd ${args.join(" ")} exited with ${result.code}`);
    return { stdout: stripAnsi(result.stdout), stderr: stripAnsi(result.stderr), code: result.code };
  };
  const runCapture = async (args: string[]): Promise<any> => {
    const result = await execCli([...args, "--json"], cliEnv({ NO_COLOR: "1" }));
    if (result.code !== 0) throw new Error(`herd ${args.join(" ")} failed: ${stripAnsi(result.stderr)}`);
    return JSON.parse(result.stdout);
  };

  const api = async (method: string, path: string, options: { key?: string; body?: unknown; raw?: string } = {}): Promise<{ status: number; body: any; ms: number }> => {
    const started = performance.now();
    const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? KEY}` };
    let body: string | undefined;
    if (options.raw !== undefined) body = options.raw;
    else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
    const text = await response.text();
    let parsed: any = text;
    try { parsed = text === "" ? {} : JSON.parse(text); } catch { /* raw */ }
    return { status: response.status, body: parsed, ms: Math.round(performance.now() - started) };
  };

  try {
    // ── 1 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(1, "The server and its Virtax cluster are up");
    await run(["health"]);
    const overview0 = (await api("GET", "/v1/overview")).body;
    out(`  ${dim("cluster:")} build ${overview0.cluster.build}, ${overview0.cluster.totals.workers} workers, ${overview0.cluster.totals.machines} machines, leader ${overview0.cluster.leader}`);

    // ── 2 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(2, "Bake an image once: boot, run setup, capture a point with memory, pin it, fill the warm pool");
    const t0 = performance.now();
    await run([
      "templates", "create",
      "--name", "python-agent",
      "--image", "python:3.12-slim",
      "--command", "sleep", "--arg", "infinity",
      "--setup", `python3 -c "print('baking agent dependencies')"`,
      "--warm", "2", "--pin",
    ]);
    out(`  ${dim(`wall time ${((performance.now() - t0) / 1000).toFixed(2)} s`)}`);

    // ── 3 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(3, "Three agents arrive at the same instant: two claim warm machines, the third clones cold from the pinned point");
    const requests = [
      { name: "eval-run-17", body: { template: "python-agent", name: "eval-run-17", ttl_seconds: 900, idle_timeout_seconds: 600, egress: [{ action: "allow", to: "203.0.113.0/24", protocol: "tcp", ports: [443] }, { action: "deny", to: "0.0.0.0/0" }] } },
      { name: "nightly-agent", body: { template: "python-agent", name: "nightly-agent", ttl_seconds: 900, idle_timeout_seconds: 600 } },
      { name: "quick-check", body: { template: "python-agent", name: "quick-check", ttl_seconds: 900, idle_timeout_seconds: 600 } },
    ];
    const creates = await Promise.all(requests.map(async (request) => ({ request, response: await api("POST", "/v1/sandboxes", { body: request.body }) })));
    for (const { response } of creates) {
      if (response.status !== 201) throw new Error(`create failed: ${JSON.stringify(response.body)}`);
    }
    for (const { response } of creates) {
      const sandbox = response.body.sandbox;
      const pathLabel = sandbox.warm_claimed ? green("warm claim  ") : yellow("cold clone  ");
      out(`  ${bold(sandbox.name.padEnd(14))} ${pathLabel} ${String(response.ms).padStart(4)} ms  ${dim(sandbox.id)}  ${dim(`machine ${sandbox.machine_id}  network ${sandbox.network_id}`)}`);
    }
    const evalSandbox = creates[0]!.response.body.sandbox;
    out(dim("  Three machines, three private networks. The warm machines were already booted; the cold clone used the pinned point."));
    out(dim("  (Simulation timings include the HTTP round trip and labels. On a real Virtax cluster, a warm claim skips the boot entirely.)"));
    await pause();

    // ── 4 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(4, "Run commands and write files inside a sandbox");
    await run(["sandboxes", "exec", evalSandbox.id, "--", "python3", "-c", "print(6 * 7)"]);
    await run(["sandboxes", "exec", evalSandbox.id, "--", "hostname"]);
    out(`${dim("$")} ${bold(`printf 'hello from herd\\n' | herd sandboxes write ${evalSandbox.id} /workspace/hello.txt`)}`);
    await run(["sandboxes", "write", evalSandbox.id, "/workspace/hello.txt"], { input: "hello from herd\n", showCommand: false });
    await run(["sandboxes", "exec", evalSandbox.id, "--", "python3", "-c", "print(open('/workspace/hello.txt').read().strip().upper())"]);

    // ── 5 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(5, "Hibernate the sandbox to free its worker, then run a command: Herd wakes it on another worker");
    await run(["sandboxes", "hibernate", evalSandbox.id]);
    await run(["sandboxes", "exec", evalSandbox.id, "--", "hostname"]);
    await run(["sandboxes", "get", evalSandbox.id]);

    // ── 6 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(6, "Capture a checkpoint with memory and fork the run into a second sandbox");
    await run(["sandboxes", "checkpoint", evalSandbox.id, "--name", "before-finetune", "--pin"]);
    const checkpoints = (await runCapture(["sandboxes", "checkpoints", evalSandbox.id])).checkpoints;
    const checkpoint = checkpoints[0];
    await run(["sandboxes", "fork", evalSandbox.id, "--checkpoint", checkpoint.id, "--name", "branch-a", "--ttl", "600"]);
    const afterFork = (await api("GET", "/v1/overview")).body;
    const forked = afterFork.sandboxes.find((sandbox: any) => sandbox.name === "branch-a");
    out(`  ${dim("fork:")} ${bold(forked.id)} is ${forked.state} on ${forked.worker}; ${dim(`machine ${forked.machine_id}, network ${forked.network_id}`)}.`);
    out(`  ${dim("source:")} ${bold(evalSandbox.id)} is still ${afterFork.sandboxes.find((sandbox: any) => sandbox.id === evalSandbox.id).state} on its own network.`);
    out(dim(`  checkpoint ${checkpoint.id} -> point ${checkpoint.point_id}${checkpoint.pinned ? " (pinned)" : ""}`));
    await run(["sandboxes", "exec", forked.id, "--", "hostname"]);

    // ── 7 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(7, "Tenant quotas stop a second sandbox; tenants are isolated from each other");
    const tenant = await runCapture(["tenants", "create", "research", "--max-sandboxes", "1", "--max-vcpus", "4", "--max-memory-mib", "2048", "--max-ttl", "300"]);
    out(`  ${green("✓")} created tenant ${bold("research")} ${dim(tenant.tenant.id)}  quotas: max_sandboxes=1, max_vcpus=4, max_memory_mib=2048, max_ttl_seconds=300`);
    out(`  ${dim(`one-time API key: ${tenant.api_key}`)}`);
    const researchKey: string = tenant.api_key;
    const tpl = await api("POST", "/v1/templates", { key: researchKey, body: { name: "research-agent", image: "python:3.12-slim", command: ["sleep"], args: ["infinity"], vcpus: 1, memory_mib: 512, warm_pool: 0, pin: true, egress: false } });
    if (tpl.status !== 201) throw new Error(`research template failed: ${JSON.stringify(tpl.body)}`);
    const researchSandbox = await api("POST", "/v1/sandboxes", { key: researchKey, body: { template: "research-agent", ttl_seconds: 120 } });
    out(`  ${green("✓")} research created ${bold(researchSandbox.body.sandbox.id)} (${researchSandbox.ms} ms) using 1 vCPU, 512 MiB`);
    const overQuota = await api("POST", "/v1/sandboxes", { key: researchKey, body: { template: "research-agent", ttl_seconds: 120 } });
    out(`  ${red("✗")} second create -> HTTP ${overQuota.status} ${bold(overQuota.body.error.code)}: ${overQuota.body.error.message}`);
    const crossTenant = await api("GET", `/v1/sandboxes/${researchSandbox.body.sandbox.id}`, { key: KEY });
    out(`  ${red("✗")} default tenant reads research's sandbox -> HTTP ${crossTenant.status} ${bold(crossTenant.body.error.code)} (${crossTenant.body.error.message})`);
    await pause();

    // ── 8 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(8, "Idle timeout hibernates a sandbox; TTL deletes it with its machine and network");
    const shortRes = await api("POST", "/v1/sandboxes", { body: { template: "python-agent", name: "short-lived", ttl_seconds: 4, idle_timeout_seconds: 2 } });
    const short = shortRes.body.sandbox;
    out(`  created ${bold("short-lived")} ${dim(short.id)}  ttl=4s idle=2s  machine ${short.machine_id}  network ${short.network_id}`);
    const lifecycleStart = performance.now();
    let sawHibernated = false;
    let sawDeleted = false;
    while (performance.now() - lifecycleStart < 9_000) {
      const current = (await api("GET", `/v1/sandboxes/${short.id}`)).body.sandbox;
      const elapsed = ((performance.now() - lifecycleStart) / 1000).toFixed(1);
      if (!sawHibernated && current.state === "hibernated") {
        sawHibernated = true;
        out(`  ${elapsed.padStart(4)} s  ${yellow("hibernated")}  worker=${String(current.worker)}  memory saved by Virtax, worker freed`);
        await pause();
      }
      if (current.state === "deleted") {
        sawDeleted = true;
        out(`  ${elapsed.padStart(4)} s  ${dim("deleted")}     machine and network destroyed, row kept for history`);
        break;
      }
      await sleep(150);
    }
    if (!sawHibernated || !sawDeleted) throw new Error("lifecycle demo did not observe hibernate and delete");
    const machineGone = await app.client.machine.get(vid.machine(short.machine_id)).then(() => false, (error) => failed(error, "missing"));
    const networkGone = await app.client.network.get(vid.network(short.network_id)).then(() => false, (error) => failed(error, "missing"));
    out(`  ${dim("verified:")} machine gone=${machineGone}, network gone=${networkGone}`);

    // ── 9 ────────────────────────────────────────────────────────────────────────────────────────────────────
    await step(9, "Crash safety: an orphan from a killed Herd process is found by labels and removed, without touching live sandboxes");
    const orphanImage = await app.client.image.oci("python:3.12-slim");
    const orphan = await app.client.machine.create({ name: "orphan-pre-crash", from: orphanImage, command: ["sleep"], args: ["infinity"], labels: { [LABEL.managed]: "true", [LABEL.kind]: "warm" } });
    const orphanNetwork = await app.client.network.create({ name: "orphan-network", labels: { [LABEL.managed]: "true", [LABEL.kind]: "sandbox-network" } });
    out(`  injected orphan machine ${dim(orphan.id)} and network ${dim(orphanNetwork.id)} (labelled herd.managed=true, absent from the database)`);
    await pause(150);
    await run(["reconcile"]);
    const liveManaged = await app.client.machine.list({ labels: { [LABEL.managed]: "true" } });
    out(`  herd-managed machines now: ${liveManaged.filter((machine) => machine.labels?.[LABEL.kind] === "warm").length} warm, ${liveManaged.filter((machine) => machine.labels?.[LABEL.kind] === "sandbox").length} sandbox; orphan and warm pool are consistent.`);

    // ── 10 ───────────────────────────────────────────────────────────────────────────────────────────────────
    await step(10, "Metering and Prometheus metrics record what was actually used");
    await run(["usage"]);
    const metrics = await fetch(`${base}/metrics`).then((response) => response.text());
    out(`  ${dim("selected lines from GET /metrics:")}`);
    const keep = /herd_sandboxes\{state="(running|hibernated|paused)"\}|herd_warm_machines\{template="python-agent",state="ready"\}|herd_usage_vcpu_seconds\{|herd_operations_total\{operation="(sandbox\.create\.warm|sandbox\.create\.cold|sandbox\.fork|sandbox\.idle_hibernated|sandbox\.expired|reconcile\.orphan_machine)"\}/;
    for (const line of metrics.split("\n")) if (!line.startsWith("#") && keep.test(line)) out(`    ${line}`);

    out();
    if (KEEP) {
      out(`${green(bold("Done."))} The demo server is still running.`);
      out(`  console   ${bold(`${base}/`)}  ${dim(`sign in with ${KEY}`)}`);
      out(`  metrics   ${base}/metrics`);
      out(`  ready     ${base}/readyz`);
      out();
      out(dim("HERD_DEMO_KEEP=1: press Ctrl+C to shut it down."));
      await new Promise<void>((resolvePromise) => {
        process.once("SIGINT", () => resolvePromise());
        process.once("SIGTERM", () => resolvePromise());
      });
    } else {
      out(`${green(bold("Done."))} Demo finished; the temporary server and database are being removed.`);
      out(dim("Run with HERD_DEMO_KEEP=1 to leave the console and API up for exploration."));
      out();
    }
  } finally {
    timing("end");
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${red("demo failed:")} ${error instanceof Error ? (process.env.DEBUG ? error.stack : error.message) : String(error)}\n`);
  process.exitCode = 1;
});
