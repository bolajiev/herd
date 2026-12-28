import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { sha256, isRecord } from "./util.ts";
import type {
  CheckpointRow,
  SandboxRow,
  TemplateRow,
  TenantRow,
  WarmCounts,
  WarmMachineRow,
} from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  max_sandboxes INTEGER NOT NULL,
  max_vcpus INTEGER NOT NULL,
  max_memory_mib INTEGER NOT NULL,
  max_ttl_seconds INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  command_json TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  setup_json TEXT NOT NULL DEFAULT '[]',
  vcpus INTEGER NOT NULL,
  memory_mib INTEGER NOT NULL,
  disk_gib REAL NOT NULL DEFAULT 1,
  warm_pool INTEGER NOT NULL DEFAULT 0,
  pin INTEGER NOT NULL DEFAULT 1,
  egress_json TEXT NOT NULL DEFAULT 'false',
  state TEXT NOT NULL,
  point_id TEXT,
  source_machine_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS sandboxes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  name TEXT,
  state TEXT NOT NULL,
  machine_id TEXT,
  network_id TEXT,
  worker TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  egress_json TEXT NOT NULL DEFAULT 'false',
  ttl_seconds INTEGER NOT NULL,
  idle_timeout_seconds INTEGER NOT NULL,
  cpus INTEGER NOT NULL,
  memory_mib INTEGER NOT NULL,
  disk_gib REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  expires_at INTEGER,
  running_since INTEGER,
  hibernated_at INTEGER,
  deleting_at INTEGER,
  deleted_at INTEGER,
  error TEXT,
  warm_claimed INTEGER NOT NULL DEFAULT 0,
  forked_from_checkpoint_id TEXT,
  billed_until INTEGER NOT NULL,
  bill_vcpu_seconds REAL NOT NULL DEFAULT 0,
  bill_memory_gib_seconds REAL NOT NULL DEFAULT 0,
  bill_disk_gib_seconds REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sandboxes_tenant_state ON sandboxes (tenant_id, state);
CREATE INDEX IF NOT EXISTS sandboxes_machine ON sandboxes (machine_id);
CREATE INDEX IF NOT EXISTS sandboxes_template ON sandboxes (template_id);

CREATE TABLE IF NOT EXISTS warm_machines (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  machine_id TEXT,
  state TEXT NOT NULL,
  sandbox_id TEXT,
  created_at INTEGER NOT NULL,
  ready_at INTEGER,
  claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS warm_template_state ON warm_machines (template_id, state);
CREATE INDEX IF NOT EXISTS warm_machine ON warm_machines (machine_id);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  sandbox_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  point_id TEXT NOT NULL,
  name TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS checkpoints_sandbox ON checkpoints (sandbox_id);
CREATE INDEX IF NOT EXISTS checkpoints_tenant ON checkpoints (tenant_id);

CREATE TABLE IF NOT EXISTS idempotency (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, key, method, path)
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT,
  action TEXT NOT NULL,
  subject TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_tenant_time ON audit (tenant_id, id DESC);
`;

type Row = Record<string, unknown>;
type FieldValue = string | number | null;

export interface QuotaSnapshot {
  sandboxes: number;
  vcpus: number;
  memory_mib: number;
}

export interface UsageTotalsRow {
  sandboxes: number;
  vcpu_seconds: number;
  memory_gib_seconds: number;
  disk_gib_seconds: number;
}

export class HerdDb {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = NORMAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec("PRAGMA foreign_keys = OFF;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  /** Run fn in one immediate write transaction. fn must be synchronous (node:sqlite is). */
  tx<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // The original error is the useful one.
      }
      throw error;
    }
  }

  #get<T>(sql: string, ...params: FieldValue[]): T | undefined {
    return this.#db.prepare(sql).get(...params) as T | undefined;
  }

  #all<T>(sql: string, ...params: FieldValue[]): T[] {
    return this.#db.prepare(sql).all(...params) as T[];
  }

  #run(sql: string, ...params: FieldValue[]): { changes: number; lastInsertRowid: number } {
    const result = this.#db.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  #update(table: string, id: string, fields: Record<string, FieldValue | undefined>): void {
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined) as [string, FieldValue][];
    if (entries.length === 0) return;
    const sets = entries.map(([key]) => `${key} = ?`).join(", ");
    this.#run(`UPDATE ${table} SET ${sets} WHERE id = ?`, ...entries.map(([, value]) => value), id);
  }

  // ── tenants ─────────────────────────────────────────────────────────────────────────────────────────────────

  createTenant(input: {
    id: string;
    name: string;
    apiKey: string;
    max_sandboxes: number;
    max_vcpus: number;
    max_memory_mib: number;
    max_ttl_seconds: number;
    created_at: number;
  }): TenantRow {
    const keyHash = sha256(input.apiKey);
    const prefix = input.apiKey.slice(0, 10);
    this.#run(
      `INSERT INTO tenants (id, name, key_hash, key_prefix, max_sandboxes, max_vcpus, max_memory_mib, max_ttl_seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.name,
      keyHash,
      prefix,
      input.max_sandboxes,
      input.max_vcpus,
      input.max_memory_mib,
      input.max_ttl_seconds,
      input.created_at,
    );
    return this.getTenant(input.id)!;
  }

  getTenant(id: string): TenantRow | undefined {
    return this.#get<TenantRow>("SELECT * FROM tenants WHERE id = ?", id);
  }

  getTenantByName(name: string): TenantRow | undefined {
    return this.#get<TenantRow>("SELECT * FROM tenants WHERE name = ?", name);
  }

  findTenantByApiKey(apiKey: string): TenantRow | undefined {
    return this.#get<TenantRow>("SELECT * FROM tenants WHERE key_hash = ?", sha256(apiKey));
  }

  listTenants(): TenantRow[] {
    return this.#all<TenantRow>("SELECT * FROM tenants ORDER BY created_at ASC, id ASC");
  }

  countTenants(): number {
    return this.#get<{ n: number }>("SELECT COUNT(*) AS n FROM tenants")?.n ?? 0;
  }

  // ── templates ───────────────────────────────────────────────────────────────────────────────────────────────

  insertTemplate(row: TemplateRow): void {
    this.#run(
      `INSERT INTO templates (id, tenant_id, name, image, command_json, args_json, setup_json, vcpus, memory_mib, disk_gib,
         warm_pool, pin, egress_json, state, point_id, source_machine_id, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.tenant_id,
      row.name,
      row.image,
      row.command_json,
      row.args_json,
      row.setup_json,
      row.vcpus,
      row.memory_mib,
      row.disk_gib,
      row.warm_pool,
      row.pin,
      row.egress_json,
      row.state,
      row.point_id,
      row.source_machine_id,
      row.error,
      row.created_at,
      row.updated_at,
    );
  }

  updateTemplate(id: string, fields: Partial<Omit<TemplateRow, "id" | "tenant_id">>): void {
    this.#update("templates", id, fields as Record<string, FieldValue | undefined>);
  }

  getTemplate(id: string): TemplateRow | undefined {
    return this.#get<TemplateRow>("SELECT * FROM templates WHERE id = ?", id);
  }

  getTemplateByName(tenantId: string, name: string): TemplateRow | undefined {
    return this.#get<TemplateRow>("SELECT * FROM templates WHERE tenant_id = ? AND name = ?", tenantId, name);
  }

  listTemplates(tenantId: string): TemplateRow[] {
    return this.#all<TemplateRow>("SELECT * FROM templates WHERE tenant_id = ? ORDER BY created_at ASC, id ASC", tenantId);
  }

  listAllTemplates(): TemplateRow[] {
    return this.#all<TemplateRow>("SELECT * FROM templates ORDER BY created_at ASC, id ASC");
  }

  deleteTemplateRow(id: string): void {
    this.#run("DELETE FROM templates WHERE id = ?", id);
  }

  // ── warm pool ───────────────────────────────────────────────────────────────────────────────────────────────

  insertWarm(row: WarmMachineRow): void {
    this.#run(
      `INSERT INTO warm_machines (id, template_id, tenant_id, machine_id, state, sandbox_id, created_at, ready_at, claimed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.template_id,
      row.tenant_id,
      row.machine_id,
      row.state,
      row.sandbox_id,
      row.created_at,
      row.ready_at,
      row.claimed_at,
    );
  }

  updateWarm(id: string, fields: Partial<Omit<WarmMachineRow, "id" | "template_id" | "tenant_id">>): void {
    this.#update("warm_machines", id, fields as Record<string, FieldValue | undefined>);
  }

  getWarm(id: string): WarmMachineRow | undefined {
    return this.#get<WarmMachineRow>("SELECT * FROM warm_machines WHERE id = ?", id);
  }

  listWarm(templateId?: string): WarmMachineRow[] {
    if (templateId === undefined) return this.#all<WarmMachineRow>("SELECT * FROM warm_machines ORDER BY created_at ASC");
    return this.#all<WarmMachineRow>("SELECT * FROM warm_machines WHERE template_id = ? ORDER BY created_at ASC", templateId);
  }

  deleteWarm(id: string): void {
    this.#run("DELETE FROM warm_machines WHERE id = ?", id);
  }

  deleteWarmForSandbox(sandboxId: string): void {
    this.#run("DELETE FROM warm_machines WHERE sandbox_id = ?", sandboxId);
  }

  listWarmBySandbox(sandboxId: string): WarmMachineRow[] {
    return this.#all<WarmMachineRow>("SELECT * FROM warm_machines WHERE sandbox_id = ?", sandboxId);
  }

  /**
   * Atomically take the oldest ready warm machine for a sandbox. Runs as one UPDATE ... RETURNING statement, so two
   * concurrent creates can never claim the same machine.
   */
  claimWarm(templateId: string, sandboxId: string, now: number): WarmMachineRow | undefined {
    const row = this.#get<WarmMachineRow>(
      `UPDATE warm_machines SET state = 'claimed', sandbox_id = ?, claimed_at = ?
       WHERE id = (
         SELECT id FROM warm_machines WHERE template_id = ? AND state = 'ready' AND machine_id IS NOT NULL
         ORDER BY COALESCE(ready_at, created_at) ASC, created_at ASC LIMIT 1
       ) AND state = 'ready'
       RETURNING *`,
      sandboxId,
      now,
      templateId,
    );
    return row;
  }

  warmCounts(templateId: string): WarmCounts {
    const rows = this.#all<{ state: string; n: number }>(
      "SELECT state, COUNT(*) AS n FROM warm_machines WHERE template_id = ? GROUP BY state",
      templateId,
    );
    const counts: WarmCounts = { target: 0, ready: 0, warming: 0, claimed: 0, retiring: 0, failed: 0 };
    for (const row of rows) {
      if (row.state in counts) counts[row.state as keyof WarmCounts] = row.n;
    }
    return counts;
  }

  warmCountsAll(): Map<string, WarmCounts> {
    const result = new Map<string, WarmCounts>();
    const rows = this.#all<{ template_id: string; state: string; n: number }>(
      "SELECT template_id, state, COUNT(*) AS n FROM warm_machines GROUP BY template_id, state",
    );
    for (const row of rows) {
      let counts = result.get(row.template_id);
      if (counts === undefined) {
        counts = { target: 0, ready: 0, warming: 0, claimed: 0, retiring: 0, failed: 0 };
        result.set(row.template_id, counts);
      }
      if (row.state in counts) counts[row.state as keyof WarmCounts] = row.n;
    }
    return result;
  }

  // ── sandboxes ───────────────────────────────────────────────────────────────────────────────────────────────

  insertSandbox(row: SandboxRow): void {
    this.#run(
      `INSERT INTO sandboxes (id, tenant_id, template_id, name, state, machine_id, network_id, worker, metadata_json,
         egress_json, ttl_seconds, idle_timeout_seconds, cpus, memory_mib, disk_gib, created_at, last_active_at,
         expires_at, running_since, hibernated_at, deleting_at, deleted_at, error, warm_claimed,
         forked_from_checkpoint_id, billed_until, bill_vcpu_seconds, bill_memory_gib_seconds, bill_disk_gib_seconds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.tenant_id,
      row.template_id,
      row.name,
      row.state,
      row.machine_id,
      row.network_id,
      row.worker,
      row.metadata_json,
      row.egress_json,
      row.ttl_seconds,
      row.idle_timeout_seconds,
      row.cpus,
      row.memory_mib,
      row.disk_gib,
      row.created_at,
      row.last_active_at,
      row.expires_at,
      row.running_since,
      row.hibernated_at,
      row.deleting_at,
      row.deleted_at,
      row.error,
      row.warm_claimed,
      row.forked_from_checkpoint_id,
      row.billed_until,
      row.bill_vcpu_seconds,
      row.bill_memory_gib_seconds,
      row.bill_disk_gib_seconds,
    );
  }

  updateSandbox(id: string, fields: Partial<Omit<SandboxRow, "id" | "tenant_id" | "created_at">>): void {
    this.#update("sandboxes", id, fields as Record<string, FieldValue | undefined>);
  }

  getSandbox(id: string): SandboxRow | undefined {
    return this.#get<SandboxRow>("SELECT * FROM sandboxes WHERE id = ?", id);
  }

  listSandboxes(tenantId: string, options: { states?: readonly string[]; templateId?: string; limit?: number; includeDeleted?: boolean } = {}): SandboxRow[] {
    const clauses = ["tenant_id = ?"];
    const params: FieldValue[] = [tenantId];
    if (options.states !== undefined && options.states.length > 0) {
      clauses.push(`state IN (${options.states.map(() => "?").join(", ")})`);
      params.push(...options.states);
    } else if (options.includeDeleted !== true) {
      clauses.push("state != 'deleted'");
    }
    if (options.templateId !== undefined) {
      clauses.push("template_id = ?");
      params.push(options.templateId);
    }
    const limit = options.limit ?? 200;
    return this.#all<SandboxRow>(
      `SELECT * FROM sandboxes WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
      limit,
    );
  }

  listAllSandboxes(): SandboxRow[] {
    return this.#all<SandboxRow>("SELECT * FROM sandboxes WHERE state != 'deleted' ORDER BY created_at ASC");
  }

  quotaSnapshot(tenantId: string): QuotaSnapshot {
    const row = this.#get<{ sandboxes: number; vcpus: number | null; memory_mib: number | null }>(
      `SELECT COUNT(*) AS sandboxes, SUM(cpus) AS vcpus, SUM(memory_mib) AS memory_mib
       FROM sandboxes WHERE tenant_id = ? AND state IN ('creating', 'running', 'paused', 'hibernated')`,
      tenantId,
    );
    return { sandboxes: row?.sandboxes ?? 0, vcpus: row?.vcpus ?? 0, memory_mib: row?.memory_mib ?? 0 };
  }

  /** Sandboxes that have resources worth metering (not deleted / failed). */
  listMeterable(): SandboxRow[] {
    return this.#all<SandboxRow>("SELECT * FROM sandboxes WHERE state IN ('creating', 'running', 'paused', 'hibernated', 'deleting')");
  }

  listActiveStates(): SandboxRow[] {
    return this.#all<SandboxRow>("SELECT * FROM sandboxes WHERE state IN ('creating', 'running', 'paused', 'hibernated', 'deleting')");
  }

  countSandboxes(tenantId: string, states?: readonly string[]): number {
    if (states === undefined) {
      return this.#get<{ n: number }>("SELECT COUNT(*) AS n FROM sandboxes WHERE tenant_id = ? AND state != 'deleted'", tenantId)?.n ?? 0;
    }
    return (
      this.#get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sandboxes WHERE tenant_id = ? AND state IN (${states.map(() => "?").join(", ")})`,
        tenantId,
        ...states,
      )?.n ?? 0
    );
  }

  usageTotals(tenantId: string): UsageTotalsRow {
    const row = this.#get<{ sandboxes: number; vcpu: number | null; memory: number | null; disk: number | null }>(
      `SELECT COUNT(*) AS sandboxes, SUM(bill_vcpu_seconds) AS vcpu, SUM(bill_memory_gib_seconds) AS memory, SUM(bill_disk_gib_seconds) AS disk
       FROM sandboxes WHERE tenant_id = ?`,
      tenantId,
    );
    return {
      sandboxes: row?.sandboxes ?? 0,
      vcpu_seconds: row?.vcpu ?? 0,
      memory_gib_seconds: row?.memory ?? 0,
      disk_gib_seconds: row?.disk ?? 0,
    };
  }

  usageByTemplate(tenantId: string): Array<{ template_id: string; sandboxes: number; vcpu_seconds: number; memory_gib_seconds: number; disk_gib_seconds: number }> {
    return this.#all(
      `SELECT template_id, COUNT(*) AS sandboxes, COALESCE(SUM(bill_vcpu_seconds), 0) AS vcpu_seconds,
              COALESCE(SUM(bill_memory_gib_seconds), 0) AS memory_gib_seconds, COALESCE(SUM(bill_disk_gib_seconds), 0) AS disk_gib_seconds
       FROM sandboxes WHERE tenant_id = ? GROUP BY template_id ORDER BY template_id`,
      tenantId,
    );
  }

  usageBySandbox(tenantId: string): Array<{ sandbox_id: string; template_id: string; state: string; vcpu_seconds: number; memory_gib_seconds: number; disk_gib_seconds: number }> {
    return this.#all(
      `SELECT id AS sandbox_id, template_id, state, bill_vcpu_seconds AS vcpu_seconds,
              bill_memory_gib_seconds AS memory_gib_seconds, bill_disk_gib_seconds AS disk_gib_seconds
       FROM sandboxes WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 500`,
      tenantId,
    );
  }

  usageByTenantAll(): Array<{ tenant_id: string; vcpu_seconds: number; memory_gib_seconds: number; disk_gib_seconds: number; sandboxes: number }> {
    return this.#all(
      `SELECT tenant_id, COALESCE(SUM(bill_vcpu_seconds), 0) AS vcpu_seconds, COALESCE(SUM(bill_memory_gib_seconds), 0) AS memory_gib_seconds,
              COALESCE(SUM(bill_disk_gib_seconds), 0) AS disk_gib_seconds, COUNT(*) AS sandboxes
       FROM sandboxes GROUP BY tenant_id ORDER BY tenant_id`,
    );
  }

  // ── checkpoints ─────────────────────────────────────────────────────────────────────────────────────────────

  insertCheckpoint(row: CheckpointRow): void {
    this.#run(
      `INSERT INTO checkpoints (id, tenant_id, sandbox_id, template_id, point_id, name, pinned, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.tenant_id,
      row.sandbox_id,
      row.template_id,
      row.point_id,
      row.name,
      row.pinned,
      row.created_at,
      row.deleted_at,
    );
  }

  updateCheckpoint(id: string, fields: Partial<Pick<CheckpointRow, "pinned" | "deleted_at" | "name">>): void {
    this.#update("checkpoints", id, fields as Record<string, FieldValue | undefined>);
  }

  deleteCheckpointRow(id: string): void {
    this.#run("DELETE FROM checkpoints WHERE id = ?", id);
  }

  getCheckpoint(id: string): CheckpointRow | undefined {
    return this.#get<CheckpointRow>("SELECT * FROM checkpoints WHERE id = ?", id);
  }

  listCheckpoints(options: { tenantId?: string; sandboxId?: string; templateId?: string; includeDeleted?: boolean } = {}): CheckpointRow[] {
    const clauses: string[] = [];
    const params: FieldValue[] = [];
    if (options.tenantId !== undefined) {
      clauses.push("tenant_id = ?");
      params.push(options.tenantId);
    }
    if (options.sandboxId !== undefined) {
      clauses.push("sandbox_id = ?");
      params.push(options.sandboxId);
    }
    if (options.templateId !== undefined) {
      clauses.push("template_id = ?");
      params.push(options.templateId);
    }
    if (options.includeDeleted !== true) clauses.push("deleted_at IS NULL");
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.#all<CheckpointRow>(`SELECT * FROM checkpoints ${where} ORDER BY created_at DESC, id DESC`, ...params);
  }

  // ── idempotency ─────────────────────────────────────────────────────────────────────────────────────────────

  getIdempotency(tenantId: string, key: string, method: string, path: string): { status: number; body_json: string } | undefined {
    return this.#get<{ status: number; body_json: string }>(
      "SELECT status, body_json FROM idempotency WHERE tenant_id = ? AND key = ? AND method = ? AND path = ?",
      tenantId,
      key,
      method,
      path,
    );
  }

  putIdempotency(tenantId: string, key: string, method: string, path: string, status: number, body: string, now: number): void {
    this.#run(
      `INSERT OR REPLACE INTO idempotency (tenant_id, key, method, path, status, body_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      tenantId,
      key,
      method,
      path,
      status,
      body,
      now,
    );
  }

  // ── audit ───────────────────────────────────────────────────────────────────────────────────────────────────

  addAudit(tenantId: string | null, action: string, subject: string | null, detail: unknown, now: number): void {
    this.#run(
      "INSERT INTO audit (tenant_id, action, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
      tenantId,
      action,
      subject,
      JSON.stringify(detail ?? {}),
      now,
    );
  }

  listAudit(tenantId: string | null, limit = 50): Array<{ id: number; tenant_id: string | null; action: string; subject: string | null; detail: Record<string, unknown>; created_at: number }> {
    const rows =
      tenantId === null
        ? this.#all<{ id: number; tenant_id: string | null; action: string; subject: string | null; detail_json: string; created_at: number }>(
            "SELECT * FROM audit ORDER BY id DESC LIMIT ?",
            limit,
          )
        : this.#all<{ id: number; tenant_id: string | null; action: string; subject: string | null; detail_json: string; created_at: number }>(
            "SELECT * FROM audit WHERE tenant_id = ? ORDER BY id DESC LIMIT ?",
            tenantId,
            limit,
          );
    return rows.map((row) => {
      let detail: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(row.detail_json);
        if (isRecord(parsed)) detail = parsed;
      } catch {
        // leave detail empty
      }
      return { id: row.id, tenant_id: row.tenant_id, action: row.action, subject: row.subject, detail, created_at: row.created_at };
    });
  }
}

export type { Row };
