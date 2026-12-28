import type { Egress } from "virtax";

export type TemplateState = "building" | "ready" | "deleting" | "failed";
export type SandboxState = "creating" | "running" | "paused" | "hibernated" | "deleting" | "deleted" | "failed";
export type WarmState = "warming" | "ready" | "claimed" | "retiring" | "failed";
export type SetupCommand = readonly string[];

export interface TenantRow {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  max_sandboxes: number;
  max_vcpus: number;
  max_memory_mib: number;
  max_ttl_seconds: number;
  created_at: number;
}

export interface TenantPublic {
  id: string;
  name: string;
  key_prefix: string;
  quotas: TenantQuotas;
  created_at: number;
}

export interface TenantQuotas {
  max_sandboxes: number;
  max_vcpus: number;
  max_memory_mib: number;
  max_ttl_seconds: number;
}

export interface TemplateRow {
  id: string;
  tenant_id: string;
  name: string;
  image: string;
  command_json: string | null;
  args_json: string;
  setup_json: string;
  vcpus: number;
  memory_mib: number;
  disk_gib: number;
  warm_pool: number;
  pin: number;
  egress_json: string;
  state: TemplateState;
  point_id: string | null;
  source_machine_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface WarmCounts {
  target: number;
  ready: number;
  warming: number;
  claimed: number;
  retiring: number;
  failed: number;
}

export interface TemplatePublic {
  id: string;
  name: string;
  image: string;
  command: string[] | null;
  args: string[];
  setup: string[][];
  vcpus: number;
  memory_mib: number;
  disk_gib: number;
  warm_pool: number;
  warm: WarmCounts;
  pin: boolean;
  egress: Egress;
  state: TemplateState;
  point_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface SandboxRow {
  id: string;
  tenant_id: string;
  template_id: string;
  name: string | null;
  state: SandboxState;
  machine_id: string | null;
  network_id: string | null;
  worker: string | null;
  metadata_json: string;
  egress_json: string;
  ttl_seconds: number;
  idle_timeout_seconds: number;
  cpus: number;
  memory_mib: number;
  disk_gib: number;
  created_at: number;
  last_active_at: number;
  expires_at: number | null;
  running_since: number | null;
  hibernated_at: number | null;
  deleting_at: number | null;
  deleted_at: number | null;
  error: string | null;
  warm_claimed: number;
  forked_from_checkpoint_id: string | null;
  billed_until: number;
  bill_vcpu_seconds: number;
  bill_memory_gib_seconds: number;
  bill_disk_gib_seconds: number;
}

export interface SandboxPublic {
  id: string;
  name: string | null;
  tenant_id: string;
  template_id: string;
  state: SandboxState;
  machine_id: string | null;
  network_id: string | null;
  worker: string | null;
  cpus: number;
  memory_mib: number;
  disk_gib: number;
  metadata: Record<string, string>;
  egress: Egress;
  ttl_seconds: number;
  idle_timeout_seconds: number;
  warm_claimed: boolean;
  forked_from_checkpoint_id: string | null;
  created_at: number;
  last_active_at: number;
  expires_at: number | null;
  running_since: number | null;
  hibernated_at: number | null;
  deleted_at: number | null;
  error: string | null;
}

export interface WarmMachineRow {
  id: string;
  template_id: string;
  tenant_id: string;
  machine_id: string | null;
  state: WarmState;
  sandbox_id: string | null;
  created_at: number;
  ready_at: number | null;
  claimed_at: number | null;
}

export interface CheckpointRow {
  id: string;
  tenant_id: string;
  sandbox_id: string;
  template_id: string;
  point_id: string;
  name: string | null;
  pinned: number;
  created_at: number;
  deleted_at: number | null;
}

export interface CheckpointPublic {
  id: string;
  sandbox_id: string;
  template_id: string;
  point_id: string;
  name: string | null;
  pinned: boolean;
  created_at: number;
}

export interface UsageSummary {
  tenant_id: string;
  sandboxes: number;
  active_sandboxes: number;
  vcpu_seconds: number;
  memory_gib_seconds: number;
  disk_gib_seconds: number;
  by_template: Record<string, { sandboxes: number; vcpu_seconds: number; memory_gib_seconds: number; disk_gib_seconds: number }>;
  by_sandbox: Array<{
    sandbox_id: string;
    template_id: string;
    state: SandboxState;
    vcpu_seconds: number;
    memory_gib_seconds: number;
    disk_gib_seconds: number;
  }>;
}

export interface ClusterInfo {
  build: string;
  leader: string | null;
  totals: {
    workers: number;
    machines: number;
    cpus: number;
    memory: number;
    memory_used: number;
    pool: number;
    pool_used: number;
  };
  nodes: Array<{ name: string; kind: string; health: string | null; membership: string | null; cpus: number | null; memory_total: number | null; memory_in_use: number | null; overcommit: number | "disabled" | null }>;
  fetched_at: number;
  stale: boolean;
}

export interface TemplateCreateInput {
  name: string;
  image: string;
  command?: string[];
  args?: string[];
  setup?: string[][];
  vcpus?: number;
  memory_mib?: number;
  warm_pool?: number;
  pin?: boolean;
  egress?: Egress;
}

export interface SandboxCreateInput {
  template: string;
  name?: string;
  ttl_seconds?: number;
  idle_timeout_seconds?: number;
  metadata?: Record<string, string>;
  egress?: Egress;
}

export interface SandboxForkInput {
  checkpoint_id?: string;
  name?: string;
  ttl_seconds?: number;
  idle_timeout_seconds?: number;
  metadata?: Record<string, string>;
}
