import { readFileSync } from "node:fs";

const BASE = (process.env.HERD_URL ?? "http://127.0.0.1:7777").replace(/\/+$/, "");
const API_KEY = process.env.HERD_API_KEY ?? process.env.HERD_DEFAULT_API_KEY ?? "";
const ADMIN_KEY = process.env.HERD_ADMIN_KEY ?? "";
const USE_COLOR = (process.stdout.isTTY === true || process.env.HERD_FORCE_COLOR === "1") && process.env.NO_COLOR === undefined;
const paint = (code: string) => (text: string) => (USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const blue = paint("34");
const cyan = paint("36");

class CliError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface Parsed {
  positional: string[];
  flags: Record<string, string[]>;
  bools: Set<string>;
  rest: string[];
}

const BOOL_FLAGS = new Set(["json", "pin", "no-pin", "all", "help", "follow", "admin"]);

function parse(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string[]> = {};
  const bools = new Set<string>();
  const rest: string[] = [];
  let afterDash = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDash) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const equals = body.indexOf("=");
      const name = equals >= 0 ? body.slice(0, equals) : body;
      if (BOOL_FLAGS.has(name) && equals < 0) {
        bools.add(name);
      } else if (equals >= 0) {
        (flags[name] ??= []).push(body.slice(equals + 1));
      } else {
        const value = argv[index + 1];
        if (value === undefined) throw new CliError(2, "usage", `flag --${name} needs a value`);
        (flags[name] ??= []).push(value);
        index += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, bools, rest };
}

function one(parsed: Parsed, name: string, fallback?: string): string | undefined {
  const values = parsed.flags[name];
  if (values === undefined || values.length === 0) return fallback;
  return values[values.length - 1];
}

function many(parsed: Parsed, name: string): string[] {
  return parsed.flags[name] ?? [];
}

async function api<T = any>(
  method: string,
  path: string,
  options: { body?: unknown; raw?: string | Uint8Array; admin?: boolean; headers?: Record<string, string>; expectBytes?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", ...(options.headers ?? {}) };
  const key = options.admin ? ADMIN_KEY : API_KEY;
  if (key !== "") headers.authorization = `Bearer ${key}`;
  let body: RequestInit["body"];
  if (options.raw !== undefined) {
    body = typeof options.raw === "string" ? options.raw : Buffer.from(options.raw);
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  } catch (error) {
    throw new CliError(0, "connection_failed", `cannot reach herd at ${BASE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (options.expectBytes === true) {
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as any;
      throw new CliError(response.status, payload?.error?.code ?? "http_error", payload?.error?.message ?? `${response.status} ${response.statusText}`, payload?.error?.details);
    }
    return new Uint8Array(await response.arrayBuffer()) as T;
  }
  const text = await response.text();
  let payload: any = {};
  try {
    payload = text === "" ? {} : JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    throw new CliError(response.status, payload?.error?.code ?? "http_error", payload?.error?.message ?? `${response.status} ${response.statusText}`, payload?.error?.details);
  }
  return payload as T;
}

function table(rows: Array<Record<string, unknown>>, columns: Array<{ key: string; label: string; color?: (text: string) => string }>): string {
  if (rows.length === 0) return dim("  (none)");
  const widths = columns.map((column) => Math.max(column.label.length, ...rows.map((row) => String(row[column.key] ?? "").length)));
  const header = columns.map((column, index) => dim(column.label.padEnd(widths[index]!))).join("  ");
  const lines = rows.map((row) =>
    columns
      .map((column, index) => {
        const raw = String(row[column.key] ?? "");
        const padded = raw.padEnd(widths[index]!);
        return column.color === undefined ? padded : column.color(padded);
      })
      .join("  "),
  );
  return [`  ${header}`, ...lines.map((line) => `  ${line}`)].join("\n");
}

function stateColor(state: string): (text: string) => string {
  if (state === "running" || state === "ready") return green;
  if (state === "hibernated" || state === "paused" || state === "warming" || state === "creating") return yellow;
  if (state === "failed") return red;
  if (state === "deleted" || state === "retired") return dim;
  return blue;
}

function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function age(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m`;
}

/** Split a shell-like command line into argv. Handles single and double quotes and backslash escapes. */
function splitCommand(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && index + 1 < text.length) {
        index += 1;
        current += text[index]!;
      } else current += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && index + 1 < text.length) {
      index += 1;
      current += text[index]!;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote !== null) throw new CliError(2, "usage", "unterminated quote in command");
  if (started) args.push(current);
  return args;
}

function parseJsonFlag(value: string, what: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CliError(2, "usage", `${what} must be valid JSON`);
  }
}

function commandFromOption(value: string): string[] {
  if (value.startsWith("[")) {
    const parsed = parseJsonFlag(value, "--command");
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) throw new CliError(2, "usage", "--command JSON must be an array of strings");
    return parsed as string[];
  }
  return [value];
}

function egressFromFlags(parsed: Parsed): unknown {
  const egressFlag = one(parsed, "egress");
  if (egressFlag !== undefined) {
    if (egressFlag === "deny-all") return false;
    if (egressFlag === "allow-all") return true;
    return parseJsonFlag(egressFlag, "--egress");
  }
  const allows = many(parsed, "allow");
  if (allows.length === 0) return undefined;
  const rules: Array<Record<string, unknown>> = [];
  for (const entry of allows) {
    const [to, port] = entry.split("@");
    if (to === undefined || to === "") throw new CliError(2, "usage", "--allow takes CIDR or CIDR@PORT, such as 203.0.113.0/24@443");
    if (port === undefined) rules.push({ action: "allow", to });
    else rules.push({ action: "allow", to, protocol: "tcp", ports: [Number(port)] });
  }
  rules.push({ action: "deny", to: "0.0.0.0/0" });
  return rules;
}

function printHelp(): void {
  process.stdout.write(`${bold("herd")} — warm, isolated sandboxes on Virtax

${bold("USAGE")}
  herd <command> [flags]          HERD_URL=${BASE}  HERD_API_KEY=${API_KEY ? `${API_KEY.slice(0, 8)}…` : "(unset)"}

${bold("COMMANDS")}
  health                              liveness and readiness
  whoami                              current tenant, quotas and usage
  metrics                             Prometheus metrics
  templates list
  templates create --name N --image REPO [--command sleep --arg infinity]
                   [--setup "shell command"]... [--vcpus 2] [--memory-mib 1024]
                   [--warm 2] [--no-pin] [--egress deny-all|allow-all|JSON] [--allow CIDR[@PORT]]
  templates get REF | rm REF
  sandboxes list [--all] [--state running]
  sandboxes create --template REF [--name N] [--ttl SEC] [--idle SEC]
                   [--egress ...] [--allow CIDR[@PORT]] [--meta key=value]
  sandboxes get ID | rm ID
  sandboxes exec ID [--cwd DIR] [--env K=V] [--timeout SEC] -- CMD [ARGS...]
  sandboxes cat ID PATH | write ID PATH [--mode 0644]
  sandboxes hibernate ID | wake ID | pause ID | resume ID
  sandboxes checkpoint ID [--name N] [--pin]
  sandboxes checkpoints ID
  sandboxes fork ID [--checkpoint ID] [--name N] [--ttl SEC] [--idle SEC]
  usage | activity [--limit N]
  reconcile                           ask the admin endpoint to reconcile now
  tenants create NAME [--max-sandboxes N] [--max-vcpus N] [--max-memory-mib N] [--max-ttl SEC]

Add --json to any command for machine-readable output.
`);
}

function requireKey(admin = false): void {
  if (admin && ADMIN_KEY === "") throw new CliError(2, "usage", "set HERD_ADMIN_KEY to use admin commands");
  if (!admin && API_KEY === "") throw new CliError(2, "usage", "set HERD_API_KEY (or HERD_DEFAULT_API_KEY)");
}

async function cmdHealth(parsed: Parsed): Promise<void> {
  const health = await api<any>("GET", "/healthz");
  let ready: any;
  try {
    ready = await fetch(`${BASE}/readyz`).then(async (response) => ({ status: response.status, body: await response.json() }));
  } catch (error) {
    ready = { status: 0, body: { ready: false, error: String(error) } };
  }
  if (parsed.bools.has("json")) return printJson({ health, ready: ready.body });
  const mark = ready.body.ready ? green("●") : red("○");
  process.stdout.write(`${mark} ${bold("herd")} v${health.version} at ${BASE}\n`);
  process.stdout.write(`  liveness:  ${green("ok")} (uptime ${health.uptime_s}s)\n`);
  process.stdout.write(`  readiness: ${ready.body.ready ? green("ready") : red("not ready")} — Virtax build ${ready.body.build ?? "unknown"}, reconciled=${String(ready.body.reconciled)}\n`);
}

async function cmdWhoami(parsed: Parsed): Promise<void> {
  requireKey();
  const me = await api<any>("GET", "/v1/me");
  if (parsed.bools.has("json")) return printJson(me);
  process.stdout.write(`${bold(me.name)} ${dim(`(${me.id})`)}  key ${me.key_prefix}…\n`);
  process.stdout.write(`  sandboxes ${me.usage.sandboxes}/${me.quotas.max_sandboxes}   vCPUs ${me.usage.vcpus}/${me.quotas.max_vcpus}   memory ${me.usage.memory_mib}/${me.quotas.max_memory_mib} MiB   max TTL ${me.quotas.max_ttl_seconds}s\n`);
}

async function cmdTemplates(parsed: Parsed): Promise<void> {
  requireKey();
  const [sub, ref] = parsed.positional;
  if (sub === "list" || sub === undefined) {
    const { templates } = await api<any>("GET", "/v1/templates");
    if (parsed.bools.has("json")) return printJson({ templates });
    process.stdout.write(table(templates.map((template: any) => ({
      name: template.name,
      id: template.id,
      state: template.state,
      warm: `${template.warm.ready + template.warm.warming}/${template.warm_pool}`,
      shape: `${template.vcpus} vCPU · ${template.memory_mib} MiB`,
      pinned: template.pin ? "yes" : "no",
      image: template.image,
    })), [
      { key: "name", label: "NAME", color: bold },
      { key: "id", label: "ID", color: dim },
      { key: "state", label: "STATE", color: (text) => stateColor(text.trim())(text) },
      { key: "warm", label: "WARM", color: cyan },
      { key: "shape", label: "SHAPE" },
      { key: "pinned", label: "PINNED" },
      { key: "image", label: "IMAGE", color: dim },
    ]) + "\n");
    return;
  }
  if (sub === "get") {
    const { template } = await api<any>("GET", `/v1/templates/${encodeURIComponent(requireArg(ref, "template ref"))}`);
    if (parsed.bools.has("json")) return printJson(template);
    printTemplate(template);
    return;
  }
  if (sub === "rm") {
    const result = await api<any>("DELETE", `/v1/templates/${encodeURIComponent(requireArg(ref, "template ref"))}`);
    if (parsed.bools.has("json")) return printJson(result);
    process.stdout.write(`${green("deleted")} template ${result.deleted}\n`);
    return;
  }
  if (sub === "create") {
    const name = requireArg(one(parsed, "name"), "--name");
    const image = requireArg(one(parsed, "image"), "--image");
    const body: Record<string, unknown> = {
      name,
      image,
      warm_pool: one(parsed, "warm") === undefined ? 2 : Number(one(parsed, "warm")),
      vcpus: one(parsed, "vcpus") === undefined ? 2 : Number(one(parsed, "vcpus")),
      memory_mib: one(parsed, "memory-mib") === undefined ? 1024 : Number(one(parsed, "memory-mib")),
      pin: !parsed.bools.has("no-pin"),
    };
    const command = one(parsed, "command");
    if (command !== undefined) body.command = commandFromOption(command);
    const args = many(parsed, "arg");
    if (args.length > 0) body.args = args;
    const setup = many(parsed, "setup").map((entry) => (entry.trim().startsWith("[") ? parseJsonFlag(entry, "--setup") : splitCommand(entry)));
    if (setup.length > 0) body.setup = setup;
    const egress = egressFromFlags(parsed);
    if (egress !== undefined) body.egress = egress;
    const started = Date.now();
    const { template } = await api<any>("POST", "/v1/templates", { body, headers: idemHeaders(parsed) });
    if (parsed.bools.has("json")) return printJson(template);
    process.stdout.write(`${green("✓")} built template ${bold(template.name)} in ${duration(Date.now() - started)}\n`);
    printTemplate(template);
    return;
  }
  throw new CliError(2, "usage", `unknown templates command: ${sub}`);
}

function printTemplate(template: any): void {
  process.stdout.write(`  ${bold(template.name)} ${dim(template.id)}  ${stateColor(template.state)(template.state)}\n`);
  process.stdout.write(`  image ${template.image}   ${template.vcpus} vCPU · ${template.memory_mib} MiB · ${template.disk_gib} GiB disk   pin=${template.pin}\n`);
  if (template.point_id) process.stdout.write(`  point ${template.point_id}\n`);
  process.stdout.write(`  warm pool ${template.warm.ready} ready, ${template.warm.warming} warming, ${template.warm.claimed} claimed (target ${template.warm_pool})\n`);
  if (template.error) process.stdout.write(`  ${red("error")} ${template.error}\n`);
}

function idemHeaders(parsed: Parsed): Record<string, string> {
  const key = one(parsed, "idempotency-key");
  return key === undefined ? {} : { "Idempotency-Key": key };
}

function requireArg<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === "") throw new CliError(2, "usage", `missing ${what}`);
  return value;
}

function printSandbox(sandbox: any): void {
  process.stdout.write(`  ${bold(sandbox.name ?? sandbox.id)}  ${dim(sandbox.id)}  ${stateColor(sandbox.state)(sandbox.state)}\n`);
  process.stdout.write(`  machine ${sandbox.machine_id ?? "—"}   network ${sandbox.network_id ?? "—"}   worker ${sandbox.worker ?? "—"}\n`);
  const via = sandbox.warm_claimed ? "claimed from warm pool" : sandbox.forked_from_checkpoint_id ? `forked from checkpoint ${sandbox.forked_from_checkpoint_id}` : "cloned from pinned point";
  process.stdout.write(`  ${sandbox.cpus} vCPU · ${sandbox.memory_mib} MiB · ${sandbox.disk_gib} GiB   ${via}   TTL ${sandbox.ttl_seconds}s · idle ${sandbox.idle_timeout_seconds}s\n`);
  if (sandbox.error) process.stdout.write(`  ${red("error")} ${sandbox.error}\n`);
}

async function cmdSandboxes(parsed: Parsed): Promise<void> {
  requireKey();
  const [sub, id, ...tail] = parsed.positional;
  if (sub === "list" || sub === undefined) {
    const query = new URLSearchParams();
    if (parsed.bools.has("all")) query.set("include_deleted", "true");
    const state = one(parsed, "state");
    if (state !== undefined) query.set("state", state);
    const template = one(parsed, "template");
    if (template !== undefined) query.set("template", template);
    const { sandboxes } = await api<any>("GET", `/v1/sandboxes${query.size > 0 ? `?${query}` : ""}`);
    if (parsed.bools.has("json")) return printJson({ sandboxes });
    const now = Date.now();
    process.stdout.write(table(sandboxes.map((sandbox: any) => ({
      name: sandbox.name ?? "—",
      state: sandbox.state,
      worker: sandbox.worker ?? "—",
      id: sandbox.id,
      path: sandbox.warm_claimed ? "warm" : sandbox.forked_from_checkpoint_id ? "fork" : "cold",
      ttl: sandbox.expires_at ? age(Math.max(0, sandbox.expires_at - now)) : "—",
      cpus: `${sandbox.cpus}c/${sandbox.memory_mib}M`,
      machine: sandbox.machine_id ?? "—",
    })), [
      { key: "name", label: "NAME", color: bold },
      { key: "id", label: "ID", color: dim },
      { key: "state", label: "STATE", color: (text) => stateColor(text.trim())(text) },
      { key: "worker", label: "WORKER" },
      { key: "path", label: "PATH", color: cyan },
      { key: "ttl", label: "TTL" },
      { key: "cpus", label: "SIZE" },
    ]) + "\n");
    return;
  }
  if (sub === "create") {
    const template = requireArg(one(parsed, "template"), "--template");
    const body: Record<string, unknown> = { template };
    const name = one(parsed, "name");
    if (name !== undefined) body.name = name;
    const ttl = one(parsed, "ttl");
    if (ttl !== undefined) body.ttl_seconds = Number(ttl);
    const idle = one(parsed, "idle");
    if (idle !== undefined) body.idle_timeout_seconds = Number(idle);
    const egress = egressFromFlags(parsed);
    if (egress !== undefined) body.egress = egress;
    const meta = many(parsed, "meta");
    if (meta.length > 0) {
      const metadata: Record<string, string> = {};
      for (const entry of meta) {
        const at = entry.indexOf("=");
        if (at <= 0) throw new CliError(2, "usage", "--meta takes key=value");
        metadata[entry.slice(0, at)] = entry.slice(at + 1);
      }
      body.metadata = metadata;
    }
    const started = Date.now();
    const { sandbox } = await api<any>("POST", "/v1/sandboxes", { body, headers: idemHeaders(parsed) });
    if (parsed.bools.has("json")) return printJson(sandbox);
    process.stdout.write(`${green("✓")} sandbox ready in ${duration(Date.now() - started)} (${sandbox.warm_claimed ? "warm claim" : "cold clone"})\n`);
    printSandbox(sandbox);
    return;
  }
  if (sub === "get") {
    const { sandbox } = await api<any>("GET", `/v1/sandboxes/${encodeURIComponent(requireArg(id, "sandbox id"))}`);
    if (parsed.bools.has("json")) return printJson(sandbox);
    printSandbox(sandbox);
    return;
  }
  if (sub === "rm") {
    const { sandbox } = await api<any>("DELETE", `/v1/sandboxes/${encodeURIComponent(requireArg(id, "sandbox id"))}`);
    if (parsed.bools.has("json")) return printJson(sandbox);
    process.stdout.write(`${green("deleted")} sandbox ${sandbox.id} (machine and network removed, checkpoint points kept)\n`);
    return;
  }
  const sandboxId = encodeURIComponent(requireArg(id, "sandbox id"));
  if (sub === "exec") {
    const command = [...tail, ...parsed.rest];
    if (command.length === 0) throw new CliError(2, "usage", "usage: herd sandboxes exec ID [flags] -- COMMAND [ARGS...]");
    const env: Record<string, string> = {};
    for (const entry of many(parsed, "env")) {
      const at = entry.indexOf("=");
      if (at <= 0) throw new CliError(2, "usage", "--env takes KEY=VALUE");
      env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    const body: Record<string, unknown> = { command };
    const cwd = one(parsed, "cwd");
    if (cwd !== undefined) body.cwd = cwd;
    if (Object.keys(env).length > 0) body.env = env;
    const timeout = one(parsed, "timeout");
    if (timeout !== undefined) body.timeout_seconds = Number(timeout);
    const result = await api<any>("POST", `/v1/sandboxes/${sandboxId}/exec`, { body });
    if (parsed.bools.has("json")) {
      printJson(result);
    } else {
      if (result.woke) process.stdout.write(dim("↻ sandbox woke from hibernation\n"));
      if (result.stdout !== "") process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
      if (result.stderr !== "") process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
      process.stdout.write(dim(`  exit ${result.exit_code} · ${result.duration_ms}ms\n`));
    }
    if (result.exit_code !== 0) process.exitCode = result.exit_code;
    return;
  }
  if (sub === "cat") {
    const path = requireArg(tail[0], "path");
    const bytes = await api<Uint8Array>("GET", `/v1/sandboxes/${sandboxId}/files?path=${encodeURIComponent(path)}`, { expectBytes: true });
    process.stdout.write(Buffer.from(bytes));
    return;
  }
  if (sub === "write") {
    const path = requireArg(tail[0], "path");
    const data = readFileSync(0);
    const mode = one(parsed, "mode");
    const query = new URLSearchParams({ path, ...(mode === undefined ? {} : { mode }) });
    const result = await api<any>("PUT", `/v1/sandboxes/${sandboxId}/files?${query}`, { raw: data });
    if (parsed.bools.has("json")) return printJson(result);
    process.stdout.write(`${green("wrote")} ${result.path} (${result.bytes} bytes, mode ${result.mode.toString(8)})\n`);
    return;
  }
  if (sub === "hibernate" || sub === "wake" || sub === "pause" || sub === "resume") {
    const { sandbox } = await api<any>("POST", `/v1/sandboxes/${sandboxId}/${sub}`, {});
    if (parsed.bools.has("json")) return printJson(sandbox);
    process.stdout.write(`${stateColor(sandbox.state)(sandbox.state)} ${sandbox.id}${sandbox.worker ? dim(` on ${sandbox.worker}`) : ""}\n`);
    return;
  }
  if (sub === "checkpoint") {
    const body: Record<string, unknown> = {};
    const name = one(parsed, "name");
    if (name !== undefined) body.name = name;
    if (parsed.bools.has("pin")) body.pin = true;
    const { checkpoint } = await api<any>("POST", `/v1/sandboxes/${sandboxId}/checkpoints`, { body });
    if (parsed.bools.has("json")) return printJson(checkpoint);
    process.stdout.write(`${green("✓")} checkpoint ${bold(checkpoint.name ?? checkpoint.id)} ${dim(`point ${checkpoint.point_id}`)}${checkpoint.pinned ? " · pinned" : ""}\n`);
    return;
  }
  if (sub === "checkpoints") {
    const { checkpoints } = await api<any>("GET", `/v1/sandboxes/${sandboxId}/checkpoints`);
    if (parsed.bools.has("json")) return printJson({ checkpoints });
    process.stdout.write(table(checkpoints.map((checkpoint: any) => ({
      name: checkpoint.name ?? "—",
      id: checkpoint.id,
      point: checkpoint.point_id,
      pinned: checkpoint.pinned ? "yes" : "no",
      created: new Date(checkpoint.created_at).toISOString().slice(11, 19),
    })), [
      { key: "name", label: "NAME", color: bold },
      { key: "id", label: "ID", color: dim },
      { key: "point", label: "POINT" },
      { key: "pinned", label: "PINNED" },
      { key: "created", label: "CREATED" },
    ]) + "\n");
    return;
  }
  if (sub === "fork") {
    const body: Record<string, unknown> = {};
    const checkpoint = one(parsed, "checkpoint");
    if (checkpoint !== undefined) body.checkpoint_id = checkpoint;
    const name = one(parsed, "name");
    if (name !== undefined) body.name = name;
    const ttl = one(parsed, "ttl");
    if (ttl !== undefined) body.ttl_seconds = Number(ttl);
    const idle = one(parsed, "idle");
    if (idle !== undefined) body.idle_timeout_seconds = Number(idle);
    const started = Date.now();
    const { sandbox } = await api<any>("POST", `/v1/sandboxes/${sandboxId}/fork`, { body, headers: idemHeaders(parsed) });
    if (parsed.bools.has("json")) return printJson(sandbox);
    process.stdout.write(`${green("✓")} forked sandbox in ${duration(Date.now() - started)}\n`);
    printSandbox(sandbox);
    return;
  }
  throw new CliError(2, "usage", `unknown sandboxes command: ${sub}`);
}

async function cmdUsage(parsed: Parsed): Promise<void> {
  requireKey();
  const usage = await api<any>("GET", "/v1/usage");
  if (parsed.bools.has("json")) return printJson(usage);
  process.stdout.write(`${bold("usage")} for tenant ${usage.tenant_id}\n`);
  process.stdout.write(`  sandboxes ${usage.sandboxes} (${usage.active_sandboxes} active)\n`);
  process.stdout.write(`  vCPU        ${usage.vcpu_seconds.toFixed(2)} vCPU·s   (${(usage.vcpu_seconds / 3600).toFixed(4)} vCPU·h)\n`);
  process.stdout.write(`  memory      ${usage.memory_gib_seconds.toFixed(2)} GiB·s   (${(usage.memory_gib_seconds / 3600).toFixed(4)} GiB·h)\n`);
  process.stdout.write(`  disk        ${usage.disk_gib_seconds.toFixed(2)} GiB·s\n`);
  const rows = usage.by_sandbox.filter((row: any) => row.vcpu_seconds + row.memory_gib_seconds + row.disk_gib_seconds > 0).slice(0, 12);
  if (rows.length > 0) {
    process.stdout.write("\n" + table(rows.map((row: any) => ({
      sandbox: row.sandbox_id,
      state: row.state,
      vcpu: `${row.vcpu_seconds.toFixed(1)}s`,
      mem: `${row.memory_gib_seconds.toFixed(1)} GiB·s`,
      disk: `${row.disk_gib_seconds.toFixed(1)} GiB·s`,
    })), [
      { key: "sandbox", label: "SANDBOX", color: bold },
      { key: "state", label: "STATE", color: (text) => stateColor(text.trim())(text) },
      { key: "vcpu", label: "vCPU" },
      { key: "mem", label: "MEMORY" },
      { key: "disk", label: "DISK" },
    ]) + "\n");
  }
}

async function cmdActivity(parsed: Parsed): Promise<void> {
  requireKey();
  const limit = one(parsed, "limit");
  const { activity } = await api<any>("GET", `/v1/activity${limit === undefined ? "" : `?limit=${Number(limit)}`}`);
  if (parsed.bools.has("json")) return printJson({ activity });
  for (const event of activity.slice().reverse()) {
    const time = new Date(event.created_at).toISOString().slice(11, 19);
    process.stdout.write(`${dim(time)} ${cyan(event.action.padEnd(24))} ${bold(event.subject ?? "")} ${dim(JSON.stringify(event.detail))}\n`);
  }
}

async function cmdTenants(parsed: Parsed): Promise<void> {
  requireKey(true);
  const [sub, name] = parsed.positional;
  if (sub !== "create") throw new CliError(2, "usage", "usage: herd tenants create NAME [--max-sandboxes N ...]");
  const body: Record<string, unknown> = { name: requireArg(name, "tenant name") };
  for (const [flag, field] of [["max-sandboxes", "max_sandboxes"], ["max-vcpus", "max_vcpus"], ["max-memory-mib", "max_memory_mib"], ["max-ttl", "max_ttl_seconds"]] as const) {
    const value = one(parsed, flag);
    if (value !== undefined) body[field] = Number(value);
  }
  const created = await api<any>("POST", "/v1/admin/tenants", { body, admin: true });
  if (parsed.bools.has("json")) return printJson(created);
  process.stdout.write(`${green("✓")} created tenant ${bold(created.tenant.name)} ${dim(created.tenant.id)}\n`);
  process.stdout.write(`  API key (shown once): ${bold(created.api_key)}\n`);
  process.stdout.write(`  quotas: ${Object.entries(created.tenant.quotas).map(([key, value]) => `${key}=${value}`).join("  ")}\n`);
}

async function cmdReconcile(parsed: Parsed): Promise<void> {
  requireKey(true);
  const report = await api<any>("POST", "/v1/admin/reconcile", { admin: true, body: {} });
  if (parsed.bools.has("json")) return printJson(report);
  process.stdout.write(`${green("✓")} reconciled in ${report.duration_ms}ms\n`);
  process.stdout.write(`  orphan machines removed: ${report.orphan_machines}\n`);
  process.stdout.write(`  orphan networks removed: ${report.orphan_networks}\n`);
  process.stdout.write(`  failed sandboxes marked: ${report.failed_sandboxes}\n`);
  process.stdout.write(`  stale warm machines retired: ${report.retired_warm}\n`);
  process.stdout.write(`  interrupted warm machines promoted: ${report.promoted_warm ?? 0}\n`);
  process.stdout.write(`  warm machines created: ${report.warm_created}\n`);
  if (report.errors.length > 0) process.stdout.write(`  ${yellow("errors")} ${report.errors.join("; ")}\n`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<void> {
  const parsed = parse(process.argv.slice(2));
  const [command, ...rest] = parsed.positional;
  if (command === undefined || command === "help" || parsed.bools.has("help") || command === "--help") {
    printHelp();
    return;
  }
  parsed.positional = rest;
  switch (command) {
    case "health":
      return cmdHealth(parsed);
    case "whoami":
      return cmdWhoami(parsed);
    case "templates":
      return cmdTemplates(parsed);
    case "sandboxes":
      return cmdSandboxes(parsed);
    case "usage":
      return cmdUsage(parsed);
    case "activity":
      return cmdActivity(parsed);
    case "tenants":
      return cmdTenants(parsed);
    case "reconcile":
      return cmdReconcile(parsed);
    case "metrics": {
      const response = await fetch(`${BASE}/metrics`);
      if (!response.ok) throw new CliError(response.status, "http_error", `${response.status} ${response.statusText}`);
      process.stdout.write(await response.text());
      return;
    }
    default:
      throw new CliError(2, "usage", `unknown command: ${command}. Run "herd help".`);
  }
}

main().catch((error) => {
  if (error instanceof CliError) {
    process.stderr.write(`${red("error")}: ${error.message}${error.code !== "usage" ? dim(` [${error.status} ${error.code}]`) : ""}\n`);
    if (process.env.HERD_DEBUG === "1" && error.details !== undefined) process.stderr.write(`${JSON.stringify(error.details, null, 2)}\n`);
    process.exitCode = error.status === 2 ? 2 : 1;
  } else {
    process.stderr.write(`${red("error")}: ${error instanceof Error ? (process.env.HERD_DEBUG === "1" ? error.stack : error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
});
