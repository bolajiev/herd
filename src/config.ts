import { resolve } from "node:path";
import { assertInt } from "./util.ts";
import { HerdError } from "./errors.ts";
import type { LogLevel } from "./logger.ts";

export interface Config {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly simulate: boolean;
  readonly virtaxApi?: string;
  readonly virtaxApiKey?: string;
  readonly adminKey?: string;
  readonly defaultApiKey?: string;
  readonly defaultTenantName: string;
  readonly tickMs: number;
  readonly reconcileEveryMs: number;
  readonly warmRetryMs: number;
  readonly logLevel: LogLevel;
  readonly logFormat: "text" | "json";
  readonly consoleDir: string;
  readonly requestTimeoutMs: number;
}

function envString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max = 3_600_000): number {
  const raw = envString(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  try {
    return assertInt(parsed, name, { min: 1, max });
  } catch (error) {
    if (error instanceof HerdError) throw new Error(`invalid ${name}: ${error.message}`);
    throw error;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  const port = envString(env, "HERD_PORT") === undefined ? 7777 : positiveInt(env, "HERD_PORT", 7777, 65535);
  const logLevel = (envString(env, "HERD_LOG_LEVEL") ?? "info") as LogLevel;
  if (!["debug", "info", "warn", "error", "silent"].includes(logLevel)) {
    throw new Error("invalid HERD_LOG_LEVEL: use debug, info, warn, error or silent");
  }
  const logFormat = (envString(env, "HERD_LOG_FORMAT") ?? "text") as "text" | "json";
  if (!["text", "json"].includes(logFormat)) throw new Error("invalid HERD_LOG_FORMAT: use text or json");
  return {
    host: envString(env, "HERD_HOST") ?? "127.0.0.1",
    port,
    dataDir: resolve(cwd, envString(env, "HERD_DATA_DIR") ?? "./data"),
    simulate: envString(env, "HERD_SIMULATE") === "1" || envString(env, "HERD_SIMULATE") === "true",
    ...(envString(env, "VIRTAX_API") === undefined ? {} : { virtaxApi: envString(env, "VIRTAX_API")! }),
    ...(envString(env, "VIRTAX_API_KEY") === undefined ? {} : { virtaxApiKey: envString(env, "VIRTAX_API_KEY")! }),
    ...(envString(env, "HERD_ADMIN_KEY") === undefined ? {} : { adminKey: envString(env, "HERD_ADMIN_KEY")! }),
    ...(envString(env, "HERD_DEFAULT_API_KEY") === undefined ? {} : { defaultApiKey: envString(env, "HERD_DEFAULT_API_KEY")! }),
    defaultTenantName: envString(env, "HERD_TENANT_NAME") ?? "default",
    tickMs: positiveInt(env, "HERD_TICK_MS", 2000, 600_000),
    reconcileEveryMs: positiveInt(env, "HERD_RECONCILE_MS", 30_000, 86_400_000),
    warmRetryMs: positiveInt(env, "HERD_WARM_RETRY_MS", 10_000, 3_600_000),
    logLevel,
    logFormat,
    consoleDir: resolve(cwd, envString(env, "HERD_CONSOLE_DIR") ?? "./console"),
    requestTimeoutMs: positiveInt(env, "HERD_REQUEST_TIMEOUT_MS", 120_000, 3_600_000),
  };
}
