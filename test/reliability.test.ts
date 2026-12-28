import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, id } from "virtax";
import { control, type FakeRan } from "virtax/testing";
import { LABEL } from "../src/engine.ts";
import { killMachine, startHarness, waitFor, type Harness } from "./helpers.ts";

const TEMPLATE = {
  name: "py",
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

async function machineExists(h: Harness, machineId: string): Promise<boolean> {
  try {
    await h.client.machine.get(id.machine(machineId));
    return true;
  } catch (error) {
    if (failed(error, "missing")) return false;
    throw error;
  }
}

async function networkExists(h: Harness, networkId: string): Promise<boolean> {
  try {
    await h.client.network.get(id.network(networkId));
    return true;
  } catch (error) {
    if (failed(error, "missing")) return false;
    throw error;
  }
}

async function createOrphanMachine(h: Harness, name = "orphan"): Promise<string> {
  const image = await h.client.image.oci("python:3.12-slim");
  const orphan = await h.client.machine.create({
    name,
    from: image,
    command: ["sleep"],
    args: ["infinity"],
    labels: { [LABEL.managed]: "true", [LABEL.kind]: "warm", "herd.test": "orphan" },
  });
  return orphan.id;
}

test("reconcile removes orphans, leaves unmanaged machines alone, retires dead warm machines and refills the pool", async () => {
  await withHarness({}, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: TEMPLATE })).body.template;
    const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: template.id } })).body.sandbox;
    await waitFor(async () => (await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 1);

    // A herd-labelled machine and network the database has never heard of, plus one machine that is not ours.
    const orphanMachine = await createOrphanMachine(h);
    const orphanNetwork = (await h.client.network.create({ name: "orphan-net", labels: { [LABEL.managed]: "true", [LABEL.kind]: "sandbox-network" } })).id;
    const unmanaged = await h.client.machine.create({
      name: "someone-elses-vm",
      from: await h.client.image.oci("python:3.12-slim"),
      command: ["sleep"],
      args: ["infinity"],
    });

    // One of the warm machines vanishes behind Herd's back.
    const readyWarms = h.app.engine.db.listWarm(template.id).filter((warm) => warm.state === "ready");
    assert.equal(readyWarms.length, 1);
    const deadWarmMachine = readyWarms[0]!.machine_id!;
    await killMachine(h.client, deadWarmMachine);

    const report = (await h.admin("POST", "/v1/admin/reconcile")).body;
    assert.equal(report.orphan_machines, 1, JSON.stringify(report));
    assert.equal(report.orphan_networks, 1);
    assert.equal(report.retired_warm, 1);
    assert.equal(report.failed_sandboxes, 0);
    assert.equal(report.warm_created, 1);
    assert.deepEqual(report.errors, []);

    assert.equal(await machineExists(h, orphanMachine), false);
    assert.equal(await networkExists(h, orphanNetwork), false);
    assert.equal(await machineExists(h, unmanaged.id), true, "machines without herd.managed=true are never touched");
    assert.equal(await machineExists(h, sandbox.machine_id), true);
    assert.equal(await machineExists(h, deadWarmMachine), false);

    const after = (await h.call("GET", `/v1/templates/${template.id}`)).body.template;
    assert.equal(after.warm.ready, 1, "the pool is whole again");
    const newWarm = h.app.engine.db.listWarm(template.id).filter((warm) => warm.state === "ready");
    assert.equal(newWarm.length, 1);
    assert.notEqual(newWarm[0]!.machine_id, deadWarmMachine);

    // A second reconcile is a no-op.
    const second = (await h.admin("POST", "/v1/admin/reconcile")).body;
    assert.equal(second.orphan_machines, 0);
    assert.equal(second.orphan_networks, 0);
    assert.equal(second.retired_warm, 0);
    assert.equal(second.warm_created, 0);
    assert.equal(await machineExists(h, unmanaged.id), true);
    assert.equal(await machineExists(h, sandbox.machine_id), true);

    // A row left in `warming` with a running machine means a crash between Machine.Create and marking ready.
    // Startup reconciliation promotes it; it can then be claimed like any other warm machine.
    const warmRow = h.app.engine.db.listWarm(template.id).find((warm) => warm.state === "ready")!;
    h.app.engine.db.updateWarm(warmRow.id, { state: "warming", ready_at: null });
    const recovery = await h.app.engine.reconcile(true);
    assert.equal(recovery.promoted_warm, 1, JSON.stringify(recovery));
    assert.equal(recovery.retired_warm, 0);
    assert.equal(h.app.engine.db.getWarm(warmRow.id)!.state, "ready");
    assert.equal((await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready, 1);

    // Clean up the unmanaged machine ourselves.
    await killMachine(h.client, unmanaged.id);
  });
});

test("a sandbox whose machine disappears becomes failed and its network is cleaned up; neighbors keep working", async () => {
  await withHarness({}, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, warm_pool: 2 } })).body.template;
    const first = (await h.call("POST", "/v1/sandboxes", { body: { template: template.id, name: "doomed" } })).body.sandbox;
    const second = (await h.call("POST", "/v1/sandboxes", { body: { template: template.id, name: "healthy" } })).body.sandbox;
    await waitFor(async () => (await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 2);

    await killMachine(h.client, first.machine_id);
    const report = (await h.admin("POST", "/v1/admin/reconcile")).body;
    assert.equal(report.failed_sandboxes, 1, JSON.stringify(report));
    assert.equal(report.orphan_machines, 0);
    assert.equal(report.orphan_networks, 0, "the failed sandbox's network is removed inline, not left as an orphan");
    assert.equal(report.warm_created >= 0, true);

    const failedSandbox = (await h.call("GET", `/v1/sandboxes/${first.id}`)).body.sandbox;
    assert.equal(failedSandbox.state, "failed");
    assert.match(failedSandbox.error, /missing from the cluster/);
    assert.equal(failedSandbox.network_id, null);
    assert.equal(await networkExists(h, first.network_id), false);

    const execFailed = await h.call("POST", `/v1/sandboxes/${first.id}/exec`, { body: { command: ["echo", "no"] } });
    assert.equal(execFailed.status, 409);
    assert.equal(execFailed.body.error.code, "sandbox_failed");

    // The neighbor is untouched and still runs commands.
    const healthy = (await h.call("GET", `/v1/sandboxes/${second.id}`)).body.sandbox;
    assert.equal(healthy.state, "running");
    const exec = await h.call("POST", `/v1/sandboxes/${second.id}/exec`, { body: { command: ["echo", "still here"] } });
    assert.equal(exec.status, 200, exec.text);
    assert.equal(exec.body.exit_code, 0);
    assert.equal(await machineExists(h, second.machine_id), true);
    await waitFor(async () => (await h.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 2);

    // A failed sandbox frees quota and can be deleted.
    const deleted = await h.call("DELETE", `/v1/sandboxes/${first.id}`);
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.body.sandbox.state, "deleted");
    assert.equal(h.app.engine.db.countSandboxes((await h.call("GET", "/v1/me")).body.id, ["failed"]), 0);
  });
});

test("a sandbox whose machine stopped unexpectedly is failed and its removed resources are cleaned up", async () => {
  await withHarness({}, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, warm_pool: 0 } })).body.template;
    const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: template.id } })).body.sandbox;
    await h.client.machine.stop(id.machine(sandbox.machine_id), { wait: true });
    const report = (await h.admin("POST", "/v1/admin/reconcile")).body;
    assert.equal(report.failed_sandboxes, 1, JSON.stringify(report));
    assert.equal(await machineExists(h, sandbox.machine_id), false);
    assert.equal(await networkExists(h, sandbox.network_id), false);
    const after = (await h.call("GET", `/v1/sandboxes/${sandbox.id}`)).body.sandbox;
    assert.equal(after.state, "failed");
    assert.match(after.error, /stopped unexpectedly/);
    assert.equal(after.machine_id, null);
  });
});

test("restart recovery finishes interrupted deletes, removes orphans, and keeps live sandboxes, checkpoints and the warm pool", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "herd-restart-"));
  const ctl = await control({
    exec: (exec): FakeRan => ({ output: `sim:${exec.command.join(" ")}\n`, code: 0 }),
  });
  let h2: Harness | undefined;
  try {
    const h1 = await startHarness({ existingControl: ctl, ownsControl: false, dataDir, keepDataDir: true });
    const template = (await h1.call("POST", "/v1/templates", { body: TEMPLATE })).body.template;
    const keeper = (await h1.call("POST", "/v1/sandboxes", { body: { template: template.id, name: "keeper" } })).body.sandbox;
    const interrupted = (await h1.call("POST", "/v1/sandboxes", { body: { template: template.id, name: "interrupted" } })).body.sandbox;
    await waitFor(async () => (await h1.call("GET", `/v1/templates/${template.id}`)).body.template.warm.ready === 1);
    const checkpoint = (await h1.call("POST", `/v1/sandboxes/${keeper.id}/checkpoints`, { body: { name: "keep-me" } })).body.checkpoint;
    await h1.call("PUT", `/v1/sandboxes/${keeper.id}/files?path=${encodeURIComponent("/workspace/state.txt")}`, { raw: "survives restart" });

    // An orphan created before the crash.
    const orphan = await createOrphanMachine(h1, "pre-crash-orphan");

    // Simulate a crash in the middle of deleting "interrupted": the row says deleting, its resources still exist.
    const engineDb = h1.app.engine.db;
    engineDb.updateSandbox(interrupted.id, { state: "deleting", deleting_at: Date.now() });
    // Simulate a crash while retiring a warm machine.
    const readyWarm = engineDb.listWarm(template.id).find((warm) => warm.state === "ready")!;
    engineDb.updateWarm(readyWarm.id, { state: "retiring" });
    const retiringMachine = readyWarm.machine_id!;
    // A template build that never finished.
    engineDb.insertTemplate({
      id: "tpl_interrupted_build",
      tenant_id: (await h1.call("GET", "/v1/me")).body.id,
      name: "half-baked",
      image: "python:3.12-slim",
      command_json: JSON.stringify(["sleep"]),
      args_json: JSON.stringify(["infinity"]),
      setup_json: "[]",
      vcpus: 1,
      memory_mib: 512,
      disk_gib: 1,
      warm_pool: 1,
      pin: 1,
      egress_json: "false",
      state: "building",
      point_id: null,
      source_machine_id: null,
      error: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    const tenantId = (await h1.call("GET", "/v1/me")).body.id;
    await h1.close(); // process "crashes": server, client and database close; the fake cluster keeps running.

    // The previous process left its stale 'creating' guard behind; verify the DB really is mid-flight before restart.
    h2 = await startHarness({ existingControl: ctl, ownsControl: false, dataDir, keepDataDir: true });
    const report = h2.app.engine.lastReconcileReport()!;
    assert.ok(report, "startup ran reconcile");
    assert.equal(report.orphan_machines, 1, JSON.stringify(report));
    assert.equal(report.deleted_templates, 0, "the interrupted build is failed, not deleted");
    assert.equal(report.retired_warm, 1);
    assert.ok(report.warm_created >= 1);

    // Live sandbox survived, keeps its resources and data, and can still run commands.
    const kept = (await h2.call("GET", `/v1/sandboxes/${keeper.id}`)).body.sandbox;
    assert.equal(kept.state, "running");
    assert.equal(kept.machine_id, keeper.machine_id);
    assert.equal(kept.network_id, keeper.network_id);
    assert.equal((await h2.call("GET", `/v1/sandboxes/${keeper.id}/files?path=${encodeURIComponent("/workspace/state.txt")}`)).text, "survives restart");
    const exec = await h2.call("POST", `/v1/sandboxes/${keeper.id}/exec`, { body: { command: ["echo", "after-restart"] } });
    assert.equal(exec.status, 200, exec.text);
    assert.equal(exec.body.stdout, "sim:echo after-restart\n");

    // Checkpoint and its point survived.
    const checkpoints = (await h2.call("GET", `/v1/sandboxes/${keeper.id}/checkpoints`)).body.checkpoints;
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].id, checkpoint.id);
    assert.equal((await h2.client.point.get(id.point(checkpoint.point_id))).ready, true);

    // Interrupted deletion was finished.
    const finished = (await h2.call("GET", `/v1/sandboxes/${interrupted.id}`)).body.sandbox;
    assert.equal(finished.state, "deleted");
    assert.equal(await machineExists(h2, interrupted.machine_id), false);
    assert.equal(await networkExists(h2, interrupted.network_id), false);

    // Orphan and retiring warm machine are gone; the pool is refilled with a fresh machine.
    assert.equal(await machineExists(h2, orphan), false);
    assert.equal(await machineExists(h2, retiringMachine), false);
    const templateAfter = (await h2.call("GET", `/v1/templates/${template.id}`)).body.template;
    assert.equal(templateAfter.warm.ready, 1);
    const warmAfter = h2.app.engine.db.listWarm(template.id).filter((warm) => warm.state === "ready");
    assert.equal(warmAfter.length, 1);
    assert.notEqual(warmAfter[0]!.machine_id, retiringMachine);

    // A building template was failed, not left in limbo.
    const failedTemplate = (await h2.call("GET", "/v1/templates/half-baked")).body.template;
    assert.equal(failedTemplate.state, "failed");
    assert.match(failedTemplate.error, /interrupted/);
    assert.equal((await h2.call("DELETE", "/v1/templates/half-baked")).status, 200);

    // Database still has one tenant and usage history survived.
    const me = (await h2.call("GET", "/v1/me")).body;
    assert.equal(me.id, tenantId);
    assert.equal(h2.app.bootstrap, undefined);
    const usage = (await h2.call("GET", "/v1/usage")).body;
    assert.equal(usage.sandboxes, 2, "usage history includes deleted sandboxes");
    assert.equal(usage.by_template[template.id].sandboxes, 2);

    // A second clean restart is quiet.
    await h2.close();
    h2 = await startHarness({ existingControl: ctl, ownsControl: false, dataDir, keepDataDir: true });
    const cleanReport = h2.app.engine.lastReconcileReport()!;
    assert.equal(cleanReport.orphan_machines, 0);
    assert.equal(cleanReport.orphan_networks, 0);
    assert.equal(cleanReport.failed_sandboxes, 0);
    assert.equal(cleanReport.retired_warm, 0);
    assert.equal(cleanReport.warm_created, 0);
    assert.deepEqual(cleanReport.errors, []);
    assert.equal((await h2.call("GET", `/v1/sandboxes/${keeper.id}`)).body.sandbox.state, "running");
  } finally {
    if (h2 !== undefined) await h2.close().catch(() => {});
    await ctl.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
