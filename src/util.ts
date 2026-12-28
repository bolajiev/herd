import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { HerdError } from "./errors.ts";

export function nowMs(): number {
  return Date.now();
}

export function newId(prefix: string, bytes = 9): string {
  return `${prefix}_${randomBytes(bytes).toString("hex")}`;
}

export function newApiKey(): string {
  return `hrd_${randomBytes(24).toString("base64url")}`;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === "") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Round away floating point noise for usage counters. */
export function round(value: number, places = 6): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

export function assertString(value: unknown, field: string, opts: { min?: number; max?: number; pattern?: RegExp } = {}): string {
  if (typeof value !== "string") throw new HerdError(400, "validation_error", `${field} must be a string`, { field });
  const min = opts.min ?? 0;
  const max = opts.max ?? 1024;
  if (value.length < min || value.length > max) {
    throw new HerdError(400, "validation_error", `${field} must be ${min}-${max} characters`, { field, min, max });
  }
  if (opts.pattern !== undefined && !opts.pattern.test(value)) {
    throw new HerdError(400, "validation_error", `${field} has an invalid format`, { field });
  }
  return value;
}

export function assertInt(value: unknown, field: string, opts: { min?: number; max?: number; fallback?: number } = {}): number {
  if ((value === undefined || value === null) && opts.fallback !== undefined) return opts.fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new HerdError(400, "validation_error", `${field} must be an integer`, { field });
  }
  if (opts.min !== undefined && value < opts.min) {
    throw new HerdError(400, "validation_error", `${field} must be at least ${opts.min}`, { field, min: opts.min });
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new HerdError(400, "validation_error", `${field} must be at most ${opts.max}`, { field, max: opts.max });
  }
  return value;
}

export function assertEnum<T extends string>(value: unknown, field: string, allowed: readonly T[], fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new HerdError(400, "validation_error", `${field} must be one of ${allowed.join(", ")}`, { field, allowed });
  }
  return value as T;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function uniqueId(): string {
  return randomUUID();
}
