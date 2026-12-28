import test from "node:test";
import assert from "node:assert/strict";
import { failed, id } from "virtax";
import { startHarness, waitFor, type Harness } from "./helpers.ts";

const TEMPLATE = {
  name: "metered",
  image: "python:3.12-slim",
  command: ["sleep"],
  args: ["infinity"],
  vcpus: 2,
  memory_mib: 1024,
  warm_pool: 1,
  pin: true,
  egress: false,
};

async function withHarness<T>(options: Parameters<typeof startHarness>[0], fn: (h: Harness) => Promise<T>): Promise<T> {
  const h = await startHarness(options);
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

async function gone(h: Harness, kind: "machine" | "network", resourceId: string): Promise<boolean> {
  try {
    if (kind === "machine") await h.client.machine.get(id.machine(resourceId));
    else await h.client.network.get(id.network(resourceId));
    return false;
  } catch (error) {
    if (failed(error, "missing")) return true;
    throw error;
  }
}

test("metering bills vCPU and memory only while they are used, and disk until deletion", async () => {
  let clock = 1_700_000_000_000;
  await withHarness({ now: () => clock }, async (h) => {
    await h.call("POST", "/v1/templates", { body: TEMPLATE });
    const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: "metered", idle_timeout_seconds: 0 } })).body.sandbox;
    assert.equal(h.app.engine.getSandbox((await h.call("GET", "/v1/me")).body.id, sandbox.id).state, "running");
    const tenantId = sandbox.tenant_id;

    const usage = async () => (await h.call("GET", "/v1/usage")).body;
    let current = await usage();
    assert.equal(current.vcpu_seconds, 0);
    assert.equal(current.memory_gib_seconds, 0);
    assert.equal(current.disk_gib_seconds, 0);

    // 10 s running: 2 vCPU × 10 s, 1 GiB × 10 s, 1 GiB disk × 10 s.
    clock += 10_000;
    let report = await h.app.engine.tick();
    assert.equal(report.metered, 1);
    current = await usage();
    assert.equal(current.vcpu_seconds, 20);
    assert.equal(current.memory_gib_seconds, 10);
    assert.equal(current.disk_gib_seconds, 10);

    // Hibernate after 5 more seconds: those 5 s are billed as running before the phase changes.
    clock += 5_000;
    const hibernated = await h.call("POST", `/v1/sandboxes/${sandbox.id}/hibernate`);
    assert.equal(hibernated.status, 200, hibernated.text);
    current = await usage();
    assert.equal(current.vcpu_seconds, 30);
    assert.equal(current.memory_gib_seconds, 15);
    assert.equal(current.disk_gib_seconds, 15);

    // 10 s hibernated: disk only.
    clock += 10_000;
    await h.app.engine.tick();
    current = await usage();
    assert.equal(current.vcpu_seconds, 30);
    assert.equal(current.memory_gib_seconds, 15);
    assert.equal(current.disk_gib_seconds, 25);

    // Hibernated for 10 more seconds, then woken: settling on wake bills the disk time since the last tick.
    clock += 10_000;
    const woken = await h.call("POST", `/v1/sandboxes/${sandbox.id}/wake`);
    assert.equal(woken.status, 200, woken.text);
    current = await usage();
    assert.equal(current.vcpu_seconds, 30);
    assert.equal(current.memory_gib_seconds, 15);
    assert.equal(current.disk_gib_seconds, 35);

    // 10 s running, then pause: +20 vCPU·s, +10 GiB·s memory, +10 GiB·s disk.
    clock += 10_000;
    const paused = await h.call("POST", `/v1/sandboxes/${sandbox.id}/pause`);
    assert.equal(paused.status, 200, paused.text);
    current = await usage();
    assert.equal(current.vcpu_seconds, 50);
    assert.equal(current.memory_gib_seconds, 25);
    assert.equal(current.disk_gib_seconds, 45);

    // 10 s paused: memory and disk are held, vCPU is free.
    clock += 10_000;
    await h.app.engine.tick();
    current = await usage();
    assert.equal(current.vcpu_seconds, 50);
    assert.equal(current.memory_gib_seconds, 35);
    assert.equal(current.disk_gib_seconds, 55);

    // 5 s more paused, then resume: settling bills memory + disk, no vCPU.
    clock += 5_000;
    const resumed = await h.call("POST", `/v1/sandboxes/${sandbox.id}/resume`);
    assert.equal(resumed.status, 200, resumed.text);
    current = await usage();
    assert.equal(current.vcpu_seconds, 50);
    assert.equal(current.memory_gib_seconds, 40);
    assert.equal(current.disk_gib_seconds, 60);

    // 5 s running, then delete: final partial interval is billed before resources go away.
    clock += 5_000;
    const deleted = await h.call("DELETE", `/v1/sandboxes/${sandbox.id}`);
    assert.equal(deleted.status, 200, deleted.text);
    current = await usage();
    assert.equal(current.vcpu_seconds, 60);
    assert.equal(current.memory_gib_seconds, 45);
    assert.equal(current.disk_gib_seconds, 65);
    assert.equal(current.by_sandbox.length, 1);
    assert.equal(current.by_sandbox[0].state, "deleted");
    assert.equal(current.by_template[sandbox.template_id].vcpu_seconds, 60);

    // A deleted sandbox never accrues more usage.
    clock += 100_000;
    report = await h.app.engine.tick();
    assert.equal(report.metered, 0);
    current = await usage();
    assert.equal(current.vcpu_seconds, 60);
    assert.equal(current.memory_gib_seconds, 45);
    assert.equal(current.disk_gib_seconds, 65);
    assert.equal(current.sandboxes, 1);
    assert.equal(current.active_sandboxes, 0);

    // Prometheus exposes the meter too.
    const metrics = (await h.call("GET", "/metrics")).text;
    assert.match(metrics, new RegExp(`herd_usage_vcpu_seconds\\{tenant="${tenantId}"\\} 60`));
    assert.match(metrics, new RegExp(`herd_usage_memory_gib_seconds\\{tenant="${tenantId}"\\} 45`));
    assert.match(metrics, new RegExp(`herd_usage_disk_gib_seconds\\{tenant="${tenantId}"\\} 65`));
    assert.match(metrics, /herd_sandboxes\{state="running"\} 0/);
  });
});

test("idle sandboxes hibernate, activity resets the idle clock, and TTL deletes them with their resources", async () => {
  let clock = 1_700_000_000_000;
  await withHarness({ now: () => clock }, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: TEMPLATE })).body.template;
    const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: "metered", idle_timeout_seconds: 30, ttl_seconds: 300 } })).body.sandbox;
    assert.equal(sandbox.warm_claimed, true);
    const tenantId = sandbox.tenant_id;
    await waitFor(async () => (await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 1);

    // 29 s idle: not yet.
    clock += 29_000;
    let report = await h.app.engine.tick();
    assert.equal(report.idle_hibernated, 0);
    assert.equal(report.expired, 0);
    assert.equal(h.app.engine.getSandbox(tenantId, sandbox.id).state, "running");

    // 31 s idle: hibernated.
    clock += 2_000;
    report = await h.app.engine.tick();
    assert.equal(report.idle_hibernated, 1);
    let current = h.app.engine.getSandbox(tenantId, sandbox.id);
    assert.equal(current.state, "hibernated");
    assert.equal(current.worker, null);
    assert.equal(current.hibernated_at, clock);
    assert.equal((await h.client.machine.get(id.machine(sandbox.machine_id))).phase, "hibernated");
    const hibernateAudit = h.app.engine.activity(tenantId, 10).find((event) => event.action === "sandbox.hibernated");
    assert.equal(hibernateAudit?.detail.reason, "idle");

    // A command auto-wakes it and counts as activity; it lands on a new worker.
    const exec = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, { body: { command: ["echo", "awake"] } });
    assert.equal(exec.status, 200, exec.text);
    assert.equal(exec.body.woke, true);
    current = h.app.engine.getSandbox(tenantId, sandbox.id);
    assert.equal(current.state, "running");
    assert.equal(current.worker, "worker-2");
    assert.equal(current.last_active_at, clock);

    // 29 s after that command: still running; 31 s after it: hibernated again.
    clock += 29_000;
    report = await h.app.engine.tick();
    assert.equal(report.idle_hibernated, 0);
    clock += 2_000;
    report = await h.app.engine.tick();
    assert.equal(report.idle_hibernated, 1);
    assert.equal(h.app.engine.getSandbox(tenantId, sandbox.id).state, "hibernated");

    // A second sandbox with no idle timeout expires by TTL alone.
    await waitFor(async () => (await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 1);
    const second = (await h.call("POST", "/v1/sandboxes", { body: { template: "metered", idle_timeout_seconds: 0, ttl_seconds: 60 } })).body.sandbox;
    const secondCreated = clock;
    assert.equal(h.app.engine.getSandbox(tenantId, second.id).state, "running");

    // At t = second-creation+59.999 s nothing expires; the first sandbox's 300 s TTL is still in the future.
    clock = secondCreated + 59_999;
    report = await h.app.engine.tick();
    assert.equal(report.expired, 0);
    assert.equal(h.app.engine.getSandbox(tenantId, second.id).state, "running");

    // One millisecond later the second sandbox expires: machine, disks and network are removed.
    clock = secondCreated + 60_000;
    report = await h.app.engine.tick();
    assert.equal(report.expired, 1, JSON.stringify(report));
    const expired = h.app.engine.getSandbox(tenantId, second.id);
    assert.equal(expired.state, "deleted");
    assert.equal(expired.deleted_at, clock);
    assert.equal(await gone(h, "machine", second.machine_id), true);
    assert.equal(await gone(h, "network", second.network_id), true);
    assert.equal(h.app.engine.activity(tenantId, 10).some((event) => event.action === "sandbox.expired" && event.subject === second.id), true);

    // The first sandbox (hibernated) is still there until its own 300 s TTL, then it expires too.
    assert.equal(h.app.engine.getSandbox(tenantId, sandbox.id).state, "hibernated");
    clock = sandbox.created_at + 300_000;
    report = await h.app.engine.tick();
    assert.equal(report.expired, 1, JSON.stringify(report));
    assert.equal(h.app.engine.getSandbox(tenantId, sandbox.id).state, "deleted");
    assert.equal(await gone(h, "machine", sandbox.machine_id), true);
    assert.equal(await gone(h, "network", sandbox.network_id), true);

    // No sandbox machines or networks remain; only the warm pool machine for the template.
    const managedMachines = await h.client.machine.list({ labels: { "herd.managed": "true" } });
    assert.equal(managedMachines.length, 1);
    assert.equal(managedMachines[0]!.labels?.["herd.kind"], "warm");
    assert.equal((await h.client.network.list({ labels: { "herd.managed": "true" } })).length, 0);

    // Deleted rows remain queryable for history, excluded by default.
    assert.equal((await h.call("GET", "/v1/sandboxes")).body.sandboxes.length, 0);
    assert.equal((await h.call("GET", "/v1/sandboxes?include_deleted=true")).body.sandboxes.length, 2);
    assert.equal((await h.call("GET", "/v1/me")).body.usage.sandboxes, 0, "quota is free again");
  });
});

test("a tick finishes deletions that were left half-done", async () => {
  let clock = 1_700_000_000_000;
  await withHarness({ now: () => clock }, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, warm_pool: 0 } })).body.template;
    const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: template.id, idle_timeout_seconds: 0 } })).body.sandbox;
    // Simulate a process that marked the row deleting and then died before calling Virtax.
    h.app.engine.db.updateSandbox(sandbox.id, { state: "deleting", deleting_at: clock });
    clock += 5_000;
    const report = await h.app.engine.tick();
    assert.equal(report.deleting_retried, 1);
    assert.equal(report.errors.length, 0);
    const after = h.app.engine.getSandbox(sandbox.tenant_id, sandbox.id);
    assert.equal(after.state, "deleted");
    assert.equal(await gone(h, "machine", sandbox.machine_id), true);
    assert.equal(await gone(h, "network", sandbox.network_id), true);
    // Billing covers the time while it was actually still around (creating→deleting at t0, deleted at t0+5s).
    const usage = (await h.call("GET", "/v1/usage")).body;
    assert.equal(usage.disk_gib_seconds, 5);
    // A second tick has nothing left to retry.
    const again = await h.app.engine.tick();
    assert.equal(again.deleting_retried, 0);
  });
});
