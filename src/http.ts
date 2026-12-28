import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { HerdEngine } from "./engine.ts";
import { HerdError, badRequest, errorMessage, notFound, unauthorized } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { TenantRow } from "./types.ts";
import {
  parseCheckpointCreate,
  parseExecInput,
  parseSandboxCreate,
  parseSandboxFork,
  parseTemplateCreate,
  parseTenantCreate,
} from "./validate.ts";

const VERSION = "0.1.0";

export interface HttpServerOptions {
  engine: HerdEngine;
  adminKey?: string;
  consoleDir: string;
  logger?: Logger;
  requestTimeoutMs?: number;
}

interface HandlerResult {
  status: number;
  body?: unknown;
  raw?: { bytes: Uint8Array; contentType: string; headers?: Record<string, string> };
  headers?: Record<string, string>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

function apiKeyOf(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.toLowerCase().startsWith("bearer ")) {
    return authorization.slice(7).trim() || undefined;
  }
  const header = request.headers["x-api-key"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
  return undefined;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw badRequest("invalid_path", "path contains an invalid percent-encoding");
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = request.headers["content-length"];
  if (typeof declared === "string" && Number(declared) > limit) {
    throw new HerdError(413, "payload_too_large", `request body may be at most ${limit} bytes`, { max_bytes: limit });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.byteLength;
    if (total > limit) {
      throw new HerdError(413, "payload_too_large", `request body may be at most ${limit} bytes`, { max_bytes: limit });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage, limit = 2 * 1024 * 1024): Promise<unknown> {
  const body = await readBody(request, limit);
  if (body.byteLength === 0) return {};
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw badRequest("invalid_json", "request body is not valid JSON");
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function sendText(response: ServerResponse, status: number, body: string, contentType: string, headers: Record<string, string> = {}): void {
  const bytes = Buffer.from(body);
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": bytes.byteLength,
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(bytes);
}

/**
 * Small dependency-free HTTP server: tenant API, public health and Prometheus endpoints, and the console's static
 * files. Routing is explicit so every endpoint's auth and validation is visible in one file.
 */
export class HerdHttpServer {
  readonly #engine: HerdEngine;
  readonly #adminKey: string | undefined;
  readonly #consoleDir: string;
  readonly #logger: Logger;
  readonly #idempotency = new KeyedMutex();
  readonly #server;
  readonly #requestTimeoutMs: number;
  #listening = false;

  constructor(options: HttpServerOptions) {
    this.#engine = options.engine;
    this.#adminKey = options.adminKey;
    this.#consoleDir = resolve(options.consoleDir);
    this.#logger = options.logger ?? silentLogger;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 600_000;
    this.#server = createServer((request, response) => {
      void this.#dispatch(request, response);
    });
    this.#server.requestTimeout = this.#requestTimeoutMs;
    this.#server.headersTimeout = 60_000;
    this.#server.keepAliveTimeout = 65_000;
  }

  async listen(host: string, port: number): Promise<{ host: string; port: number; url: string }> {
    if (this.#listening) throw new Error("server is already listening");
    await new Promise<void>((resolvePromise, reject) => {
      const onError = (error: Error) => reject(error);
      this.#server.once("error", onError);
      this.#server.listen(port, host, () => {
        this.#server.off("error", onError);
        resolvePromise();
      });
    });
    this.#listening = true;
    const address = this.#server.address();
    const boundPort = typeof address === "object" && address !== null ? address.port : port;
    const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    return { host, port: boundPort, url: `http://${shownHost.includes(":") ? `[${shownHost}]` : shownHost}:${boundPort}` };
  }

  async close(): Promise<void> {
    if (!this.#listening) return;
    this.#listening = false;
    await new Promise<void>((resolvePromise) => {
      this.#server.close(() => resolvePromise());
      this.#server.closeAllConnections?.();
    });
  }

  async #dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = Date.now();
    const requestId = randomBytes(6).toString("hex");
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("X-Content-Type-Options", "nosniff");
    const method = request.method ?? "GET";
    const url = (() => {
      try {
        return new URL(request.url ?? "/", "http://herd.local");
      } catch {
        return undefined;
      }
    })();
    let status = 500;
    try {
      if (url === undefined) throw badRequest("invalid_url", "the request URL is invalid");
      const pathname = url.pathname;
      if (pathname === "/healthz" && method === "GET") {
        status = 200;
        sendJson(response, 200, { ok: true, service: "herd", version: VERSION, uptime_s: Math.round(process.uptime()) });
      } else if (pathname === "/readyz" && method === "GET") {
        const ready = await this.#engine.checkReady();
        status = ready.ready ? 200 : 503;
        sendJson(response, status, ready);
      } else if (pathname === "/metrics" && method === "GET") {
        status = 200;
        sendText(response, 200, this.#engine.renderMetrics(), "text/plain; version=0.0.4; charset=utf-8", {
          "Access-Control-Allow-Origin": "*",
        });
      } else if (pathname.startsWith("/v1/")) {
        const result = await this.#handleApi(method, url, request);
        status = result.status;
        if (result.raw !== undefined) {
          const bytes = Buffer.from(result.raw.bytes);
          response.writeHead(result.status, {
            "Content-Type": result.raw.contentType,
            "Content-Length": bytes.byteLength,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            ...(result.raw.headers ?? {}),
            ...(result.headers ?? {}),
          });
          response.end(bytes);
        } else {
          sendJson(response, result.status, result.body ?? {}, result.headers ?? {});
        }
      } else if (method === "GET" && !pathname.startsWith("/v1/")) {
        status = this.#serveStatic(pathname, response);
      } else {
        throw notFound("not_found", `no route for ${method} ${url.pathname}`);
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
      } else if (error instanceof HerdError) {
        status = error.status;
        const headers: Record<string, string> = {};
        if (error.status === 401) headers["WWW-Authenticate"] = "Bearer";
        sendJson(response, error.status, error.toJSON(), headers);
      } else {
        status = 500;
        this.#logger.error("unhandled request error", { method, path: url?.pathname, request_id: requestId, error: errorMessage(error) });
        sendJson(response, 500, { error: { code: "internal_error", message: "internal server error" } });
      }
    } finally {
      const path = url?.pathname ?? request.url ?? "/";
      const fields = { method, path, status, ms: Date.now() - started, request_id: requestId };
      if (path === "/healthz" || path === "/readyz" || path === "/metrics") this.#logger.debug("http", fields);
      else this.#logger.info("http", fields);
    }
  }

  #serveStatic(pathname: string, response: ServerResponse): number {
    let relative: string;
    try {
      relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      throw badRequest("invalid_path", "invalid static path");
    }
    // The console lives at /, /style.css, /app.js and /assets/*. Nothing outside consoleDir is ever served.
    if (relative.startsWith("assets/")) relative = relative.slice("assets/".length);
    if (relative.includes("\0") || relative.split("/").some((part) => part === ".." || part === "")) {
      throw notFound("not_found", "no such file");
    }
    const target = resolve(this.#consoleDir, relative);
    if (target !== this.#consoleDir && !target.startsWith(this.#consoleDir + sep)) throw notFound("not_found", "no such file");
    if (!existsSync(target) || !statSync(target).isFile()) throw notFound("not_found", "no such file");
    const bytes = readFileSync(target);
    const type = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
    const headers: Record<string, string> = {
      "Content-Type": type,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": relative === "index.html" ? "no-cache" : "public, max-age=60",
    };
    if (relative === "index.html") {
      headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'";
      headers["X-Frame-Options"] = "DENY";
      headers["Referrer-Policy"] = "no-referrer";
    }
    response.writeHead(200, headers);
    response.end(bytes);
    return 200;
  }

  #tenant(request: IncomingMessage): TenantRow {
    const key = apiKeyOf(request);
    const tenant = this.#engine.authenticate(key);
    if (tenant === undefined) throw unauthorized();
    return tenant;
  }

  async #idempotent(
    tenant: TenantRow,
    request: IncomingMessage,
    method: string,
    path: string,
    run: () => Promise<HandlerResult>,
  ): Promise<HandlerResult> {
    const header = request.headers["idempotency-key"];
    const key = Array.isArray(header) ? header[0] : header;
    if (key === undefined || key === "") return run();
    if (key.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(key)) {
      throw badRequest("invalid_idempotency_key", "Idempotency-Key must be 1-128 characters of letters, digits, '_', '.', ':' or '-'");
    }
    return this.#idempotency.with(`${tenant.id}\u0000${key}\u0000${method}\u0000${path}`, async () => {
      const existing = this.#engine.db.getIdempotency(tenant.id, key, method, path);
      if (existing !== undefined) {
        let body: unknown;
        try {
          body = JSON.parse(existing.body_json);
        } catch {
          body = {};
        }
        return { status: existing.status, body, headers: { "Idempotent-Replayed": "true" } };
      }
      const result = await run();
      if (result.status >= 200 && result.status < 300 && result.body !== undefined) {
        this.#engine.db.putIdempotency(tenant.id, key, method, path, result.status, JSON.stringify(result.body), Date.now());
      }
      return result;
    });
  }

  async #handleApi(method: string, url: URL, request: IncomingMessage): Promise<HandlerResult> {
    const path = url.pathname;

    // ── admin endpoints (separate static admin key, not a tenant key) ──────────────────────────────────────────
    if (path.startsWith("/v1/admin/")) {
      this.#engine.requireAdmin(apiKeyOf(request), this.#adminKey);
      if (path === "/v1/admin/tenants" && method === "POST") {
        const body = parseTenantCreate(await readJson(request));
        const created = this.#engine.createTenant({ name: body.name, quotas: body.quotas });
        return { status: 201, body: created };
      }
      if (path === "/v1/admin/tenants" && method === "GET") {
        return {
          status: 200,
          body: {
            tenants: this.#engine.db.listTenants().map((tenant) => ({
              ...this.#engine.tenantPublic(tenant),
              usage: this.#engine.db.quotaSnapshot(tenant.id),
            })),
          },
        };
      }
      if (path === "/v1/admin/reconcile" && method === "POST") {
        return { status: 200, body: await this.#engine.reconcile(false) };
      }
      throw notFound("not_found", `no route for ${method} ${path}`);
    }

    // ── tenant endpoints ───────────────────────────────────────────────────────────────────────────────────────
    const tenant = this.#tenant(request);

    if (path === "/v1/me" && method === "GET") return { status: 200, body: this.#engine.me(tenant) };
    if (path === "/v1/overview" && method === "GET") return { status: 200, body: await this.#engine.overview(tenant) };
    if (path === "/v1/usage" && method === "GET") return { status: 200, body: this.#engine.usage(tenant.id) };
    if (path === "/v1/activity" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badRequest("validation_error", "limit must be 1-200", { field: "limit" });
      return { status: 200, body: { activity: this.#engine.activity(tenant.id, limit) } };
    }

    if (path === "/v1/templates" && method === "GET") {
      return { status: 200, body: { templates: this.#engine.listTemplates(tenant.id) } };
    }
    if (path === "/v1/templates" && method === "POST") {
      return this.#idempotent(tenant, request, method, path, async () => {
        const input = parseTemplateCreate(await readJson(request));
        const template = await this.#engine.createTemplate(tenant.id, input);
        return { status: 201, body: { template } };
      });
    }
    let match = /^\/v1\/templates\/([^/]+)$/.exec(path);
    if (match !== null) {
      const ref = decodeSegment(match[1]!);
      if (method === "GET") return { status: 200, body: { template: this.#engine.getTemplate(tenant.id, ref) } };
      if (method === "DELETE") return { status: 200, body: await this.#engine.deleteTemplate(tenant.id, ref) };
      throw notFound("not_found", `no route for ${method} ${path}`);
    }

    if (path === "/v1/sandboxes" && method === "GET") {
      const limitRaw = url.searchParams.get("limit");
      let limit: number | undefined;
      if (limitRaw !== null) {
        limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw badRequest("validation_error", "limit must be 1-1000", { field: "limit" });
      }
      const sandboxes = this.#engine.listSandboxes(tenant.id, {
        ...(url.searchParams.get("state") === null ? {} : { state: url.searchParams.get("state")! }),
        ...(url.searchParams.get("template") === null ? {} : { templateId: url.searchParams.get("template")! }),
        ...(url.searchParams.get("include_deleted") === "true" ? { includeDeleted: true } : {}),
        ...(limit === undefined ? {} : { limit }),
      });
      return { status: 200, body: { sandboxes } };
    }
    if (path === "/v1/sandboxes" && method === "POST") {
      return this.#idempotent(tenant, request, method, path, async () => {
        const input = parseSandboxCreate(await readJson(request));
        const sandbox = await this.#engine.createSandbox(tenant, input);
        return { status: 201, body: { sandbox } };
      });
    }

    match = /^\/v1\/sandboxes\/([^/]+)$/.exec(path);
    if (match !== null) {
      const id = decodeSegment(match[1]!);
      if (method === "GET") return { status: 200, body: { sandbox: this.#engine.getSandbox(tenant.id, id) } };
      if (method === "DELETE") return { status: 200, body: { sandbox: await this.#engine.deleteSandbox(tenant.id, id, "api") } };
      throw notFound("not_found", `no route for ${method} ${path}`);
    }

    match = /^\/v1\/sandboxes\/([^/]+)\/(exec|hibernate|wake|pause|resume|files|checkpoints|fork)$/.exec(path);
    if (match !== null) {
      const id = decodeSegment(match[1]!);
      const action = match[2]!;
      if (action === "exec" && method === "POST") {
        const input = parseExecInput(await readJson(request));
        const result = await this.#engine.execSandbox(tenant.id, id, input);
        return { status: 200, body: result };
      }
      if (action === "hibernate" && method === "POST") {
        await readBody(request, 1024);
        return { status: 200, body: { sandbox: await this.#engine.hibernateSandbox(tenant.id, id, "api") } };
      }
      if (action === "wake" && method === "POST") {
        await readBody(request, 1024);
        return { status: 200, body: { sandbox: await this.#engine.wakeSandbox(tenant.id, id) } };
      }
      if (action === "pause" && method === "POST") {
        await readBody(request, 1024);
        return { status: 200, body: { sandbox: await this.#engine.pauseSandbox(tenant.id, id) } };
      }
      if (action === "resume" && method === "POST") {
        await readBody(request, 1024);
        return { status: 200, body: { sandbox: await this.#engine.resumeSandbox(tenant.id, id) } };
      }
      if (action === "files" && method === "GET") {
        const filePath = url.searchParams.get("path");
        if (filePath === null) throw badRequest("validation_error", "path query parameter is required", { field: "path" });
        const bytes = await this.#engine.readFile(tenant.id, id, filePath);
        return {
          status: 200,
          raw: { bytes, contentType: "application/octet-stream", headers: { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filePath.split("/").pop() ?? "file")}` } },
        };
      }
      if (action === "files" && method === "PUT") {
        const filePath = url.searchParams.get("path");
        if (filePath === null) throw badRequest("validation_error", "path query parameter is required", { field: "path" });
        const modeRaw = url.searchParams.get("mode");
        let mode: number | undefined;
        if (modeRaw !== null) {
          if (!/^[0-7]{3,4}$/.test(modeRaw)) throw badRequest("validation_error", "mode must be an octal file mode such as 0644", { field: "mode" });
          mode = Number.parseInt(modeRaw, 8);
        }
        const body = await readBody(request, 4 * 1024 * 1024);
        const written = await this.#engine.writeFile(tenant.id, id, filePath, new Uint8Array(body), mode);
        return { status: 200, body: { ...written, sandbox_id: id } };
      }
      if (action === "checkpoints" && method === "GET") return { status: 200, body: { checkpoints: this.#engine.listCheckpoints(tenant.id, id) } };
      if (action === "checkpoints" && method === "POST") {
        const input = parseCheckpointCreate(await readJson(request, 16 * 1024));
        return { status: 201, body: { checkpoint: await this.#engine.checkpointSandbox(tenant.id, id, input) } };
      }
      if (action === "fork" && method === "POST") {
        return this.#idempotent(tenant, request, method, path, async () => {
          const input = parseSandboxFork(await readJson(request));
          const sandbox = await this.#engine.forkSandbox(tenant, id, input);
          return { status: 201, body: { sandbox } };
        });
      }
      throw notFound("not_found", `no route for ${method} ${path}`);
    }

    match = /^\/v1\/checkpoints\/([^/]+)$/.exec(path);
    if (match !== null) {
      const checkpointId = decodeSegment(match[1]!);
      if (method === "DELETE") return { status: 200, body: await this.#engine.deleteCheckpoint(tenant.id, checkpointId) };
      throw notFound("not_found", `no route for ${method} ${path}`);
    }

    throw notFound("not_found", `no route for ${method} ${path}`);
  }
}
