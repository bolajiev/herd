import {
  GiB,
  failed,
  type Arrival,
  type Client,
  type Egress,
  type DiskId,
  type Machine,
  type MachineId,
  type Network,
  type NetworkId,
  type OciMachine,
  type Point,
  type PointId,
} from "virtax";
import { HerdDb } from "./db.ts";
import {
  HerdError,
  badRequest,
  conflict,
  errorMessage,
  forbidden,
  mapVirtaxError,
  notFound,
  tooManyRequests,
} from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { silentLogger, type Logger } from "./logger.ts";
import {
  newApiKey,
  newId,
  nowMs,
  parseJson,
  round,
  safeEqual,
} from "./util.ts";
import type {
  CheckpointPublic,
  CheckpointRow,
  ClusterInfo,
  SandboxCreateInput,
  SandboxForkInput,
  SandboxPublic,
  SandboxRow,
  TemplateCreateInput,
  TemplatePublic,
  TemplateRow,
  TenantPublic,
  TenantRow,
  UsageSummary,
  WarmMachineRow,
} from "./types.ts";

export const LABEL = {
  managed: "herd.managed",
  kind: "herd.kind",
  template: "herd.template",
  warm: "herd.warm",
  sandbox: "herd.sandbox",
  tenant: "herd.tenant",
  checkpoint: "herd.checkpoint",
} as const;

export const TENANT_DEFAULTS = {
  max_sandboxes: 20,
  max_vcpus: 32,
  max_memory_mib: 32_768,
  max_ttl_seconds: 86_400,
} as const;

const ACTIVE_STATES = ["creating", "running", "paused", "hibernated"] as const;
const SETTLED_STATES = ["creating", "running", "paused", "hibernated", "deleting"] as const;

export interface EngineOptions {
  client: Client;
  db: HerdDb;
  now?: () => number;
  logger?: Logger;
  warmRetryMs?: number;
  reconcileEveryMs?: number;
  waitTimeoutMs?: number;
  defaultSandboxes?: number;
  defaultVcpus?: number;
  defaultMemoryMib?: number;
  defaultTtlSeconds?: number;
}

export interface ReconcileReport {
  at: number;
  duration_ms: number;
  orphan_machines: number;
  orphan_networks: number;
  orphan_disks: number;
  failed_sandboxes: number;
  retired_warm: number;
  promoted_warm: number;
  warm_created: number;
  deleted_templates: number;
  synced_sandboxes: number;
  errors: string[];
}

export interface TickReport {
  at: number;
  metered: number;
  expired: number;
  idle_hibernated: number;
  deleting_retried: number;
  warm_targets: number;
  reconcile?: ReconcileReport;
  errors: string[];
}

export interface ExecResult {
  sandbox_id: string;
  machine_id: string;
  command: string[];
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  woke: boolean;
  truncated: boolean;
}

export interface Overview {
  tenant: TenantPublic;
  cluster: ClusterInfo | null;
  templates: TemplatePublic[];
  sandboxes: SandboxPublic[];
  usage: UsageSummary;
  activity: Array<{ id: number; action: string; subject: string | null; detail: Record<string, unknown>; created_at: number }>;
  quota: { sandboxes: { used: number; limit: number }; vcpus: { used: number; limit: number }; memory_mib: { used: number; limit: number } };
}

const asMachine = (value: string): MachineId => value as MachineId;
const asPoint = (value: string): PointId => value as PointId;
const asDisk = (value: string): DiskId => value as DiskId;
const asNetwork = (value: string): NetworkId => value as NetworkId;

const decoder = new TextDecoder();
const MAX_OUTPUT_BYTES = 1_000_000;

function decodeOutput(bytes: Uint8Array): { text: string; truncated: boolean } {
  if (bytes.byteLength <= MAX_OUTPUT_BYTES) return { text: decoder.decode(bytes), truncated: false };
  return { text: decoder.decode(bytes.subarray(0, MAX_OUTPUT_BYTES)), truncated: true };
}

function labelsFor(entries: Record<string, string | undefined>): Record<string, string> {
  const labels: Record<string, string> = { [LABEL.managed]: "true" };
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && value !== "") {
      const labelKey = key in LABEL ? LABEL[key as keyof typeof LABEL] : key;
      labels[labelKey] = value;
    }
  }
  return labels;
}

function parseStringArray(json: string | null, fallback: string[] = []): string[] {
  const value = parseJson<unknown>(json, fallback);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : fallback;
}

function parseEgressJson(json: string): Egress {
  const value = parseJson<unknown>(json, false);
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value as Egress;
  return false;
}

function parseObject(json: string | null): Record<string, string> {
  const value = parseJson<unknown>(json, {});
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) if (typeof item === "string") out[key] = item;
  return out;
}

export class HerdEngine {
  readonly client: Client;
  readonly db: HerdDb;
  readonly #now: () => number;
  readonly logger: Logger;
  readonly #mutex = new KeyedMutex();
  readonly #warmRetryMs: number;
  readonly #reconcileEveryMs: number;
  readonly #waitTimeoutMs: number;
  readonly #defaults: { sandboxes: number; vcpus: number; memoryMib: number; ttlSeconds: number };

  #counters = new Map<string, number>();
  #warmRetryAt = new Map<string, number>();
  #clusterCache: ClusterInfo | undefined;
  #clusterCacheAt = 0;
  #reconciled = false;
  #lastReconcileAt = 0;
  #lastReconcileAttemptAt = 0;
  #lastReconcileReport: ReconcileReport | undefined;
  #lastTickAt = 0;
  #tickInFlight: Promise<TickReport> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: EngineOptions) {
    this.client = options.client;
    this.db = options.db;
    this.#now = options.now ?? nowMs;
    this.logger = options.logger ?? silentLogger;
    this.#warmRetryMs = options.warmRetryMs ?? 10_000;
    this.#reconcileEveryMs = options.reconcileEveryMs ?? 30_000;
    this.#waitTimeoutMs = options.waitTimeoutMs ?? 60_000;
    this.#defaults = {
      sandboxes: options.defaultSandboxes ?? TENANT_DEFAULTS.max_sandboxes,
      vcpus: options.defaultVcpus ?? TENANT_DEFAULTS.max_vcpus,
      memoryMib: options.defaultMemoryMib ?? TENANT_DEFAULTS.max_memory_mib,
      ttlSeconds: options.defaultTtlSeconds ?? TENANT_DEFAULTS.max_ttl_seconds,
    };
  }

  now(): number {
    return this.#now();
  }

  // ── counters & audit ────────────────────────────────────────────────────────────────────────────────────────

  inc(name: string, by = 1): void {
    this.#counters.set(name, (this.#counters.get(name) ?? 0) + by);
  }

  counter(name: string): number {
    return this.#counters.get(name) ?? 0;
  }

  counters(): Record<string, number> {
    return Object.fromEntries([...this.#counters.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  audit(tenantId: string | null, action: string, subject: string | null, detail: Record<string, unknown> = {}): void {
    this.db.addAudit(tenantId, action, subject, detail, this.#now());
  }

  // ── tenants ─────────────────────────────────────────────────────────────────────────────────────────────────

  tenantPublic(row: TenantRow): TenantPublic {
    return {
      id: row.id,
      name: row.name,
      key_prefix: row.key_prefix,
      quotas: {
        max_sandboxes: row.max_sandboxes,
        max_vcpus: row.max_vcpus,
        max_memory_mib: row.max_memory_mib,
        max_ttl_seconds: row.max_ttl_seconds,
      },
      created_at: row.created_at,
    };
  }

  /** Create the first tenant once, from a configured key or a fresh random one. */
  bootstrapTenant(name: string, apiKey?: string): { tenant: TenantPublic; api_key: string; created: boolean } {
    const existing = this.db.getTenantByName(name);
    if (existing !== undefined) {
      // We cannot recover the existing key (only its hash is stored). Report its prefix and no key.
      return { tenant: this.tenantPublic(existing), api_key: "", created: false };
    }
    const key = apiKey ?? newApiKey();
    const row = this.db.createTenant({
      id: newId("ten", 6),
      name,
      apiKey: key,
      max_sandboxes: this.#defaults.sandboxes,
      max_vcpus: this.#defaults.vcpus,
      max_memory_mib: this.#defaults.memoryMib,
      max_ttl_seconds: this.#defaults.ttlSeconds,
      created_at: this.#now(),
    });
    this.audit(row.id, "tenant.created", row.id, { name, bootstrap: true });
    this.inc("tenant.created");
    return { tenant: this.tenantPublic(row), api_key: key, created: true };
  }

  createTenant(input: {
    name: string;
    apiKey?: string;
    quotas?: Partial<{ max_sandboxes: number; max_vcpus: number; max_memory_mib: number; max_ttl_seconds: number }>;
  }): { tenant: TenantPublic; api_key: string } {
    if (this.db.getTenantByName(input.name) !== undefined) {
      throw conflict("tenant_name_taken", `a tenant named ${input.name} already exists`, { name: input.name });
    }
    const key = input.apiKey ?? newApiKey();
    const quotas = { ...TENANT_DEFAULTS, ...(input.quotas ?? {}) };
    const row = this.db.createTenant({
      id: newId("ten", 6),
      name: input.name,
      apiKey: key,
      max_sandboxes: quotas.max_sandboxes,
      max_vcpus: quotas.max_vcpus,
      max_memory_mib: quotas.max_memory_mib,
      max_ttl_seconds: quotas.max_ttl_seconds,
      created_at: this.#now(),
    });
    this.audit(row.id, "tenant.created", row.id, { name: input.name });
    this.inc("tenant.created");
    return { tenant: this.tenantPublic(row), api_key: key };
  }

  authenticate(apiKey: string | undefined): TenantRow | undefined {
    if (apiKey === undefined || apiKey === "") return undefined;
    return this.db.findTenantByApiKey(apiKey);
  }

  requireAdmin(key: string | undefined, adminKey: string | undefined): void {
    if (adminKey === undefined || adminKey === "" || key === undefined || !safeEqual(key, adminKey)) {
      throw forbidden("admin_required", "a valid admin key is required");
    }
  }

  me(tenant: TenantRow): TenantPublic & { usage: ReturnType<HerdDb["quotaSnapshot"]> } {
    return { ...this.tenantPublic(tenant), usage: this.db.quotaSnapshot(tenant.id) };
  }

  // ── row → public shapes ────────────────────────────────────────────────────────────────────────────────────

  templatePublic(row: TemplateRow): TemplatePublic {
    const counts = this.db.warmCounts(row.id);
    counts.target = row.warm_pool;
    return {
      id: row.id,
      name: row.name,
      image: row.image,
      command: row.command_json === null ? null : parseStringArray(row.command_json),
      args: parseStringArray(row.args_json),
      setup: parseJson<string[][]>(row.setup_json, []),
      vcpus: row.vcpus,
      memory_mib: row.memory_mib,
      disk_gib: round(row.disk_gib, 3),
      warm_pool: row.warm_pool,
      warm: counts,
      pin: row.pin === 1,
      egress: parseEgressJson(row.egress_json),
      state: row.state,
      point_id: row.point_id,
      error: row.error,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  sandboxPublic(row: SandboxRow): SandboxPublic {
    return {
      id: row.id,
      name: row.name,
      tenant_id: row.tenant_id,
      template_id: row.template_id,
      state: row.state,
      machine_id: row.machine_id,
      network_id: row.network_id,
      worker: row.worker,
      cpus: row.cpus,
      memory_mib: row.memory_mib,
      disk_gib: round(row.disk_gib, 3),
      metadata: parseObject(row.metadata_json),
      egress: parseEgressJson(row.egress_json),
      ttl_seconds: row.ttl_seconds,
      idle_timeout_seconds: row.idle_timeout_seconds,
      warm_claimed: row.warm_claimed === 1,
      forked_from_checkpoint_id: row.forked_from_checkpoint_id,
      created_at: row.created_at,
      last_active_at: row.last_active_at,
      expires_at: row.expires_at,
      running_since: row.running_since,
      hibernated_at: row.hibernated_at,
      deleted_at: row.deleted_at,
      error: row.error,
    };
  }

  checkpointPublic(row: CheckpointRow): CheckpointPublic {
    return {
      id: row.id,
      sandbox_id: row.sandbox_id,
      template_id: row.template_id,
      point_id: row.point_id,
      name: row.name,
      pinned: row.pinned === 1,
      created_at: row.created_at,
    };
  }

  // ── cluster info ───────────────────────────────────────────────────────────────────────────────────────────

  async clusterInfo(force = false): Promise<ClusterInfo> {
    const now = this.#now();
    if (!force && this.#clusterCache !== undefined && now - this.#clusterCacheAt < 5_000) return this.#clusterCache;
    try {
      const [version, nodes, totals] = await Promise.all([
        this.client.cluster.version(),
        this.client.node.list(),
        this.client.cluster.totals(),
      ]);
      const leader = nodes.find((node) => node.leading)?.name ?? null;
      const info: ClusterInfo = {
        build: version.build,
        leader,
        totals: {
          workers: totals.workers,
          machines: totals.machines,
          cpus: totals.cpus,
          memory: totals.memory,
          memory_used: totals.memoryUsed,
          pool: totals.pool,
          pool_used: totals.poolUsed,
        },
        nodes: nodes.map((node) => ({
          name: node.name,
          kind: node.kind,
          health: node.health ?? null,
          membership: node.membership ?? null,
          cpus: node.cpus ?? null,
          memory_total: node.memoryTotal ?? null,
          memory_in_use: node.memoryInUse ?? null,
          overcommit: node.overcommit ?? null,
        })),
        fetched_at: now,
        stale: false,
      };
      this.#clusterCache = info;
      this.#clusterCacheAt = now;
      return info;
    } catch (error) {
      if (this.#clusterCache !== undefined) return { ...this.#clusterCache, stale: true };
      throw mapVirtaxError(error);
    }
  }

  async checkReady(): Promise<{ ready: boolean; build?: string; reconciled: boolean; error?: string }> {
    try {
      const version = await this.client.cluster.version();
      return { ready: this.#reconciled, build: version.build, reconciled: this.#reconciled };
    } catch (error) {
      return { ready: false, reconciled: this.#reconciled, error: errorMessage(error) };
    }
  }

  // ── templates ──────────────────────────────────────────────────────────────────────────────────────────────

  resolveTemplate(tenantId: string, ref: string): TemplateRow {
    let row = this.db.getTemplate(ref);
    if (row === undefined || row.tenant_id !== tenantId) row = this.db.getTemplateByName(tenantId, ref);
    if (row === undefined || row.tenant_id !== tenantId) {
      throw notFound("template_not_found", `no template ${ref}`, { template: ref });
    }
    return row;
  }

  listTemplates(tenantId: string): TemplatePublic[] {
    return this.db.listTemplates(tenantId).map((row) => this.templatePublic(row));
  }

  getTemplate(tenantId: string, ref: string): TemplatePublic {
    return this.templatePublic(this.resolveTemplate(tenantId, ref));
  }

  async createTemplate(tenantId: string, input: TemplateCreateInput): Promise<TemplatePublic> {
    const existing = this.db.getTemplateByName(tenantId, input.name);
    if (existing !== undefined) {
      throw conflict("template_name_taken", `template ${input.name} already exists`, { template: existing.id, name: input.name });
    }
    const now = this.#now();
    const id = newId("tpl", 8);
    const row: TemplateRow = {
      id,
      tenant_id: tenantId,
      name: input.name,
      image: input.image,
      command_json: input.command === undefined ? null : JSON.stringify(input.command),
      args_json: JSON.stringify(input.args ?? []),
      setup_json: JSON.stringify(input.setup ?? []),
      vcpus: input.vcpus ?? 2,
      memory_mib: input.memory_mib ?? 1024,
      disk_gib: 1,
      warm_pool: input.warm_pool ?? 2,
      pin: input.pin === false ? 0 : 1,
      egress_json: JSON.stringify(input.egress ?? false),
      state: "building",
      point_id: null,
      source_machine_id: null,
      error: null,
      created_at: now,
      updated_at: now,
    };
    this.db.insertTemplate(row);
    this.audit(tenantId, "template.building", id, { name: input.name, image: input.image });
    this.inc("template.create");

    let sourceMachineId: string | undefined;
    let pointId: string | undefined;
    try {
      const image = await this.client.image.oci(input.image);
      let diskGib = 1;
      try {
        const disk = await this.client.disk.get(image.disk);
        diskGib = Math.max(0.001, round(disk.size / 1024 ** 3, 4));
      } catch (error) {
        this.logger.debug("could not read boot disk size", { template: id, error: errorMessage(error) });
      }
      this.db.updateTemplate(id, { disk_gib: diskGib, updated_at: this.#now() });

      const placed = await this.client.machine.create({
        name: `herd-bake-${id.slice(-10)}`,
        cpus: row.vcpus,
        memory: GiB(row.memory_mib / 1024),
        from: image,
        ...(input.command === undefined ? {} : { command: input.command }),
        args: input.args ?? [],
        labels: labelsFor({ kind: "template", template: id, tenant: tenantId }),
      });
      sourceMachineId = placed.id;
      this.db.updateTemplate(id, { source_machine_id: placed.id, updated_at: this.#now() });
      let machine: Machine = placed;
      if (placed.phase !== "running") {
        machine = await this.client.machine.until(placed, "running", { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      }
      if (machine.phase !== "running" || machine.kind !== "oci") {
        throw new Error(`template source machine is ${machine.phase}, not running`);
      }
      this.inc("virtax.template_machine");

      for (const [index, command] of (input.setup ?? []).entries()) {
        const result = await this.client.machine.exec(machine, command, {
          timeout: 120,
          signal: AbortSignal.timeout(125_000),
        });
        if (result.code !== 0) {
          throw new HerdError(422, "template_setup_failed", `setup command ${index} exited with code ${result.code}`, {
            index,
            command,
            exit_code: result.code,
            stderr: decodeOutput(result.errors).text.slice(-2000),
            stdout: decodeOutput(result.output).text.slice(-2000),
          });
        }
      }

      const point = await this.client.machine.capture(
        machine,
        {
          name: `herd-template-${input.name}`,
          labels: labelsFor({ kind: "template-point", template: id, tenant: tenantId }),
        },
        { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) },
      );
      pointId = point.id;
      this.db.updateTemplate(id, { point_id: point.id, updated_at: this.#now() });
      if (row.pin === 1) {
        await this.client.point.pin(point);
      }
      await this.destroyMachine(machine.id);
      sourceMachineId = undefined;
      this.db.updateTemplate(id, { state: "ready", error: null, updated_at: this.#now() });
      this.audit(tenantId, "template.ready", id, {
        name: input.name,
        point_id: point.id,
        pinned: row.pin === 1,
        disk_gib: diskGib,
        vcpus: row.vcpus,
        memory_mib: row.memory_mib,
      });
      this.inc("template.ready");

      const built = this.db.getTemplate(id)!;
      if (built.warm_pool > 0) await this.ensureWarmPool(built, true);
      return this.templatePublic(this.db.getTemplate(id)!);
    } catch (error) {
      const mapped = error instanceof HerdError ? error : mapVirtaxError(error);
      await this.failTemplate(id, errorMessage(mapped), sourceMachineId, pointId);
      throw mapped;
    }
  }

  async failTemplate(id: string, why: string, sourceMachineId?: string, pointId?: string): Promise<void> {
    const row = this.db.getTemplate(id);
    if (row === undefined) return;
    const machineId = sourceMachineId ?? row.source_machine_id ?? undefined;
    const point = pointId ?? row.point_id ?? undefined;
    if (machineId !== undefined) {
      try {
        await this.destroyMachine(machineId);
      } catch (error) {
        this.logger.warn("could not clean template source machine", { template: id, machine: machineId, error: errorMessage(error) });
      }
    }
    if (point !== undefined) {
      try {
        await this.client.point.remove(asPoint(point));
      } catch (error) {
        if (!isMissing(error)) this.logger.warn("could not remove failed template point", { template: id, point, error: errorMessage(error) });
      }
    }
    // A point captured just before a crash may not have made it into the row. Remove any labelled with this template.
    try {
      const points = await this.client.point.list({ labels: { [LABEL.kind]: "template-point", [LABEL.template]: id } });
      for (const leftover of points) {
        try {
          await this.client.point.remove(leftover.id);
        } catch (error) {
          if (!isMissing(error)) this.logger.warn("could not remove leftover template point", { template: id, point: leftover.id, error: errorMessage(error) });
        }
      }
    } catch (error) {
      this.logger.debug("could not list template points during cleanup", { template: id, error: errorMessage(error) });
    }
    this.db.updateTemplate(id, { state: "failed", error: why, source_machine_id: null, point_id: null, updated_at: this.#now() });
    this.audit(row.tenant_id, "template.failed", id, { error: why });
    this.inc("template.failed");
  }

  async deleteTemplate(tenantId: string, ref: string): Promise<{ deleted: string; id: string }> {
    const found = this.resolveTemplate(tenantId, ref);
    return this.#mutex.with(`tpl:${found.id}`, async () => {
      const row = this.db.getTemplate(found.id);
      if (row === undefined || row.tenant_id !== tenantId) throw notFound("template_not_found", `no template ${ref}`, { template: ref });
      const using = this.db.listSandboxes(tenantId, { includeDeleted: false, limit: 1000 }).filter((sandbox) => sandbox.template_id === row.id && (SETTLED_STATES as readonly string[]).includes(sandbox.state));
      if (using.length > 0) {
        throw conflict("template_in_use", `template ${row.name} still has ${using.length} sandbox(es); delete them first`, {
          template: row.id,
          sandboxes: using.map((sandbox) => sandbox.id),
        });
      }
      await this.finishDeleteTemplate(row);
      return { deleted: row.id, id: row.id };
    });
  }

  /** Remove every cluster resource a template owns, then its row. Safe to retry after a partial failure. */
  async finishDeleteTemplate(row: TemplateRow): Promise<void> {
    const id = row.id;
    this.db.updateTemplate(id, { state: "deleting", updated_at: this.#now() });
    this.#warmRetryAt.delete(id);

    const warms = this.db.listWarm(id);
    for (const warm of warms) {
      if (warm.machine_id !== null) {
        try {
          await this.destroyMachine(warm.machine_id);
        } catch (error) {
          this.logger.warn("could not destroy warm machine while deleting template", { template: id, machine: warm.machine_id, error: errorMessage(error) });
          throw mapVirtaxError(error);
        }
      }
      this.db.deleteWarm(warm.id);
    }

    const checkpoints = this.db.listCheckpoints({ templateId: id });
    for (const checkpoint of checkpoints) {
      try {
        await this.client.point.remove(asPoint(checkpoint.point_id));
      } catch (error) {
        if (!isMissing(error)) this.logger.warn("could not remove checkpoint point while deleting template", { checkpoint: checkpoint.id, error: errorMessage(error) });
      }
      this.db.updateCheckpoint(checkpoint.id, { deleted_at: this.#now() });
    }

    if (row.source_machine_id !== null) {
      try {
        await this.destroyMachine(row.source_machine_id);
      } catch (error) {
        if (!isMissing(error)) throw mapVirtaxError(error);
      }
    }
    if (row.point_id !== null) {
      try {
        await this.client.point.remove(asPoint(row.point_id));
      } catch (error) {
        if (!isMissing(error)) {
          this.logger.warn("could not remove template point", { template: id, point: row.point_id, error: errorMessage(error) });
          throw mapVirtaxError(error);
        }
      }
    }
    this.db.deleteTemplateRow(id);
    this.audit(row.tenant_id, "template.deleted", id, { name: row.name, image: row.image });
    this.inc("template.deleted");
  }

  // ── warm pool ──────────────────────────────────────────────────────────────────────────────────────────────

  async ensureWarmPool(template: TemplateRow, force = false): Promise<{ ready: number; warming: number; created: number }> {
    // Serialize with template deletion (which holds the same key) and with other pool fills. Re-read the row inside
    // the lock so a caller that listed templates just before a delete cannot resurrect work for a deleted template.
    return this.#mutex.with(`tpl:${template.id}`, async () => {
      const current = this.db.getTemplate(template.id);
      if (current === undefined) return { ready: 0, warming: 0, created: 0 };
      return this.#fillWarmPool(current, force);
    });
  }

  async #fillWarmPool(template: TemplateRow, force: boolean): Promise<{ ready: number; warming: number; created: number }> {
    if (template.state !== "ready" || template.point_id === null || template.warm_pool <= 0) {
      return { ready: 0, warming: 0, created: 0 };
    }
    const now = this.#now();
    const retryAt = this.#warmRetryAt.get(template.id);
    if (!force && retryAt !== undefined && now < retryAt) {
      const counts = this.db.warmCounts(template.id);
      return { ready: counts.ready, warming: counts.warming, created: 0 };
    }

    // Reserve slots synchronously so concurrent callers, and the next tick, never overfill the pool.
    const plan: WarmMachineRow[] = [];
    const excess = this.db.warmCounts(template.id);
    const have = excess.ready + excess.warming;
    const wanted = Math.max(0, template.warm_pool - have);
    for (let index = 0; index < wanted; index += 1) {
      const warm: WarmMachineRow = {
        id: newId("wrm", 8),
        template_id: template.id,
        tenant_id: template.tenant_id,
        machine_id: null,
        state: "warming",
        sandbox_id: null,
        created_at: now,
        ready_at: null,
        claimed_at: null,
      };
      this.db.insertWarm(warm);
      plan.push(warm);
    }

    // If the operator lowered warm_pool, retire ready machines beyond the target.
    const overflow = have - template.warm_pool;
    if (overflow > 0) {
      const readyRows = this.db.listWarm(template.id).filter((warm) => warm.state === "ready");
      for (const warm of readyRows.slice(0, overflow)) {
        await this.retireWarm(warm, true);
      }
    }

    if (plan.length === 0) {
      const counts = this.db.warmCounts(template.id);
      return { ready: counts.ready, warming: counts.warming, created: 0 };
    }
    const results = await Promise.allSettled(plan.map((warm) => this.spawnWarm(template, warm)));
    let created = 0;
    let failedCount = 0;
    for (const result of results) {
      if (result.status === "fulfilled" && result.value) created += 1;
      else if (result.status === "rejected") failedCount += 1;
    }
    if (failedCount > 0) {
      this.#warmRetryAt.set(template.id, this.#now() + this.#warmRetryMs);
      this.logger.warn("warm pool fill incomplete", { template: template.id, failed: failedCount });
    } else {
      this.#warmRetryAt.delete(template.id);
    }
    const counts = this.db.warmCounts(template.id);
    return { ready: counts.ready, warming: counts.warming, created };
  }

  async spawnWarm(template: TemplateRow, warm: WarmMachineRow): Promise<boolean> {
    let machineId: string | undefined;
    let copiedDiskId: string | undefined;
    try {
      if (template.point_id === null) throw new Error("template has no point");
      const point = await this.client.point.get(asPoint(template.point_id));
      if (point.kind !== "oci") throw new Error("template point is not an OCI point");
      const resume = await this.client.image.point(point, { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      copiedDiskId = resume.disk;
      const placed = await this.client.machine.create({
        name: `herd-warm-${warm.id.slice(-10)}`,
        from: resume,
        labels: labelsFor({ kind: "warm", template: template.id, warm: warm.id, tenant: template.tenant_id }),
      });
      machineId = placed.id;
      copiedDiskId = undefined; // now owned by the machine, removable with it
      this.db.updateWarm(warm.id, { machine_id: placed.id });
      let machine: Machine = placed;
      if (placed.phase !== "running") {
        machine = await this.client.machine.until(placed, "running", { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      }
      if (machine.phase !== "running") throw new Error(`warm machine is ${machine.phase}, not running`);

      // The template may have been deleted or its pool shrunk while this machine was booting.
      const currentTemplate = this.db.getTemplate(template.id);
      const currentWarm = this.db.getWarm(warm.id);
      if (
        currentTemplate === undefined ||
        currentTemplate.state !== "ready" ||
        currentWarm === undefined ||
        currentWarm.state !== "warming" ||
        this.db.warmCounts(template.id).ready >= currentTemplate.warm_pool
      ) {
        await this.retireWarm({ ...warm, machine_id: machine.id }, true);
        return false;
      }

      this.db.updateWarm(warm.id, { state: "ready", machine_id: machine.id, ready_at: this.#now() });
      this.audit(template.tenant_id, "warm.ready", warm.id, { template_id: template.id, machine_id: machine.id });
      this.inc("warm.ready");
      return true;
    } catch (error) {
      this.inc("warm.failed");
      this.logger.warn("warm machine failed to start", { template: template.id, warm: warm.id, error: errorMessage(error) });
      if (copiedDiskId !== undefined) {
        try {
          await this.client.disk.remove(asDisk(copiedDiskId));
        } catch (diskError) {
          if (!isMissing(diskError)) this.logger.warn("could not remove copied disk of failed warm machine", { disk: copiedDiskId, error: errorMessage(diskError) });
        }
      }
      if (machineId !== undefined) {
        try {
          await this.destroyMachine(machineId);
          this.db.deleteWarm(warm.id);
        } catch (cleanupError) {
          this.logger.warn("could not clean up failed warm machine", { warm: warm.id, machine: machineId, error: errorMessage(cleanupError) });
          this.db.updateWarm(warm.id, { state: "failed", machine_id: machineId });
        }
      } else {
        this.db.deleteWarm(warm.id);
      }
      throw error;
    }
  }

  async retireWarm(warm: WarmMachineRow, removeRow: boolean): Promise<void> {
    this.db.updateWarm(warm.id, { state: "retiring" });
    if (warm.machine_id !== null) {
      try {
        await this.destroyMachine(warm.machine_id);
      } catch (error) {
        if (!isMissing(error)) {
          this.inc("warm.retire_failed");
          this.logger.warn("could not retire warm machine", { warm: warm.id, machine: warm.machine_id, error: errorMessage(error) });
          throw mapVirtaxError(error);
        }
      }
    }
    if (removeRow) this.db.deleteWarm(warm.id);
    this.inc("warm.retired");
  }

  // ── sandboxes ──────────────────────────────────────────────────────────────────────────────────────────────

  getSandboxRow(tenantId: string, id: string): SandboxRow {
    const row = this.db.getSandbox(id);
    if (row === undefined || row.tenant_id !== tenantId) throw notFound("sandbox_not_found", `no sandbox ${id}`, { sandbox: id });
    return row;
  }

  listSandboxes(tenantId: string, options: { state?: string; templateId?: string; includeDeleted?: boolean; limit?: number } = {}): SandboxPublic[] {
    const states = options.state === undefined ? undefined : options.state.split(",").map((state) => state.trim()).filter(Boolean);
    return this.db
      .listSandboxes(tenantId, {
        ...(states === undefined ? {} : { states }),
        ...(options.templateId === undefined ? {} : { templateId: options.templateId }),
        ...(options.includeDeleted === true ? { includeDeleted: true } : {}),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      })
      .map((row) => this.sandboxPublic(row));
  }

  getSandbox(tenantId: string, id: string): SandboxPublic {
    return this.sandboxPublic(this.getSandboxRow(tenantId, id));
  }

  #effectiveTtl(tenant: TenantRow, requested: number | undefined, fallback: number): number {
    if (requested !== undefined) {
      if (requested > tenant.max_ttl_seconds) {
        throw badRequest("ttl_exceeds_tenant_max", `ttl_seconds may be at most ${tenant.max_ttl_seconds} for this tenant`, {
          ttl_seconds: requested,
          max_ttl_seconds: tenant.max_ttl_seconds,
        });
      }
      return requested;
    }
    return Math.min(fallback, tenant.max_ttl_seconds);
  }

  #checkQuotaAndInsert(tenant: TenantRow, row: SandboxRow): void {
    this.db.tx(() => {
      const snapshot = this.db.quotaSnapshot(tenant.id);
      if (snapshot.sandboxes + 1 > tenant.max_sandboxes) {
        throw tooManyRequests("quota_exceeded", `sandbox quota exceeded: ${snapshot.sandboxes} of ${tenant.max_sandboxes} in use`, {
          resource: "sandboxes",
          limit: tenant.max_sandboxes,
          used: snapshot.sandboxes,
          requested: 1,
        });
      }
      if (snapshot.vcpus + row.cpus > tenant.max_vcpus) {
        throw tooManyRequests("quota_exceeded", `vCPU quota exceeded: ${snapshot.vcpus} of ${tenant.max_vcpus} in use, ${row.cpus} requested`, {
          resource: "vcpus",
          limit: tenant.max_vcpus,
          used: snapshot.vcpus,
          requested: row.cpus,
        });
      }
      if (snapshot.memory_mib + row.memory_mib > tenant.max_memory_mib) {
        throw tooManyRequests("quota_exceeded", `memory quota exceeded: ${snapshot.memory_mib} of ${tenant.max_memory_mib} MiB in use, ${row.memory_mib} MiB requested`, {
          resource: "memory_mib",
          limit: tenant.max_memory_mib,
          used: snapshot.memory_mib,
          requested: row.memory_mib,
        });
      }
      this.db.insertSandbox(row);
    });
  }

  async createSandbox(tenant: TenantRow, input: SandboxCreateInput): Promise<SandboxPublic> {
    const template = this.resolveTemplate(tenant.id, input.template);
    if (template.state !== "ready" || template.point_id === null) {
      throw conflict("template_not_ready", `template ${template.name} is ${template.state}`, { template: template.id, state: template.state });
    }
    const ttl = this.#effectiveTtl(tenant, input.ttl_seconds, 1800);
    const idle = input.idle_timeout_seconds ?? 300;
    const now = this.#now();
    const id = newId("sbx", 10);
    const egress = input.egress ?? parseEgressJson(template.egress_json);
    const row: SandboxRow = {
      id,
      tenant_id: tenant.id,
      template_id: template.id,
      name: input.name ?? null,
      state: "creating",
      machine_id: null,
      network_id: null,
      worker: null,
      metadata_json: JSON.stringify(input.metadata ?? {}),
      egress_json: JSON.stringify(egress),
      ttl_seconds: ttl,
      idle_timeout_seconds: idle,
      cpus: template.vcpus,
      memory_mib: template.memory_mib,
      disk_gib: template.disk_gib,
      created_at: now,
      last_active_at: now,
      expires_at: now + ttl * 1000,
      running_since: null,
      hibernated_at: null,
      deleting_at: null,
      deleted_at: null,
      error: null,
      warm_claimed: 0,
      forked_from_checkpoint_id: null,
      billed_until: now,
      bill_vcpu_seconds: 0,
      bill_memory_gib_seconds: 0,
      bill_disk_gib_seconds: 0,
    };
    this.#checkQuotaAndInsert(tenant, row);
    this.audit(tenant.id, "sandbox.creating", id, { template_id: template.id, ttl_seconds: ttl, idle_timeout_seconds: idle });

    let warm: WarmMachineRow | undefined;
    let machineId: string | undefined;
    let machine: OciMachine | undefined;
    let network: Network | undefined;
    let copiedDiskId: string | undefined;
    let warmAttached = false;

    try {
      // 1. Prefer a warm machine: no point copy, no boot — just claim, attach a fresh network, and relabel.
      const claimed = this.db.claimWarm(template.id, id, now);
      if (claimed !== undefined && claimed.machine_id !== null) {
        try {
          const found = await this.client.machine.get(asMachine(claimed.machine_id));
          if (found.kind !== "oci" || found.phase !== "running") throw new Error(`warm machine is ${found.phase}`);
          machine = found;
          machineId = found.id;
          warm = claimed;
          warmAttached = true;
        } catch (error) {
          this.logger.warn("claimed warm machine is unusable; retiring and cloning cold", { warm: claimed.id, machine: claimed.machine_id, error: errorMessage(error) });
          try {
            await this.retireWarm(claimed, true);
          } catch (retireError) {
            this.logger.warn("could not retire unusable warm machine", { warm: claimed.id, error: errorMessage(retireError) });
          }
        }
      } else if (claimed !== undefined) {
        this.db.deleteWarm(claimed.id);
      }

      // 2. Each sandbox gets its own private network; nothing outside it is reachable unless egress allows it.
      network = await this.client.network.create({
        name: `herd-${id}`,
        labels: labelsFor({ kind: "sandbox-network", sandbox: id, tenant: tenant.id, template: template.id }),
      });
      this.db.updateSandbox(id, { network_id: network.id });

      if (machine !== undefined) {
        // Hotplug the network into the running warm machine.
        try {
          machine = (await this.client.machine.addDevice(machine.id, this.client.machine.device.net({ name: "main", network: network.id, egress }))) as OciMachine;
        } catch (error) {
          // A round trip may have plugged the device before failing. Check once; a half-configured warm machine is never reclaimed.
          const reread = await this.client.machine.get(machine.id).catch(() => undefined);
          if (reread?.devices.some((device) => device.kind === "net" && device.name === "main" && device.network === network!.id)) {
            machine = reread as OciMachine;
          } else {
            throw error;
          }
        }
        machine = (await this.client.machine.update(machine.id, {
          name: `herd-${id}`,
          labels: labelsFor({ kind: "sandbox", template: template.id, sandbox: id, tenant: tenant.id, warm: warm?.id }),
        })) as OciMachine;
      } else {
        // 3. Cold path: wait for the template point, copy its boot disk, and boot a fresh machine from it.
        const point = await this.client.point.get(asPoint(template.point_id));
        if (point.kind !== "oci") throw new Error("template point is not an OCI point");
        const resume = await this.client.image.point(point, { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
        copiedDiskId = resume.disk;
        const placed = await this.client.machine.create({
          name: `herd-${id}`,
          from: resume,
          devices: [this.client.machine.device.net({ name: "main", network: network.id, egress })],
          labels: labelsFor({ kind: "sandbox", template: template.id, sandbox: id, tenant: tenant.id }),
        });
        machineId = placed.id;
        machine = placed;
        copiedDiskId = undefined;
      }

      if (machine.phase !== "running") {
        machine = (await this.client.machine.until(machine.id, "running", { signal: AbortSignal.timeout(this.#waitTimeoutMs) })) as OciMachine;
      }
      if (machine.phase !== "running") throw new Error(`sandbox machine is ${machine.phase}, not running`);

      const done = this.#now();
      const path = warmAttached ? "warm" : "cold";
      this.db.updateSandbox(id, {
        state: "running",
        machine_id: machine.id,
        worker: machine.on === "" ? null : machine.on,
        running_since: done,
        billed_until: done,
        last_active_at: done,
        warm_claimed: warmAttached ? 1 : 0,
        error: null,
      });
      this.inc(`sandbox.create.${path}`);
      this.audit(tenant.id, "sandbox.created", id, {
        template_id: template.id,
        machine_id: machine.id,
        network_id: network.id,
        worker: machine.on,
        path,
      });
      // Winning a claim may have dipped into the pool; top it up in the background so the response stays fast.
      if (warmAttached) {
        void this.ensureWarmPool(template).catch((error) => this.logger.warn("warm refill after claim failed", { template: template.id, error: errorMessage(error) }));
      }
      return this.sandboxPublic(this.db.getSandbox(id)!);
    } catch (error) {
      const mapped = mapVirtaxError(error);
      if (copiedDiskId !== undefined) {
        try {
          await this.client.disk.remove(asDisk(copiedDiskId));
        } catch (diskError) {
          if (!isMissing(diskError)) this.logger.warn("could not remove copied disk after failed create", { disk: copiedDiskId, error: errorMessage(diskError) });
        }
      }
      if (machineId !== undefined) {
        try {
          await this.destroyMachine(machineId);
        } catch (cleanupError) {
          this.logger.warn("could not destroy machine after failed create", { machine: machineId, error: errorMessage(cleanupError) });
        }
      }
      if (network !== undefined) {
        try {
          await this.destroyNetwork(network.id);
        } catch (cleanupError) {
          this.logger.warn("could not remove network after failed create", { network: network.id, error: errorMessage(cleanupError) });
        }
      }
      if (warm !== undefined) {
        this.db.deleteWarmForSandbox(id);
      }
      this.db.updateSandbox(id, {
        state: "failed",
        error: mapped.message,
        machine_id: null,
        network_id: null,
        worker: null,
        billed_until: this.#now(),
      });
      this.audit(tenant.id, "sandbox.failed", id, { error: mapped.message, phase: "create" });
      this.inc("sandbox.failed");
      throw mapped;
    }
  }

  // ── metering ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Add the elapsed time since the sandbox was last billed, using its current state. Caller holds the sandbox lock. */
  settleMeterUnlocked(row: SandboxRow, now: number): SandboxRow {
    const elapsed = Math.max(0, (now - row.billed_until) / 1000);
    if (elapsed <= 0) return row;
    let vcpu = 0;
    let memory = 0;
    let disk = 0;
    const memoryGib = row.memory_mib / 1024;
    switch (row.state) {
      case "running":
        vcpu = row.cpus * elapsed;
        memory = memoryGib * elapsed;
        disk = row.disk_gib * elapsed;
        break;
      case "paused":
        // A paused VM keeps its memory on the worker but executes nothing.
        memory = memoryGib * elapsed;
        disk = row.disk_gib * elapsed;
        break;
      case "hibernated":
        // Hibernated memory lives in the pool; only disk is billed.
        disk = row.disk_gib * elapsed;
        break;
      case "deleting":
        disk = row.disk_gib * elapsed;
        break;
      case "creating":
      case "failed":
      case "deleted":
        break;
    }
    const next: Partial<SandboxRow> = {
      bill_vcpu_seconds: row.bill_vcpu_seconds + vcpu,
      bill_memory_gib_seconds: row.bill_memory_gib_seconds + memory,
      bill_disk_gib_seconds: row.bill_disk_gib_seconds + disk,
      billed_until: now,
    };
    this.db.updateSandbox(row.id, next);
    return { ...row, ...next };
  }

  meterAll(now: number): number {
    let count = 0;
    for (const row of this.db.listMeterable()) {
      const elapsed = (now - row.billed_until) / 1000;
      if (elapsed <= 0) continue;
      // Serialize with lifecycle operations on the same sandbox so a tick can never bill stale state.
      void this.#mutex.with(`sbx:${row.id}`, async () => {
        const current = this.db.getSandbox(row.id);
        if (current === undefined) return;
        if ((now - current.billed_until) <= 0) return;
        this.settleMeterUnlocked(current, now);
      });
      count += 1;
    }
    return count;
  }

  async meterAllLocked(now: number): Promise<number> {
    let count = 0;
    for (const row of this.db.listMeterable()) {
      await this.#mutex.with(`sbx:${row.id}`, async () => {
        const current = this.db.getSandbox(row.id);
        if (current === undefined || now <= current.billed_until) return;
        this.settleMeterUnlocked(current, now);
        count += 1;
      });
    }
    return count;
  }

  usage(tenantId: string): UsageSummary {
    const totals = this.db.usageTotals(tenantId);
    const byTemplate = this.db.usageByTemplate(tenantId);
    const bySandbox = this.db.usageBySandbox(tenantId);
    const active = this.db.quotaSnapshot(tenantId).sandboxes;
    return {
      tenant_id: tenantId,
      sandboxes: totals.sandboxes,
      active_sandboxes: active,
      vcpu_seconds: round(totals.vcpu_seconds, 3),
      memory_gib_seconds: round(totals.memory_gib_seconds, 3),
      disk_gib_seconds: round(totals.disk_gib_seconds, 3),
      by_template: Object.fromEntries(
        byTemplate.map((entry) => [
          entry.template_id,
          {
            sandboxes: entry.sandboxes,
            vcpu_seconds: round(entry.vcpu_seconds, 3),
            memory_gib_seconds: round(entry.memory_gib_seconds ?? 0, 3),
            disk_gib_seconds: round(entry.disk_gib_seconds ?? 0, 3),
          },
        ]),
      ),
      by_sandbox: bySandbox.map((entry) => ({
        sandbox_id: entry.sandbox_id,
        template_id: entry.template_id,
        state: entry.state as SandboxRow["state"],
        vcpu_seconds: round(entry.vcpu_seconds, 3),
        memory_gib_seconds: round(entry.memory_gib_seconds, 3),
        disk_gib_seconds: round(entry.disk_gib_seconds, 3),
      })),
    };
  }

  // ── sandbox lifecycle ──────────────────────────────────────────────────────────────────────────────────────

  #assertUsable(row: SandboxRow): void {
    if (row.state === "deleted") throw notFound("sandbox_not_found", `no sandbox ${row.id}`, { sandbox: row.id });
    if (row.state === "failed") throw conflict("sandbox_failed", `sandbox ${row.id} failed: ${row.error ?? "unknown error"}`, { sandbox: row.id, error: row.error });
    if (row.state === "deleting") throw conflict("sandbox_deleting", `sandbox ${row.id} is being deleted`, { sandbox: row.id });
    if (row.state === "creating") throw conflict("sandbox_creating", `sandbox ${row.id} is still being created`, { sandbox: row.id });
  }

  #machineId(row: SandboxRow): MachineId {
    if (row.machine_id === null) throw conflict("sandbox_has_no_machine", `sandbox ${row.id} has no machine`, { sandbox: row.id });
    return asMachine(row.machine_id);
  }

  async #wakeUnlocked(row: SandboxRow, reason: string): Promise<SandboxRow> {
    if (row.state === "running") return row;
    if (row.state !== "hibernated") {
      throw conflict("sandbox_not_hibernated", `sandbox ${row.id} is ${row.state}, not hibernated`, { sandbox: row.id, state: row.state });
    }
    const t0 = this.#now();
    this.settleMeterUnlocked(row, t0);
    let arrival: Arrival;
    try {
      arrival = await this.client.machine.wake(this.#machineId(row), { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) });
    } catch (error) {
      throw mapVirtaxError(error);
    }
    if ("calledOff" in arrival) {
      throw conflict("wake_called_off", `the cluster called off waking the sandbox: ${arrival.why}`, { sandbox: row.id, why: arrival.why });
    }
    const machine: Machine = "arrived" in arrival ? arrival.arrived : await this.client.machine.get(this.#machineId(row));
    if (machine.phase !== "running") {
      throw conflict("wake_incomplete", `sandbox machine is ${machine.phase} after wake`, { sandbox: row.id, phase: machine.phase });
    }
    const t1 = this.#now();
    this.db.updateSandbox(row.id, {
      state: "running",
      hibernated_at: null,
      running_since: t1,
      billed_until: t1,
      last_active_at: t1,
      worker: machine.on === "" ? null : machine.on,
      error: null,
    });
    this.audit(row.tenant_id, "sandbox.woke", row.id, { reason, worker: machine.on });
    this.inc("sandbox.woke");
    return this.db.getSandbox(row.id)!;
  }

  async wakeSandbox(tenantId: string, id: string): Promise<SandboxPublic> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      const row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "running") return this.sandboxPublic(row);
      if (row.state === "paused") {
        throw conflict("sandbox_paused", `sandbox ${id} is paused; resume it instead of waking it`, { sandbox: id, state: row.state });
      }
      return this.sandboxPublic(await this.#wakeUnlocked(row, "api"));
    });
  }

  async hibernateSandbox(tenantId: string, id: string, reason = "api"): Promise<SandboxPublic> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      const row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "hibernated") return this.sandboxPublic(row);
      if (row.state !== "running" && row.state !== "paused") {
        throw conflict("invalid_state", `cannot hibernate a ${row.state} sandbox`, { sandbox: id, state: row.state });
      }
      return this.sandboxPublic(await this.#hibernateUnlocked(row, reason));
    });
  }

  async #hibernateUnlocked(row: SandboxRow, reason: string): Promise<SandboxRow> {
    const t0 = this.#now();
    this.settleMeterUnlocked(row, t0);
    let arrival: Arrival;
    try {
      arrival = await this.client.machine.hibernate(this.#machineId(row), { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) });
    } catch (error) {
      throw mapVirtaxError(error);
    }
    if ("calledOff" in arrival) {
      throw conflict("hibernate_called_off", `the cluster called off hibernating the sandbox: ${arrival.why}`, { sandbox: row.id, why: arrival.why });
    }
    const machine: Machine = "arrived" in arrival ? arrival.arrived : await this.client.machine.get(this.#machineId(row));
    if (machine.phase !== "hibernated") {
      // Overtaken means a later request changed the phase again; report what the cluster says.
      throw conflict("hibernate_incomplete", `sandbox machine is ${machine.phase} after hibernate`, { sandbox: row.id, phase: machine.phase });
    }
    const t1 = this.#now();
    this.db.updateSandbox(row.id, {
      state: "hibernated",
      hibernated_at: t1,
      billed_until: t1,
      worker: null,
      error: null,
    });
    this.audit(row.tenant_id, "sandbox.hibernated", row.id, { reason });
    this.inc(reason === "idle" ? "sandbox.idle_hibernated" : "sandbox.hibernated");
    return this.db.getSandbox(row.id)!;
  }

  async pauseSandbox(tenantId: string, id: string): Promise<SandboxPublic> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      const row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "paused") return this.sandboxPublic(row);
      if (row.state !== "running") throw conflict("invalid_state", `cannot pause a ${row.state} sandbox`, { sandbox: id, state: row.state });
      const t0 = this.#now();
      this.settleMeterUnlocked(row, t0);
      let arrival: Arrival;
      try {
        arrival = await this.client.machine.pause(this.#machineId(row), { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      } catch (error) {
        throw mapVirtaxError(error);
      }
      if ("calledOff" in arrival) throw conflict("pause_called_off", `the cluster called off pausing: ${arrival.why}`, { why: arrival.why });
      const machine: Machine = "arrived" in arrival ? arrival.arrived : await this.client.machine.get(this.#machineId(row));
      const t1 = this.#now();
      this.db.updateSandbox(id, { state: "paused", billed_until: t1, worker: machine.on === "" ? row.worker : machine.on });
      this.audit(tenantId, "sandbox.paused", id, {});
      this.inc("sandbox.paused");
      return this.sandboxPublic(this.db.getSandbox(id)!);
    });
  }

  async resumeSandbox(tenantId: string, id: string): Promise<SandboxPublic> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      const row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "running") return this.sandboxPublic(row);
      if (row.state !== "paused") throw conflict("invalid_state", `cannot resume a ${row.state} sandbox`, { sandbox: id, state: row.state });
      const t0 = this.#now();
      this.settleMeterUnlocked(row, t0);
      let arrival: Arrival;
      try {
        arrival = await this.client.machine.resume(this.#machineId(row), { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      } catch (error) {
        throw mapVirtaxError(error);
      }
      if ("calledOff" in arrival) throw conflict("resume_called_off", `the cluster called off resuming: ${arrival.why}`, { why: arrival.why });
      const machine: Machine = "arrived" in arrival ? arrival.arrived : await this.client.machine.get(this.#machineId(row));
      const t1 = this.#now();
      this.db.updateSandbox(id, { state: "running", billed_until: t1, last_active_at: t1, worker: machine.on === "" ? row.worker : machine.on });
      this.audit(tenantId, "sandbox.resumed", id, {});
      this.inc("sandbox.resumed");
      return this.sandboxPublic(this.db.getSandbox(id)!);
    });
  }

  async deleteSandbox(tenantId: string, id: string, reason = "api"): Promise<SandboxPublic> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      const row = this.getSandboxRow(tenantId, id);
      if (row.state === "deleted") return this.sandboxPublic(row);
      if (row.state === "creating") throw conflict("sandbox_creating", `sandbox ${id} is still being created`, { sandbox: id });
      return this.sandboxPublic(await this.#deleteSandboxUnlocked(row, reason));
    });
  }

  /** Caller holds sbx:<id>. Destroys cluster resources, then marks the row deleted. Idempotent. */
  async #deleteSandboxUnlocked(row: SandboxRow, reason: string): Promise<SandboxRow> {
    const id = row.id;
    const t0 = this.#now();
    if (row.state !== "deleting" && row.state !== "failed") this.settleMeterUnlocked(row, t0);
    this.db.updateSandbox(id, { state: "deleting", deleting_at: row.deleting_at ?? t0, billed_until: t0, error: null });
    if (row.machine_id !== null) {
      try {
        await this.destroyMachine(row.machine_id);
      } catch (error) {
        this.audit(row.tenant_id, "sandbox.delete_retry", id, { reason, error: errorMessage(error) });
        throw mapVirtaxError(error);
      }
    }
    if (row.network_id !== null) {
      try {
        await this.destroyNetwork(row.network_id);
      } catch (error) {
        this.audit(row.tenant_id, "sandbox.delete_retry", id, { reason, error: errorMessage(error) });
        throw mapVirtaxError(error);
      }
    }
    this.db.deleteWarmForSandbox(id);
    const t1 = this.#now();
    this.db.updateSandbox(id, { state: "deleted", deleted_at: t1, billed_until: t1, error: null, worker: null, deleting_at: null });
    this.audit(row.tenant_id, reason === "ttl" ? "sandbox.expired" : "sandbox.deleted", id, {
      reason,
      template_id: row.template_id,
      machine_id: row.machine_id,
      network_id: row.network_id,
    });
    this.inc(reason === "ttl" ? "sandbox.expired" : "sandbox.deleted");
    return this.db.getSandbox(id)!;
  }

  // ── exec & files ───────────────────────────────────────────────────────────────────────────────────────────

  async execSandbox(
    tenantId: string,
    id: string,
    input: { command: string[]; cwd?: string; env?: Record<string, string>; timeout_seconds: number },
  ): Promise<ExecResult> {
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      let row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      let woke = false;
      if (row.state === "hibernated") {
        row = await this.#wakeUnlocked(row, "exec");
        woke = true;
      }
      if (row.state !== "running") {
        throw conflict("sandbox_not_running", `sandbox ${id} is ${row.state}; resume it before running commands`, { sandbox: id, state: row.state });
      }
      const machineId = this.#machineId(row);
      const started = this.#now();
      this.db.updateSandbox(id, { last_active_at: started });
      let result: { code: number; output: Uint8Array; errors: Uint8Array };
      try {
        result = await this.client.machine.exec(machineId, input.command, {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.env === undefined ? {} : { env: input.env }),
          timeout: input.timeout_seconds,
        });
      } catch (error) {
        throw mapVirtaxError(error);
      }
      const ended = this.#now();
      this.db.updateSandbox(id, { last_active_at: ended });
      const stdout = decodeOutput(result.output);
      const stderr = decodeOutput(result.errors);
      this.inc("sandbox.exec");
      this.audit(tenantId, "sandbox.exec", id, {
        command: input.command.slice(0, 8),
        exit_code: result.code,
        duration_ms: ended - started,
        woke,
      });
      return {
        sandbox_id: id,
        machine_id: machineId,
        command: input.command,
        exit_code: result.code,
        stdout: stdout.text,
        stderr: stderr.text,
        duration_ms: ended - started,
        woke,
        truncated: stdout.truncated || stderr.truncated,
      };
    });
  }

  #cleanPath(path: string): string {
    if (typeof path !== "string" || path.length === 0 || path.length > 4096) throw badRequest("invalid_path", "path must be 1-4096 characters");
    if (!path.startsWith("/")) throw badRequest("invalid_path", "path must be absolute", { path });
    if (path.includes("\0")) throw badRequest("invalid_path", "path must not contain NUL", { path });
    return path;
  }

  async readFile(tenantId: string, id: string, path: string): Promise<Uint8Array> {
    const clean = this.#cleanPath(path);
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      let row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "hibernated") row = await this.#wakeUnlocked(row, "file-read");
      if (row.state !== "running") throw conflict("sandbox_not_running", `sandbox ${id} is ${row.state}`, { sandbox: id, state: row.state });
      const started = this.#now();
      this.db.updateSandbox(id, { last_active_at: started });
      let data: Uint8Array;
      try {
        data = await this.client.machine.fs.read(this.#machineId(row), clean);
      } catch (error) {
        if (failed(error, "missing")) throw notFound("file_not_found", `no file at ${clean}`, { path: clean });
        throw mapVirtaxError(error);
      }
      this.db.updateSandbox(id, { last_active_at: this.#now() });
      this.inc("sandbox.file_read");
      return data;
    });
  }

  async writeFile(tenantId: string, id: string, path: string, data: Uint8Array, mode?: number): Promise<{ path: string; bytes: number; mode: number }> {
    const clean = this.#cleanPath(path);
    if (data.byteLength > 4 * 1024 * 1024) throw new HerdError(413, "file_too_large", "files may be at most 4 MiB", { max_bytes: 4 * 1024 * 1024 });
    const fileMode = mode ?? 0o644;
    if (!Number.isInteger(fileMode) || fileMode < 0 || fileMode > 0o7777) throw badRequest("invalid_mode", "mode must be an integer between 0 and 0o7777");
    this.getSandboxRow(tenantId, id);
    return this.#mutex.with(`sbx:${id}`, async () => {
      let row = this.getSandboxRow(tenantId, id);
      this.#assertUsable(row);
      if (row.state === "hibernated") row = await this.#wakeUnlocked(row, "file-write");
      if (row.state !== "running") throw conflict("sandbox_not_running", `sandbox ${id} is ${row.state}`, { sandbox: id, state: row.state });
      const started = this.#now();
      this.db.updateSandbox(id, { last_active_at: started });
      try {
        await this.client.machine.fs.write(this.#machineId(row), clean, data, { mode: fileMode });
      } catch (error) {
        throw mapVirtaxError(error);
      }
      this.db.updateSandbox(id, { last_active_at: this.#now() });
      this.inc("sandbox.file_written");
      this.audit(tenantId, "sandbox.file_written", id, { path: clean, bytes: data.byteLength, mode: fileMode });
      return { path: clean, bytes: data.byteLength, mode: fileMode };
    });
  }

  // ── checkpoints & forks ────────────────────────────────────────────────────────────────────────────────────

  async checkpointSandbox(tenantId: string, sandboxId: string, options: { name?: string; pin?: boolean } = {}): Promise<CheckpointPublic> {
    this.getSandboxRow(tenantId, sandboxId);
    return this.#mutex.with(`sbx:${sandboxId}`, async () => {
      const row = await this.#checkpointUnlocked(tenantId, sandboxId, options);
      return this.checkpointPublic(row);
    });
  }

  async #checkpointUnlocked(tenantId: string, sandboxId: string, options: { name?: string; pin?: boolean }): Promise<CheckpointRow> {
    let row = this.getSandboxRow(tenantId, sandboxId);
    this.#assertUsable(row);
    if (row.state === "hibernated") row = await this.#wakeUnlocked(row, "checkpoint");
    if (row.state !== "running" && row.state !== "paused") {
      throw conflict("invalid_state", `cannot checkpoint a ${row.state} sandbox`, { sandbox: sandboxId, state: row.state });
    }
    const machineId = this.#machineId(row);
    const checkpointId = newId("ckp", 8);
    const started = this.#now();
    this.db.updateSandbox(sandboxId, { last_active_at: started });
    let point: Point;
    try {
      point = await this.client.machine.capture(
        machineId,
        {
          name: options.name ?? `checkpoint-${checkpointId.slice(-10)}`,
          labels: labelsFor({ kind: "checkpoint", checkpoint: checkpointId, sandbox: sandboxId, template: row.template_id, tenant: tenantId }),
        },
        { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) },
      );
    } catch (error) {
      throw mapVirtaxError(error);
    }
    let pinned = 0;
    if (options.pin === true) {
      try {
        await this.client.point.pin(point);
        pinned = 1;
      } catch (error) {
        try {
          await this.client.point.remove(point.id);
        } catch (cleanupError) {
          if (!isMissing(cleanupError)) this.logger.warn("could not remove unpinned checkpoint point", { point: point.id, error: errorMessage(cleanupError) });
        }
        throw mapVirtaxError(error);
      }
    }
    const created = this.#now();
    const record: CheckpointRow = {
      id: checkpointId,
      tenant_id: tenantId,
      sandbox_id: sandboxId,
      template_id: row.template_id,
      point_id: point.id,
      name: options.name ?? null,
      pinned,
      created_at: created,
      deleted_at: null,
    };
    try {
      this.db.insertCheckpoint(record);
    } catch (error) {
      try {
        await this.client.point.remove(point.id);
      } catch {
        // The database error is the useful one.
      }
      throw error;
    }
    this.db.updateSandbox(sandboxId, { last_active_at: created });
    this.audit(tenantId, "sandbox.checkpoint", sandboxId, { checkpoint_id: checkpointId, point_id: point.id, pinned: pinned === 1, duration_ms: created - started });
    this.inc("sandbox.checkpoint");
    return record;
  }

  listCheckpoints(tenantId: string, sandboxId: string): CheckpointPublic[] {
    this.getSandboxRow(tenantId, sandboxId);
    return this.db.listCheckpoints({ tenantId, sandboxId }).map((row) => this.checkpointPublic(row));
  }

  async deleteCheckpoint(tenantId: string, checkpointId: string): Promise<{ deleted: string }> {
    return this.#mutex.with(`ckp:${checkpointId}`, async () => {
      const checkpoint = this.db.getCheckpoint(checkpointId);
      if (checkpoint === undefined || checkpoint.tenant_id !== tenantId || checkpoint.deleted_at !== null) {
        throw notFound("checkpoint_not_found", `no checkpoint ${checkpointId}`, { checkpoint: checkpointId });
      }
      try {
        await this.client.point.remove(asPoint(checkpoint.point_id));
      } catch (error) {
        if (!isMissing(error)) throw mapVirtaxError(error);
      }
      this.db.updateCheckpoint(checkpointId, { deleted_at: this.#now() });
      this.audit(tenantId, "checkpoint.deleted", checkpointId, { sandbox_id: checkpoint.sandbox_id, point_id: checkpoint.point_id });
      this.inc("checkpoint.deleted");
      return { deleted: checkpointId };
    });
  }

  async forkSandbox(tenant: TenantRow, sourceId: string, input: SandboxForkInput): Promise<SandboxPublic> {
    const initialSource = this.getSandboxRow(tenant.id, sourceId);
    this.#assertUsable(initialSource);

    // Resolve (or take) the checkpoint first. A fresh checkpoint is captured under the source sandbox lock.
    let checkpoint: CheckpointRow;
    if (input.checkpoint_id !== undefined) {
      const found = this.db.getCheckpoint(input.checkpoint_id);
      if (found === undefined || found.tenant_id !== tenant.id || found.deleted_at !== null || found.sandbox_id !== sourceId) {
        throw notFound("checkpoint_not_found", `no checkpoint ${input.checkpoint_id} for sandbox ${sourceId}`, { checkpoint: input.checkpoint_id, sandbox: sourceId });
      }
      checkpoint = found;
    } else {
      const created = await this.checkpointSandbox(tenant.id, sourceId, { name: input.name ? `${input.name}-source` : undefined });
      checkpoint = this.db.getCheckpoint(created.id)!;
    }

    const source = this.getSandboxRow(tenant.id, sourceId);
    const ttl = this.#effectiveTtl(tenant, input.ttl_seconds, source.ttl_seconds);
    const idle = input.idle_timeout_seconds ?? source.idle_timeout_seconds;
    const now = this.#now();
    const id = newId("sbx", 10);
    const metadata = { ...parseObject(source.metadata_json), ...(input.metadata ?? {}) };
    const row: SandboxRow = {
      id,
      tenant_id: tenant.id,
      template_id: source.template_id,
      name: input.name ?? null,
      state: "creating",
      machine_id: null,
      network_id: null,
      worker: null,
      metadata_json: JSON.stringify(metadata),
      egress_json: source.egress_json,
      ttl_seconds: ttl,
      idle_timeout_seconds: idle,
      cpus: source.cpus,
      memory_mib: source.memory_mib,
      disk_gib: source.disk_gib,
      created_at: now,
      last_active_at: now,
      expires_at: now + ttl * 1000,
      running_since: null,
      hibernated_at: null,
      deleting_at: null,
      deleted_at: null,
      error: null,
      warm_claimed: 0,
      forked_from_checkpoint_id: checkpoint.id,
      billed_until: now,
      bill_vcpu_seconds: 0,
      bill_memory_gib_seconds: 0,
      bill_disk_gib_seconds: 0,
    };
    this.#checkQuotaAndInsert(tenant, row);
    this.audit(tenant.id, "sandbox.forking", id, { source_sandbox_id: sourceId, checkpoint_id: checkpoint.id, point_id: checkpoint.point_id });

    let machineId: string | undefined;
    let network: Network | undefined;
    let copiedDiskId: string | undefined;
    try {
      // Hold the checkpoint lock while the point is read and its boot disk copied, so a concurrent checkpoint delete waits.
      const resume = await this.#mutex.with(`ckp:${checkpoint.id}`, async () => {
        const checkpointNow = this.db.getCheckpoint(checkpoint.id);
        if (checkpointNow === undefined || checkpointNow.deleted_at !== null) {
          throw notFound("checkpoint_not_found", `checkpoint ${checkpoint.id} was deleted`, { checkpoint: checkpoint.id });
        }
        const point = await this.client.point.get(asPoint(checkpointNow.point_id));
        if (point.kind !== "oci") throw new Error("checkpoint point is not an OCI point");
        return this.client.image.point(point, { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      });
      copiedDiskId = resume.disk;

      network = await this.client.network.create({
        name: `herd-${id}`,
        labels: labelsFor({ kind: "sandbox-network", sandbox: id, tenant: tenant.id, template: row.template_id }),
      });
      this.db.updateSandbox(id, { network_id: network.id, forked_from_checkpoint_id: checkpoint.id });

      const placed = await this.client.machine.create({
        name: `herd-${id}`,
        from: resume,
        devices: [this.client.machine.device.net({ name: "main", network: network.id, egress: parseEgressJson(row.egress_json) })],
        labels: labelsFor({ kind: "sandbox", template: row.template_id, sandbox: id, tenant: tenant.id }),
      });
      machineId = placed.id;
      copiedDiskId = undefined;
      let machine: Machine = placed;
      if (machine.phase !== "running") {
        machine = await this.client.machine.until(placed, "running", { signal: AbortSignal.timeout(this.#waitTimeoutMs) });
      }
      if (machine.phase !== "running") throw new Error(`forked machine is ${machine.phase}, not running`);

      const done = this.#now();
      this.db.updateSandbox(id, {
        state: "running",
        machine_id: machine.id,
        worker: machine.on === "" ? null : machine.on,
        running_since: done,
        billed_until: done,
        last_active_at: done,
        error: null,
      });
      this.inc("sandbox.fork");
      this.audit(tenant.id, "sandbox.forked", id, {
        source_sandbox_id: sourceId,
        checkpoint_id: checkpoint.id,
        point_id: checkpoint.point_id,
        machine_id: machine.id,
        network_id: network.id,
        worker: machine.on,
      });
      return this.sandboxPublic(this.db.getSandbox(id)!);
    } catch (error) {
      const mapped = mapVirtaxError(error);
      if (copiedDiskId !== undefined) {
        try {
          await this.client.disk.remove(asDisk(copiedDiskId));
        } catch (diskError) {
          if (!isMissing(diskError)) this.logger.warn("could not remove copied disk after failed fork", { disk: copiedDiskId, error: errorMessage(diskError) });
        }
      }
      if (machineId !== undefined) {
        try {
          await this.destroyMachine(machineId);
        } catch (cleanupError) {
          this.logger.warn("could not destroy machine after failed fork", { machine: machineId, error: errorMessage(cleanupError) });
        }
      }
      if (network !== undefined) {
        try {
          await this.destroyNetwork(network.id);
        } catch (cleanupError) {
          this.logger.warn("could not remove network after failed fork", { network: network.id, error: errorMessage(cleanupError) });
        }
      }
      this.db.updateSandbox(id, { state: "failed", error: mapped.message, machine_id: null, network_id: null, worker: null, billed_until: this.#now() });
      this.audit(tenant.id, "sandbox.failed", id, { error: mapped.message, phase: "fork", checkpoint_id: checkpoint.id });
      this.inc("sandbox.failed");
      throw mapped;
    }
  }

  // ── cluster helpers ────────────────────────────────────────────────────────────────────────────────────────

  /** Stop and remove a machine and all of its disks. Returns false when the cluster no longer has it. */
  async destroyMachine(machineId: string): Promise<boolean> {
    let machine: Machine;
    try {
      machine = await this.client.machine.get(asMachine(machineId));
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (machine.phase !== "stopped" && machine.phase !== "hibernated") {
      try {
        const arrival = await this.client.machine.stop(asMachine(machineId), { wait: true, signal: AbortSignal.timeout(this.#waitTimeoutMs) });
        if ("calledOff" in arrival) throw new Error(`stop called off: ${arrival.why}`);
      } catch (error) {
        if (isMissing(error)) return false;
        // It may have reached stopped between the read and the stop; confirm before giving up.
        const after = await this.client.machine.get(asMachine(machineId)).catch((readError) => {
          if (isMissing(readError)) return undefined;
          throw readError;
        });
        if (after === undefined) return false;
        if (after.phase !== "stopped" && after.phase !== "hibernated") throw error;
      }
    }
    try {
      await this.client.machine.remove(asMachine(machineId), { disks: "all" });
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    return true;
  }

  async destroyNetwork(networkId: string): Promise<boolean> {
    try {
      await this.client.network.remove(asNetwork(networkId));
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  // ── reconciliation & lifecycle tick ────────────────────────────────────────────────────────────────────────

  /**
   * Make the cluster and the database agree. Safe to run at startup, periodically, and after a crash:
   *   1. finish interrupted deletes, fail interrupted template builds
   *   2. mark sandboxes whose machine vanished as failed
   *   3. retire stale warm machines and claimed warm machines with no sandbox
   *   4. remove every herd-labelled machine or network the database does not know
   *   5. top up warm pools
   */
  async reconcile(initial = false): Promise<ReconcileReport> {
    const started = this.#now();
    const report: ReconcileReport = {
      at: started,
      duration_ms: 0,
      orphan_machines: 0,
      orphan_networks: 0,
      orphan_disks: 0,
      failed_sandboxes: 0,
      retired_warm: 0,
      promoted_warm: 0,
      warm_created: 0,
      deleted_templates: 0,
      synced_sandboxes: 0,
      errors: [],
    };
    this.#lastReconcileAttemptAt = started;

    // 1. Interrupted template operations.
    for (const template of this.db.listAllTemplates()) {
      if (template.state === "deleting") {
        try {
          await this.finishDeleteTemplate(template);
          report.deleted_templates += 1;
        } catch (error) {
          report.errors.push(`template ${template.id}: ${errorMessage(error)}`);
        }
      } else if (template.state === "building") {
        await this.failTemplate(template.id, "template build was interrupted by a restart");
        report.errors.push(`template ${template.id}: build interrupted`);
      }
    }

    // 2. Interrupted sandbox deletes.
    for (const row of this.db.listAllSandboxes()) {
      if (row.state === "deleting") {
        await this.#mutex.with(`sbx:${row.id}`, async () => {
          try {
            await this.#deleteSandboxUnlocked(row, "reconcile");
            report.synced_sandboxes += 1;
          } catch (error) {
            report.errors.push(`sandbox ${row.id}: ${errorMessage(error)}`);
          }
        });
      } else if (row.state === "creating" && initial) {
        // A create that never committed before the restart left a row in creating.
        await this.#mutex.with(`sbx:${row.id}`, async () => {
          await this.#markSandboxFailed(this.db.getSandbox(row.id) ?? row, "sandbox creation was interrupted by a restart", report);
        });
      }
    }

    // 3. Warm rows that are clearly done: retiring/failed, or claimed by a sandbox that no longer exists.
    for (const warm of this.db.listWarm()) {
      const activeStates = new Set<string>(ACTIVE_STATES);
      const parent = warm.sandbox_id === null ? undefined : this.db.getSandbox(warm.sandbox_id);
      const claimedByActive = parent !== undefined && activeStates.has(parent.state);
      const shouldRetire =
        warm.state === "retiring" ||
        warm.state === "failed" ||
        (warm.state === "claimed" && !claimedByActive) ||
        (warm.state === "warming" && warm.machine_id === null && (initial || started - warm.created_at > this.#waitTimeoutMs * 2));
      if (shouldRetire) {
        try {
          await this.retireWarm(warm, true);
          report.retired_warm += 1;
        } catch (error) {
          report.errors.push(`warm ${warm.id}: ${errorMessage(error)}`);
        }
      }
    }

    // Read what the cluster has.
    let machines: Machine[];
    let networks: Network[];
    try {
      [machines, networks] = await Promise.all([
        this.client.machine.list({ labels: { [LABEL.managed]: "true" } }),
        this.client.network.list({ labels: { [LABEL.managed]: "true" } }),
      ]);
    } catch (error) {
      report.errors.push(`cluster list failed: ${errorMessage(error)}`);
      report.duration_ms = this.#now() - started;
      this.#lastReconcileReport = report;
      throw mapVirtaxError(error);
    }
    const machineMap = new Map<string, Machine>(machines.map((machine) => [machine.id as string, machine]));

    // 4. Sandboxes whose machine disappeared (or stopped unexpectedly) become failed.
    for (const row of this.db.listAllSandboxes()) {
      if (!(ACTIVE_STATES as readonly string[]).includes(row.state)) continue;
      if (row.state === "creating") continue;
      const machine = row.machine_id === null ? undefined : machineMap.get(row.machine_id);
      if (machine === undefined) {
        await this.#mutex.with(`sbx:${row.id}`, async () => {
          await this.#markSandboxFailed(this.db.getSandbox(row.id) ?? row, "sandbox machine is missing from the cluster", report);
        });
        report.failed_sandboxes += 1;
        continue;
      }
      if (machine.phase === "stopped") {
        await this.#mutex.with(`sbx:${row.id}`, async () => {
          await this.#markSandboxFailed(this.db.getSandbox(row.id) ?? row, "sandbox machine stopped unexpectedly", report, true);
        });
        report.failed_sandboxes += 1;
        continue;
      }
      // Sync a phase or worker that changed outside the API (for example a move or an operator action).
      const expectedState = machine.phase; // "running" | "paused" | "hibernated" (stopped handled above)
      if (expectedState !== row.state || (machine.phase === "hibernated" ? null : machine.on) !== row.worker) {
        this.db.updateSandbox(row.id, {
          state: expectedState,
          worker: machine.phase === "hibernated" || machine.on === "" ? null : machine.on,
        });
        report.synced_sandboxes += 1;
      }
    }

    // 5. Warm machines that should be running but are not. On startup, a row left in `warming` with a machine ID
    //    means the process died between Machine.Create and marking it ready: promote it if it is healthy and the
    //    pool still wants it, otherwise retire it. During periodic reconciles an active spawn owns that row, so only
    //    `ready` rows are checked here.
    for (const warm of this.db.listWarm()) {
      if (warm.machine_id === null) continue;
      if (warm.state !== "ready" && warm.state !== "warming") continue;
      if (warm.state === "warming" && !initial) continue;
      const machine = machineMap.get(warm.machine_id);
      if (machine === undefined || machine.phase !== "running") {
        try {
          await this.retireWarm(warm, true);
          report.retired_warm += 1;
          machineMap.delete(warm.machine_id);
        } catch (error) {
          report.errors.push(`warm ${warm.id}: ${errorMessage(error)}`);
        }
        continue;
      }
      if (warm.state === "warming") {
        const template = this.db.getTemplate(warm.template_id);
        const counts = template === undefined ? undefined : this.db.warmCounts(template.id);
        if (template === undefined || template.state !== "ready" || template.point_id === null || counts === undefined || counts.ready >= template.warm_pool) {
          try {
            await this.retireWarm(warm, true);
            report.retired_warm += 1;
            machineMap.delete(warm.machine_id);
          } catch (error) {
            report.errors.push(`warm ${warm.id}: ${errorMessage(error)}`);
          }
          continue;
        }
        this.db.updateWarm(warm.id, { state: "ready", ready_at: started });
        this.audit(warm.tenant_id, "warm.promoted", warm.id, { template_id: warm.template_id, machine_id: warm.machine_id });
        this.inc("warm.promoted");
        report.promoted_warm += 1;
      }
    }

    // 6. Compute what the database expects and remove everything else that is herd-labelled.
    const activeSandboxes = this.db.listAllSandboxes().filter((row) => (ACTIVE_STATES as readonly string[]).includes(row.state));
    const activeIds = new Map(activeSandboxes.map((row) => [row.id, row]));
    const expectedMachines = new Set<string>();
    for (const row of activeSandboxes) if (row.machine_id !== null) expectedMachines.add(row.machine_id);
    const expectedNetworks = new Set<string>();
    for (const row of activeSandboxes) if (row.network_id !== null) expectedNetworks.add(row.network_id);
    for (const warm of this.db.listWarm()) {
      if (warm.machine_id === null) continue;
      if (warm.state === "ready" || warm.state === "warming") expectedMachines.add(warm.machine_id);
      if (warm.state === "claimed" && warm.sandbox_id !== null && activeIds.has(warm.sandbox_id)) expectedMachines.add(warm.machine_id);
    }

    for (const machine of machines) {
      if (expectedMachines.has(machine.id)) continue;
      if (!machineMap.has(machine.id)) continue;
      try {
        const removed = await this.destroyMachine(machine.id);
        if (!removed) continue;
        report.orphan_machines += 1;
        this.inc("reconcile.orphan_machine");
        this.audit(null, "reconcile.orphan_machine", machine.id, { labels: machine.labels ?? {}, name: machine.name ?? null });
        this.logger.warn("removed orphan machine", { machine: machine.id, name: machine.name, labels: machine.labels });
      } catch (error) {
        report.errors.push(`orphan machine ${machine.id}: ${errorMessage(error)}`);
      }
    }
    for (const network of networks) {
      if (expectedNetworks.has(network.id)) continue;
      try {
        const removed = await this.destroyNetwork(network.id);
        if (!removed) continue;
        report.orphan_networks += 1;
        this.inc("reconcile.orphan_network");
        this.audit(null, "reconcile.orphan_network", network.id, { labels: network.labels ?? {}, name: network.name ?? null });
        this.logger.warn("removed orphan network", { network: network.id, name: network.name });
      } catch (error) {
        report.errors.push(`orphan network ${network.id}: ${errorMessage(error)}`);
      }
    }

    // 7. Top up warm pools for every ready template.
    for (const template of this.db.listAllTemplates()) {
      if (template.state !== "ready" || template.warm_pool <= 0) continue;
      try {
        const filled = await this.ensureWarmPool(template);
        report.warm_created += filled.created;
      } catch (error) {
        report.errors.push(`warm pool ${template.id}: ${errorMessage(error)}`);
      }
    }

    report.duration_ms = this.#now() - started;
    this.#lastReconcileAt = this.#now();
    this.#lastReconcileReport = report;
    this.#reconciled = true;
    this.inc("reconcile.runs");
    this.audit(null, "reconcile.completed", null, { ...report, errors: report.errors.length });
    return report;
  }

  /** Caller holds sbx:<id>. Destroys whatever is left and records the sandbox as failed. */
  async #markSandboxFailed(row: SandboxRow, why: string, report?: ReconcileReport, machineMayExist = false): Promise<void> {
    if (row.state === "deleted") return;
    if (row.state !== "deleting" && row.state !== "failed") this.settleMeterUnlocked(row, this.#now());
    if (machineMayExist && row.machine_id !== null) {
      try {
        await this.destroyMachine(row.machine_id);
      } catch (error) {
        report?.errors.push(`sandbox ${row.id}: could not destroy stopped machine: ${errorMessage(error)}`);
      }
    }
    if (row.network_id !== null) {
      try {
        await this.destroyNetwork(row.network_id);
      } catch (error) {
        report?.errors.push(`sandbox ${row.id}: could not remove network: ${errorMessage(error)}`);
      }
    }
    this.db.deleteWarmForSandbox(row.id);
    this.db.updateSandbox(row.id, {
      state: "failed",
      error: why,
      worker: null,
      network_id: null,
      machine_id: machineMayExist ? null : row.machine_id,
      billed_until: this.#now(),
    });
    this.audit(row.tenant_id, "sandbox.failed", row.id, { error: why, phase: "reconcile" });
    this.inc("sandbox.failed");
  }

  /** One lifecycle pass: bill usage, expire TTLs, hibernate idle sandboxes, refill warm pools, reconcile periodically. */
  tick(): Promise<TickReport> {
    if (this.#tickInFlight !== undefined) return this.#tickInFlight;
    const run = this.#doTick().finally(() => {
      this.#tickInFlight = undefined;
    });
    this.#tickInFlight = run;
    return run;
  }

  async #doTick(): Promise<TickReport> {
    const at = this.#now();
    this.#lastTickAt = at;
    const report: TickReport = {
      at,
      metered: 0,
      expired: 0,
      idle_hibernated: 0,
      deleting_retried: 0,
      warm_targets: 0,
      errors: [],
    };

    // Bill every active sandbox up to "now" under its own lock.
    report.metered = await this.meterAllLocked(at);

    // Finish deletions that failed part-way last time.
    for (const row of this.db.listAllSandboxes()) {
      if (row.state !== "deleting") continue;
      await this.#mutex.with(`sbx:${row.id}`, async () => {
        const current = this.db.getSandbox(row.id);
        if (current === undefined || current.state !== "deleting") return;
        try {
          await this.#deleteSandboxUnlocked(current, "reconcile");
          report.deleting_retried += 1;
        } catch (error) {
          report.errors.push(`delete ${row.id}: ${errorMessage(error)}`);
        }
      });
    }

    // TTL expiry.
    for (const candidate of this.db.listAllSandboxes()) {
      if (candidate.expires_at === null || candidate.expires_at > at) continue;
      if (candidate.state !== "running" && candidate.state !== "paused" && candidate.state !== "hibernated") continue;
      await this.#mutex.with(`sbx:${candidate.id}`, async () => {
        const row = this.db.getSandbox(candidate.id);
        if (row === undefined || row.expires_at === null || row.expires_at > at) return;
        if (row.state !== "running" && row.state !== "paused" && row.state !== "hibernated") return;
        try {
          await this.#deleteSandboxUnlocked(row, "ttl");
          report.expired += 1;
        } catch (error) {
          report.errors.push(`expire ${row.id}: ${errorMessage(error)}`);
        }
      });
    }

    // Idle auto-hibernation.
    for (const candidate of this.db.listAllSandboxes()) {
      if (candidate.idle_timeout_seconds <= 0) continue;
      if (candidate.state !== "running" && candidate.state !== "paused") continue;
      if (at - candidate.last_active_at < candidate.idle_timeout_seconds * 1000) continue;
      await this.#mutex.with(`sbx:${candidate.id}`, async () => {
        const row = this.db.getSandbox(candidate.id);
        if (row === undefined || row.idle_timeout_seconds <= 0) return;
        if (row.state !== "running" && row.state !== "paused") return;
        if (at - row.last_active_at < row.idle_timeout_seconds * 1000) return;
        try {
          await this.#hibernateUnlocked(row, "idle");
          report.idle_hibernated += 1;
        } catch (error) {
          report.errors.push(`idle hibernate ${row.id}: ${errorMessage(error)}`);
        }
      });
    }

    // Refill warm pools.
    for (const template of this.db.listAllTemplates()) {
      if (template.state !== "ready" || template.warm_pool <= 0) continue;
      report.warm_targets += 1;
      try {
        const result = await this.ensureWarmPool(template);
        if (result.created > 0) this.logger.debug("warm pool refilled", { template: template.id, created: result.created });
      } catch (error) {
        report.errors.push(`warm pool ${template.id}: ${errorMessage(error)}`);
      }
    }

    // Periodic or startup reconciliation.
    const due = this.#reconciled
      ? at - this.#lastReconcileAt >= this.#reconcileEveryMs
      : at - this.#lastReconcileAttemptAt >= Math.min(this.#reconcileEveryMs, 5_000);
    if (due) {
      try {
        report.reconcile = await this.reconcile(false);
        report.errors.push(...report.reconcile.errors);
      } catch (error) {
        report.errors.push(`reconcile: ${errorMessage(error)}`);
      }
    }

    for (const error of report.errors) this.logger.warn("tick step failed", { error });
    this.inc("tick.runs");
    return report;
  }

  startScheduler(intervalMs: number, reconcileEveryMs?: number): void {
    if (reconcileEveryMs !== undefined) {
      // Kept for clarity: callers configure reconcile frequency on the engine itself; this parameter is unused.
    }
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error) => this.logger.error("lifecycle tick crashed", { error: errorMessage(error) }));
    }, intervalMs);
    this.#timer.unref?.();
  }

  stopScheduler(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  // ── views ──────────────────────────────────────────────────────────────────────────────────────────────────

  overview(tenant: TenantRow): Promise<Overview> {
    const cluster = this.clusterInfo().catch(() => null);
    const snapshot = this.db.quotaSnapshot(tenant.id);
    return cluster.then((info) => ({
      tenant: this.tenantPublic(tenant),
      cluster: info,
      templates: this.listTemplates(tenant.id),
      sandboxes: this.listSandboxes(tenant.id, { limit: 100 }),
      usage: this.usage(tenant.id),
      activity: this.db.listAudit(tenant.id, 30).map(({ id, action, subject, detail, created_at }) => ({ id, action, subject, detail, created_at })),
      quota: {
        sandboxes: { used: snapshot.sandboxes, limit: tenant.max_sandboxes },
        vcpus: { used: snapshot.vcpus, limit: tenant.max_vcpus },
        memory_mib: { used: snapshot.memory_mib, limit: tenant.max_memory_mib },
      },
    }));
  }

  activity(tenantId: string, limit = 50): Array<{ id: number; action: string; subject: string | null; detail: Record<string, unknown>; created_at: number }> {
    return this.db.listAudit(tenantId, Math.min(Math.max(limit, 1), 200));
  }

  // ── Prometheus metrics ─────────────────────────────────────────────────────────────────────────────────────

  renderMetrics(): string {
    const lines: string[] = [];
    const metric = (name: string, help: string, type: "counter" | "gauge", samples: Array<{ labels?: Record<string, string>; value: number }>) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      for (const sample of samples) {
        const labels = sample.labels === undefined || Object.keys(sample.labels).length === 0
          ? ""
          : `{${Object.entries(sample.labels).map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
        lines.push(`${name}${labels} ${sample.value}`);
      }
    };

    const stateRows = this.db.listAllSandboxes();
    const byState = new Map<string, number>();
    for (const row of stateRows) byState.set(row.state, (byState.get(row.state) ?? 0) + 1);
    const activeCounts = { creating: 0, running: 0, paused: 0, hibernated: 0 };
    for (const row of stateRows) {
      if (row.state in activeCounts) activeCounts[row.state as keyof typeof activeCounts] += 1;
    }
    metric("herd_sandboxes", "Sandboxes by lifecycle state.", "gauge", [
      { labels: { state: "creating" }, value: activeCounts.creating },
      { labels: { state: "running" }, value: activeCounts.running },
      { labels: { state: "paused" }, value: activeCounts.paused },
      { labels: { state: "hibernated" }, value: activeCounts.hibernated },
      { labels: { state: "failed" }, value: byState.get("failed") ?? 0 },
    ]);

    const templates = this.db.listAllTemplates();
    const templateStates = new Map<string, number>();
    for (const template of templates) templateStates.set(template.state, (templateStates.get(template.state) ?? 0) + 1);
    metric("herd_templates", "Templates by state.", "gauge", ["ready", "building", "deleting", "failed"].map((state) => ({ labels: { state }, value: templateStates.get(state) ?? 0 })));

    const warmCounts = this.db.warmCountsAll();
    const warmSamples: Array<{ labels?: Record<string, string>; value: number }> = [];
    for (const template of templates) {
      const counts = warmCounts.get(template.id);
      if (counts === undefined) continue;
      for (const state of ["ready", "warming", "claimed", "retiring", "failed"] as const) {
        warmSamples.push({ labels: { template: template.name, state }, value: counts[state] });
      }
    }
    metric("herd_warm_machines", "Warm pool machines by template and state.", "gauge", warmSamples);

    const usageRows = this.db.usageByTenantAll();
    metric("herd_usage_vcpu_seconds", "Metered vCPU seconds by tenant.", "counter", usageRows.map((row) => ({ labels: { tenant: row.tenant_id }, value: round(row.vcpu_seconds, 3) })));
    metric("herd_usage_memory_gib_seconds", "Metered memory GiB seconds by tenant.", "counter", usageRows.map((row) => ({ labels: { tenant: row.tenant_id }, value: round(row.memory_gib_seconds, 3) })));
    metric("herd_usage_disk_gib_seconds", "Metered disk GiB seconds by tenant.", "counter", usageRows.map((row) => ({ labels: { tenant: row.tenant_id }, value: round(row.disk_gib_seconds, 3) })));

    const operations = new Set<string>([
      ...this.#counters.keys(),
      "template.ready",
      "template.failed",
      "warm.ready",
      "warm.failed",
      "sandbox.create.warm",
      "sandbox.create.cold",
      "sandbox.exec",
      "sandbox.checkpoint",
      "sandbox.fork",
      "sandbox.hibernated",
      "sandbox.idle_hibernated",
      "sandbox.woke",
      "sandbox.deleted",
      "sandbox.expired",
      "sandbox.failed",
      "reconcile.orphan_machine",
      "reconcile.orphan_network",
    ]);
    metric("herd_operations_total", "Control-plane operations since process start.", "counter", [...operations].sort().map((operation) => ({ labels: { operation }, value: this.counter(operation) })));

    if (this.#clusterCache !== undefined) {
      metric("herd_cluster_workers", "Workers known to the cluster.", "gauge", [{ value: this.#clusterCache.totals.workers }]);
      metric("herd_cluster_machines", "Machines known to the cluster.", "gauge", [{ value: this.#clusterCache.totals.machines }]);
      metric("herd_cluster_memory_bytes", "Cluster memory capacity and use.", "gauge", [
        { labels: { kind: "total" }, value: this.#clusterCache.totals.memory },
        { labels: { kind: "in_use" }, value: this.#clusterCache.totals.memory_used },
      ]);
      metric("herd_cluster_pool_bytes", "Cluster storage pool capacity and use.", "gauge", [
        { labels: { kind: "total" }, value: this.#clusterCache.totals.pool },
        { labels: { kind: "used" }, value: this.#clusterCache.totals.pool_used },
      ]);
    }
    metric("herd_ready", "1 when startup reconciliation succeeded, else 0.", "gauge", [{ value: this.#reconciled ? 1 : 0 }]);
    metric("herd_last_tick_timestamp_seconds", "Unix time of the last completed lifecycle tick.", "gauge", [{ value: Math.floor(this.#lastTickAt / 1000) }]);
    return `${lines.join("\n")}\n`;
  }

  lastReconcileReport(): ReconcileReport | undefined {
    return this.#lastReconcileReport;
  }

  get reconciled(): boolean {
    return this.#reconciled;
  }
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function isMissing(error: unknown): boolean {
  return failed(error, "missing");
}

// Re-export the error mapper so HTTP routes and the engine share one translation table.
export { mapVirtaxError };
