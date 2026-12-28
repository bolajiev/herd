import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, id, type Client } from "virtax";
import { control, type Control, type FakeExec, type FakeRan } from "virtax/testing";
import { startHerd, type HerdApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { EngineOptions } from "../src/engine.ts";
import { silentLogger } from "../src/logger.ts";

export const TEST_KEY = "hrd_test_default_key_0001";
export const TEST_ADMIN_KEY = "herd_test_admin_key";
export const OTHER_KEY = "hrd_test_other_key_0002";

export type ExecHandler = (exec: FakeExec, files: Map<string, any>) => FakeRan | Promise<FakeRan>;

export interface HarnessOptions {
  exec?: ExecHandler;
  now?: () => number;
  dataDir?: string;
  key?: string;
  adminKey?: string;
  config?: Partial<Config>;
  engineOptions?: Partial<EngineOptions>;
  /** Reuse an existing fake control plane (for restart tests). The caller must not close it through the harness. */
  existingControl?: Control;
  /** Keep dataDir after close (for restart tests). */
  keepDataDir?: boolean;
  /** Override whether the harness owns the control plane. */
  ownsControl?: boolean;
}

export interface ApiResponse {
  status: number;
  body: any;
  text: string;
  bytes: Uint8Array;
  headers: Headers;
}

export interface Harness {
  app: HerdApp;
  control: Control;
  client: Client;
  url: string;
  dataDir: string;
  key: string;
  adminKey: string;
  ownsControl: boolean;
  closed: boolean;
  call(method: string, path: string, options?: { key?: string | null; admin?: boolean; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string> }): Promise<ApiResponse>;
  admin(method: string, path: string, body?: unknown): Promise<ApiResponse>;
  close(): Promise<void>;
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const key = options.key ?? TEST_KEY;
  const adminKey = options.adminKey ?? TEST_ADMIN_KEY;
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "herd-test-"));
  const ownsControl = options.ownsControl ?? options.existingControl === undefined;
  const ctl = options.existingControl ?? (await control({ exec: options.exec ?? (() => ({ output: "ok\n", code: 0 })) }));
  const client = await connect({ endpoint: "api.test.herd.local" });
  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    simulate: false,
    adminKey,
    defaultApiKey: key,
    defaultTenantName: "default",
    tickMs: 3_600_000,
    reconcileEveryMs: 3_600_000,
    warmRetryMs: 50,
    logLevel: "silent",
    logFormat: "text",
    consoleDir: resolve(process.cwd(), "console"),
    requestTimeoutMs: 30_000,
    ...(options.config ?? {}),
  };
  const app = await startHerd(config, {
    client,
    logger: silentLogger,
    scheduler: false,
    reconcile: true,
    bootstrap: true,
    engineOptions: {
      waitTimeoutMs: 2_000,
      reconcileEveryMs: 3_600_000,
      warmRetryMs: 50,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.engineOptions ?? {}),
    },
  });

  let closed = false;
  const harness: Harness = {
    app,
    control: ctl,
    client,
    url: app.url,
    dataDir,
    key,
    adminKey,
    ownsControl,
    get closed() {
      return closed;
    },
    call: (method, path, callOptions = {}) => call(app.url, method, path, callOptions),
    admin: (method, path, body) => call(app.url, method, path, { admin: true, adminKey, body }),
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close();
      if (ownsControl) await ctl.close().catch(() => {});
      if (options.keepDataDir !== true) rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return harness;
}

export async function call(
  baseUrl: string,
  method: string,
  path: string,
  options: { key?: string | null; admin?: boolean; adminKey?: string; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string> } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.admin === true) {
    headers.authorization = `Bearer ${options.adminKey ?? TEST_ADMIN_KEY}`;
  } else if (options.key === undefined) {
    headers.authorization = `Bearer ${TEST_KEY}`;
  } else if (options.key !== null) {
    headers.authorization = `Bearer ${options.key}`;
  }
  let body: RequestInit["body"];
  if (options.raw !== undefined) {
    body = typeof options.raw === "string" ? options.raw : Buffer.from(options.raw);
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  const type = response.headers.get("content-type") ?? "";
  let parsed: any = text;
  if (type.includes("application/json") && text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: response.status, body: parsed, text, bytes, headers: response.headers };
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  throw new Error("waitFor timed out");
}

/** Stop and remove a machine directly through Virtax, behind Herd's back, as a failure or an operator would. */
export async function killMachine(client: Client, machineId: string): Promise<void> {
  try {
    await client.machine.stop(id.machine(machineId), { wait: true, signal: AbortSignal.timeout(5_000) });
  } catch {
    // already stopped or gone
  }
  await client.machine.remove(id.machine(machineId), { disks: "all" }).catch(() => {});
}

export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}
