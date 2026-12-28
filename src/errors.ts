import { VirtaxError } from "virtax";
/** An error with an HTTP status and a stable machine-readable code. */
export class HerdError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "HerdError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toJSON(): { error: { code: string; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export function badRequest(code: string, message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(400, code, message, details);
}

export function notFound(code: string, message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(404, code, message, details);
}

export function conflict(code: string, message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(409, code, message, details);
}

export function unauthorized(message = "missing or invalid API key"): HerdError {
  return new HerdError(401, "unauthorized", message);
}

export function forbidden(code: string, message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(403, code, message, details);
}

export function tooManyRequests(code: string, message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(429, code, message, details);
}

export function upstreamError(message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(502, "virtax_error", message, details);
}

export function unavailable(message: string, details?: Record<string, unknown>): HerdError {
  return new HerdError(503, "unavailable", message, details);
}

/** A short, safe message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Pull what the Virtax SDK knows about a failure, for logs and API details. */
export function virtaxFailureDetails(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { failure?: { class?: unknown; code?: unknown }; message?: unknown };
  if (candidate.failure === undefined) return undefined;
  const failure = candidate.failure;
  const rest: Record<string, unknown> = {};
  if (typeof failure === "object" && failure !== null) {
    for (const [key, value] of Object.entries(failure)) {
      if (key === "message") continue;
      rest[key] = value;
    }
  }
  return rest;
}

/** Translate a Virtax SDK failure into the HTTP error shape Herd returns. */
export function mapVirtaxError(error: unknown): HerdError {
  if (error instanceof HerdError) return error;
  if (error instanceof VirtaxError) {
    const failure = error.failure as { class?: string; code?: string; message?: string } | undefined;
    const cls = failure?.class ?? "unavailable";
    const status =
      cls === "invalid" ? 400 :
      cls === "missing" ? 404 :
      cls === "conflict" ? 409 :
      cls === "exhausted" ? 503 :
      cls === "forbidden" ? 403 :
      503;
    const details: Record<string, unknown> = { virtax_class: cls };
    if (failure?.code !== undefined) details.virtax_code = failure.code;
    if (typeof failure === "object" && failure !== null) {
      for (const [key, value] of Object.entries(failure)) {
        if (key !== "message" && key !== "class" && key !== "code") details[key] = value;
      }
    }
    return new HerdError(status, `virtax_${cls}`, error.message, details);
  }
  return upstreamError(errorMessage(error));
}
