import { isIP } from "node:net";
import type { Egress, Rule } from "virtax";
import { HerdError } from "./errors.ts";
import { assertEnum, assertInt, assertString, isRecord } from "./util.ts";
import type { SandboxCreateInput, SandboxForkInput, SetupCommand, TemplateCreateInput } from "./types.ts";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const METADATA_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new HerdError(400, "validation_error", `${what} must be a JSON object`);
  return value;
}

function stringList(value: unknown, field: string, opts: { minItems?: number; maxItems?: number; itemMax?: number; allowEmptyStrings?: boolean } = {}): string[] {
  if (!Array.isArray(value)) throw new HerdError(400, "validation_error", `${field} must be an array of strings`, { field });
  const minItems = opts.minItems ?? 0;
  const maxItems = opts.maxItems ?? 64;
  if (value.length < minItems || value.length > maxItems) {
    throw new HerdError(400, "validation_error", `${field} must have ${minItems}-${maxItems} entries`, { field });
  }
  return value.map((item, index) => {
    if (typeof item !== "string") throw new HerdError(400, "validation_error", `${field}[${index}] must be a string`, { field: `${field}[${index}]` });
    const max = opts.itemMax ?? 1024;
    if (item.length > max) throw new HerdError(400, "validation_error", `${field}[${index}] must be at most ${max} characters`, { field: `${field}[${index}]` });
    if (opts.allowEmptyStrings !== true && item.length === 0) {
      throw new HerdError(400, "validation_error", `${field}[${index}] must not be empty`, { field: `${field}[${index}]` });
    }
    if (item.includes("\0")) throw new HerdError(400, "validation_error", `${field}[${index}] must not contain NUL`, { field: `${field}[${index}]` });
    return item;
  });
}

function cidrValid(to: string): boolean {
  const slash = to.indexOf("/");
  const address = slash < 0 ? to : to.slice(0, slash);
  const prefix = slash < 0 ? undefined : to.slice(slash + 1);
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  const n = Number(prefix);
  return n >= 0 && n <= (family === 4 ? 32 : 128);
}

/** Validate and normalize egress: a boolean, or up to 32 ordered allow/deny rules. An empty array means deny everything. */
export function parseEgress(value: unknown, field = "egress"): Egress {
  if (typeof value === "boolean") return value;
  if (!Array.isArray(value)) {
    throw new HerdError(400, "validation_error", `${field} must be true, false, or a list of rules`, { field });
  }
  if (value.length > 32) throw new HerdError(400, "validation_error", `${field} may hold at most 32 rules`, { field });
  return value.map((raw, index): Rule => {
    const at = `${field}[${index}]`;
    const rule = asObject(raw, at);
    const action = assertEnum(rule.action, `${at}.action`, ["allow", "deny"] as const);
    const to = assertString(rule.to, `${at}.to`, { min: 1, max: 64 });
    if (!cidrValid(to)) throw new HerdError(400, "validation_error", `${at}.to must be an IP address or CIDR block`, { field: `${at}.to` });
    const out: { action: "allow" | "deny"; to: string; protocol?: "tcp" | "udp" | "icmp"; ports?: Array<number | { from: number; to: number }> } = { action, to };
    if (rule.protocol !== undefined && rule.protocol !== null) {
      out.protocol = assertEnum(rule.protocol, `${at}.protocol`, ["tcp", "udp", "icmp"] as const);
    }
    if (rule.ports !== undefined && rule.ports !== null) {
      if (!Array.isArray(rule.ports)) throw new HerdError(400, "validation_error", `${at}.ports must be an array`, { field: `${at}.ports` });
      if (rule.ports.length > 32) throw new HerdError(400, "validation_error", `${at}.ports may hold at most 32 entries`, { field: `${at}.ports` });
      out.ports = rule.ports.map((port, portIndex) => {
        if (typeof port === "number") {
          return assertInt(port, `${at}.ports[${portIndex}]`, { min: 1, max: 65535 });
        }
        const span = asObject(port, `${at}.ports[${portIndex}]`);
        const from = assertInt(span.from, `${at}.ports[${portIndex}].from`, { min: 1, max: 65535 });
        const to = assertInt(span.to, `${at}.ports[${portIndex}].to`, { min: 1, max: 65535 });
        if (from > to) throw new HerdError(400, "validation_error", `${at}.ports[${portIndex}] has from after to`, { field: `${at}.ports[${portIndex}]` });
        return { from, to };
      });
    }
    return out;
  });
}

function parseSetup(value: unknown): string[][] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HerdError(400, "validation_error", "setup must be an array of commands", { field: "setup" });
  if (value.length > 16) throw new HerdError(400, "validation_error", "setup may hold at most 16 commands", { field: "setup" });
  return value.map((entry, index) => {
    if (typeof entry === "string") {
      throw new HerdError(400, "validation_error", `setup[${index}] must be an array of arguments, such as ["sh", "-c", "pip install ..."]`, { field: `setup[${index}]` });
    }
    return stringList(entry, `setup[${index}]`, { minItems: 1, maxItems: 64, itemMax: 2048 });
  });
}

function parseMetadata(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const object = asObject(value, "metadata");
  const entries = Object.entries(object);
  if (entries.length > 32) throw new HerdError(400, "validation_error", "metadata may hold at most 32 keys", { field: "metadata" });
  const out: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (key.length === 0 || key.length > 64 || !METADATA_KEY.test(key)) {
      throw new HerdError(400, "validation_error", `metadata key ${JSON.stringify(key)} is invalid`, { field: "metadata" });
    }
    if (typeof raw !== "string" || raw.length > 512) {
      throw new HerdError(400, "validation_error", `metadata.${key} must be a string of at most 512 characters`, { field: `metadata.${key}` });
    }
    out[key] = raw;
  }
  return out;
}

function parseOptionalName(value: unknown, field: string, max = 128): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return assertString(value, field, { min: 1, max, pattern: NAME_PATTERN });
}

export function parseTemplateCreate(body: unknown): TemplateCreateInput {
  const raw = asObject(body, "request body");
  const name = assertString(raw.name, "name", { min: 1, max: 64, pattern: NAME_PATTERN });
  const image = assertString(raw.image, "image", { min: 1, max: 512 });
  if (!/^[^\s]+$/.test(image)) throw new HerdError(400, "validation_error", "image must be a container image reference without spaces", { field: "image" });
  const input: TemplateCreateInput = {
    name,
    image,
    vcpus: assertInt(raw.vcpus, "vcpus", { min: 1, max: 64, fallback: 2 }),
    memory_mib: assertInt(raw.memory_mib, "memory_mib", { min: 128, max: 262_144, fallback: 1024 }),
    warm_pool: assertInt(raw.warm_pool, "warm_pool", { min: 0, max: 64, fallback: 2 }),
    pin: typeof raw.pin === "boolean" ? raw.pin : true,
    setup: parseSetup(raw.setup),
    args: raw.args === undefined || raw.args === null ? [] : stringList(raw.args, "args", { maxItems: 64, itemMax: 2048 }),
    egress: raw.egress === undefined ? false : parseEgress(raw.egress, "egress"),
  };
  if (raw.command !== undefined && raw.command !== null) {
    input.command = stringList(raw.command, "command", { minItems: 1, maxItems: 64, itemMax: 2048 });
  }
  return input;
}

export function parseSandboxCreate(body: unknown): SandboxCreateInput {
  const raw = asObject(body, "request body");
  const template = assertString(raw.template, "template", { min: 1, max: 128 });
  const input: SandboxCreateInput = {
    template,
    ttl_seconds: raw.ttl_seconds === undefined || raw.ttl_seconds === null ? undefined : assertInt(raw.ttl_seconds, "ttl_seconds", { min: 1, max: 31_536_000 }),
    idle_timeout_seconds:
      raw.idle_timeout_seconds === undefined || raw.idle_timeout_seconds === null
        ? undefined
        : assertInt(raw.idle_timeout_seconds, "idle_timeout_seconds", { min: 0, max: 31_536_000 }),
    metadata: parseMetadata(raw.metadata),
    egress: raw.egress === undefined ? undefined : parseEgress(raw.egress, "egress"),
  };
  const name = parseOptionalName(raw.name, "name");
  if (name !== undefined) input.name = name;
  return input;
}

export function parseSandboxFork(body: unknown): SandboxForkInput {
  const raw = asObject(body, "request body");
  const input: SandboxForkInput = {
    metadata: parseMetadata(raw.metadata),
    ...(raw.ttl_seconds === undefined || raw.ttl_seconds === null ? {} : { ttl_seconds: assertInt(raw.ttl_seconds, "ttl_seconds", { min: 1, max: 31_536_000 }) }),
    ...(raw.idle_timeout_seconds === undefined || raw.idle_timeout_seconds === null
      ? {}
      : { idle_timeout_seconds: assertInt(raw.idle_timeout_seconds, "idle_timeout_seconds", { min: 0, max: 31_536_000 }) }),
  };
  if (raw.checkpoint_id !== undefined && raw.checkpoint_id !== null) {
    input.checkpoint_id = assertString(raw.checkpoint_id, "checkpoint_id", { min: 1, max: 128 });
  }
  const name = parseOptionalName(raw.name, "name");
  if (name !== undefined) input.name = name;
  return input;
}

export function parseCheckpointCreate(body: unknown): { name?: string; pin: boolean } {
  const raw = body === undefined || body === null ? {} : asObject(body, "request body");
  const out: { name?: string; pin: boolean } = { pin: raw.pin === true };
  if (raw.name !== undefined && raw.name !== null && raw.name !== "") {
    out.name = assertString(raw.name, "name", { min: 1, max: 128 });
  }
  return out;
}

export function parseExecInput(body: unknown): { command: string[]; cwd?: string; env?: Record<string, string>; timeout_seconds: number } {
  const raw = asObject(body, "request body");
  const command = stringList(raw.command, "command", { minItems: 1, maxItems: 64, itemMax: 4096 });
  if (command[0]!.length === 0) throw new HerdError(400, "validation_error", "command[0] must not be empty", { field: "command[0]" });
  const timeout_seconds = assertInt(raw.timeout_seconds, "timeout_seconds", { min: 1, max: 600, fallback: 30 });
  const out: { command: string[]; cwd?: string; env?: Record<string, string>; timeout_seconds: number } = { command, timeout_seconds };
  if (raw.cwd !== undefined && raw.cwd !== null) {
    const cwd = assertString(raw.cwd, "cwd", { min: 1, max: 512 });
    if (!cwd.startsWith("/") || cwd.includes("\0")) throw new HerdError(400, "validation_error", "cwd must be an absolute path", { field: "cwd" });
    out.cwd = cwd;
  }
  if (raw.env !== undefined && raw.env !== null) {
    const env = asObject(raw.env, "env");
    const entries = Object.entries(env);
    if (entries.length > 64) throw new HerdError(400, "validation_error", "env may hold at most 64 variables", { field: "env" });
    const clean: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new HerdError(400, "validation_error", `env.${key} is not a valid variable name`, { field: "env" });
      if (typeof value !== "string" || value.length > 8192) throw new HerdError(400, "validation_error", `env.${key} must be a string of at most 8192 characters`, { field: `env.${key}` });
      clean[key] = value;
    }
    out.env = clean;
  }
  return out;
}

export function parseTenantCreate(body: unknown): { name: string; quotas: { max_sandboxes: number; max_vcpus: number; max_memory_mib: number; max_ttl_seconds: number } } {
  const raw = asObject(body, "request body");
  const name = assertString(raw.name, "name", { min: 1, max: 64, pattern: NAME_PATTERN });
  return {
    name,
    quotas: {
      max_sandboxes: assertInt(raw.max_sandboxes, "max_sandboxes", { min: 1, max: 10_000, fallback: 20 }),
      max_vcpus: assertInt(raw.max_vcpus, "max_vcpus", { min: 1, max: 100_000, fallback: 32 }),
      max_memory_mib: assertInt(raw.max_memory_mib, "max_memory_mib", { min: 128, max: 100_000_000, fallback: 32_768 }),
      max_ttl_seconds: assertInt(raw.max_ttl_seconds, "max_ttl_seconds", { min: 1, max: 31_536_000, fallback: 86_400 }),
    },
  };
}

export type { SetupCommand };
