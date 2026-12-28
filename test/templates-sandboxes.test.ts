import test from "node:test";
import assert from "node:assert/strict";
import { failed, id, type OciMachine, type OciPoint } from "virtax";
import type { FakeExec } from "virtax/testing";
import { startHarness, waitFor, type Harness } from "./helpers.ts";

async function withHarness<T>(options: Parameters<typeof startHarness>[0], fn: (h: Harness) => Promise<T>): Promise<T> {
  const h = await startHarness(options);
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

const TEMPLATE = {
  name: "python-agent",
  image: "python:3.12-slim",
  command: ["sleep"],
  args: ["infinity"],
  vcpus: 2,
  memory_mib: 1024,
  warm_pool: 2,
  pin: true,
  setup: [["python3", "-c", "print('baking')"]],
  egress: false,
};

test("health, auth, tenant bootstrap and error envelopes", async () => {
  await withHarness({}, async (h) => {
    const health = await h.call("GET", "/healthz", { key: null });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.service, "herd");

    const ready = await h.call("GET", "/readyz", { key: null });
    assert.equal(ready.status, 200);
    assert.equal(ready.body.ready, true);
    assert.equal(ready.body.build, "fake");

    const noKey = await h.call("GET", "/v1/me", { key: null });
    assert.equal(noKey.status, 401);
    assert.equal(noKey.body.error.code, "unauthorized");
    assert.match(noKey.headers.get("www-authenticate") ?? "", /Bearer/);

    const badKey = await h.call("GET", "/v1/me", { key: "hrd_not_a_real_key" });
    assert.equal(badKey.status, 401);

    const me = await h.call("GET", "/v1/me", { headers: { "x-api-key": h.key }, key: null });
    assert.equal(me.status, 200);
    assert.equal(me.body.name, "default");
    assert.deepEqual(me.body.quotas, { max_sandboxes: 20, max_vcpus: 32, max_memory_mib: 32768, max_ttl_seconds: 86400 });
    assert.equal(me.body.usage.sandboxes, 0);

    const badJson = await h.call("POST", "/v1/sandboxes", { raw: "{not json", headers: { "content-type": "application/json" } });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, "invalid_json");

    const missing = await h.call("GET", "/v1/nope");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "not_found");

    const noAdmin = await h.call("POST", "/v1/admin/reconcile", { key: h.key });
    assert.equal(noAdmin.status, 403);
    assert.equal(noAdmin.body.error.code, "admin_required");

    const metrics = await h.call("GET", "/metrics", { key: null });
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get("content-type") ?? "", /text\/plain/);
    assert.match(metrics.text, /herd_sandboxes\{state="running"\} 0/);
    assert.match(metrics.text, /herd_ready 1/);
  });
});

test("building a template bakes, captures, pins and warms machines without networks", async () => {
  const setupCalls: FakeExec[] = [];
  await withHarness(
    {
      exec: (exec) => {
        setupCalls.push(exec);
        return { output: "setup ok\n", code: 0 };
      },
    },
    async (h) => {
      const started = Date.now();
      const created = await h.call("POST", "/v1/templates", { body: TEMPLATE });
      assert.equal(created.status, 201, created.text);
      const template = created.body.template;
      assert.equal(template.name, "python-agent");
      assert.equal(template.state, "ready");
      assert.equal(template.disk_gib, 1);
      assert.equal(template.pin, true);
      assert.equal(template.warm.target, 2);
      assert.equal(template.warm.ready, 2);
      assert.equal(template.warm.warming, 0);
      assert.equal(template.egress, false);
      assert.match(template.point_id, /^pnt_/);
      assert.ok(Date.now() - started < 5_000);

      // Setup command ran once on the bake machine, whose labels mark it as a template-owned resource.
      assert.equal(setupCalls.length, 1);
      assert.deepEqual(setupCalls[0]!.command, ["python3", "-c", "print('baking')"]);

      // The point is ready and pinned on every worker; the bake machine is gone.
      const point = (await h.client.point.get(id.point(template.point_id))) as OciPoint;
      assert.equal(point.kind, "oci");
      assert.equal(point.ready, true);
      assert.ok(point.pinned !== undefined, "template point is pinned");
      assert.equal(point.pinned!.workers, 2);
      assert.deepEqual(point.pinned!.on.slice().sort(), ["worker-1", "worker-2"]);

      const managed = await h.client.machine.list({ labels: { "herd.managed": "true" } });
      assert.equal(managed.length, 2, "only the two warm machines remain: " + managed.map((m) => m.name).join(", "));
      for (const machine of managed) {
        assert.equal(machine.labels?.["herd.kind"], "warm");
        assert.equal(machine.labels?.["herd.template"], template.id);
        assert.equal(machine.phase, "running");
        assert.equal(machine.devices.some((device) => device.kind === "net"), false, "warm machines have no network until claimed");
        assert.equal(machine.labels?.["herd.kind"], "warm");
      }

      const list = await h.call("GET", "/v1/templates");
      assert.equal(list.status, 200);
      assert.equal(list.body.templates.length, 1);
      assert.equal(list.body.templates[0].warm.ready, 2);

      const byName = await h.call("GET", "/v1/templates/python-agent");
      assert.equal(byName.status, 200);
      assert.equal(byName.body.template.id, template.id);

      const dup = await h.call("POST", "/v1/templates", { body: TEMPLATE });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.error.code, "template_name_taken");

      const invalid = await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, name: "bad", warm_pool: -1 } });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.code, "validation_error");

      const zeroWarm = await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, name: "cold-only", warm_pool: 0 } });
      assert.equal(zeroWarm.status, 201, zeroWarm.text);
      assert.equal(zeroWarm.body.template.warm.ready, 0);
    },
  );
});

test("failed setup marks a template failed, removes its bake machine and returns the setup output", async () => {
  await withHarness(
    {
      exec: () => ({ output: "partial\n", errors: "ModuleNotFoundError: no module named 'torch'\n", code: 1 }),
    },
    async (h) => {
      const failedBuild = await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, name: "broken", warm_pool: 1 } });
      assert.equal(failedBuild.status, 422);
      assert.equal(failedBuild.body.error.code, "template_setup_failed");
      assert.equal(failedBuild.body.error.details.index, 0);
      assert.equal(failedBuild.body.error.details.exit_code, 1);
      assert.match(failedBuild.body.error.details.stderr, /ModuleNotFoundError/);

      const list = await h.call("GET", "/v1/templates");
      assert.equal(list.body.templates.length, 1);
      assert.equal(list.body.templates[0].state, "failed");
      assert.match(list.body.templates[0].error, /setup command 0 exited with code 1/);
      assert.equal(list.body.templates[0].warm.ready, 0);

      // Nothing was left behind in the cluster.
      assert.equal((await h.client.machine.list({ labels: { "herd.managed": "true" } })).length, 0);
      assert.equal((await h.client.point.list({ labels: { "herd.managed": "true" } })).length, 0);

      // A failed template can be deleted and its name reused.
      const removed = await h.call("DELETE", "/v1/templates/broken");
      assert.equal(removed.status, 200);
      assert.equal(removed.body.deleted, list.body.templates[0].id);
    },
  );
});

test("creating sandboxes claims warm machines, hotplugs private networks, then falls back to cold clones", async () => {
  await withHarness({}, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: TEMPLATE })).body.template;
    const coldTemplate = (await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, name: "cold-only", warm_pool: 0 } })).body.template;

    const egress = [
      { action: "allow", to: "203.0.113.0/24", protocol: "tcp", ports: [443, { from: 8000, to: 8080 }] },
      { action: "deny", to: "0.0.0.0/0" },
    ];
    const first = await h.call("POST", "/v1/sandboxes", {
      body: { template: "python-agent", name: "first", ttl_seconds: 120, idle_timeout_seconds: 60, egress, metadata: { team: "agents", task: "42" } },
    });
    assert.equal(first.status, 201, first.text);
    const s1 = first.body.sandbox;
    assert.equal(s1.state, "running");
    assert.equal(s1.warm_claimed, true, "first sandbox should come from the warm pool");
    assert.equal(s1.name, "first");
    assert.equal(s1.cpus, 2);
    assert.equal(s1.memory_mib, 1024);
    assert.equal(s1.ttl_seconds, 120);
    assert.equal(s1.idle_timeout_seconds, 60);
    assert.deepEqual(s1.metadata, { team: "agents", task: "42" });
    assert.deepEqual(s1.egress, egress);
    assert.equal(s1.worker, "worker-1");
    assert.ok(s1.machine_id && s1.network_id);

    // The warm machine was claimed, given its own network with the sandbox's egress, and relabelled.
    const machine1 = (await h.client.machine.get(id.machine(s1.machine_id))) as OciMachine;
    assert.equal(machine1.labels?.["herd.kind"], "sandbox");
    assert.equal(machine1.labels?.["herd.sandbox"], s1.id);
    assert.equal(machine1.name, `herd-${s1.id}`);
    const net1 = machine1.devices.find((device) => device.kind === "net");
    assert.ok(net1 && net1.kind === "net");
    assert.equal(net1.name, "main");
    assert.equal(net1.network, s1.network_id);
    assert.deepEqual(net1.egress, egress);
    const network1 = await h.client.network.get(id.network(s1.network_id));
    assert.equal(network1.name, `herd-${s1.id}`);
    assert.equal(network1.labels?.["herd.sandbox"], s1.id);

    // The second sandbox takes the other warm machine, and gets a different network.
    const second = await h.call("POST", "/v1/sandboxes", { body: { template: template.id } });
    assert.equal(second.status, 201);
    const s2 = second.body.sandbox;
    assert.equal(s2.warm_claimed, true);
    assert.notEqual(s2.machine_id, s1.machine_id);
    assert.notEqual(s2.network_id, s1.network_id);
    assert.deepEqual(s2.egress, false, "template default egress is inherited");

    // A template with no warm pool always pays for a boot from its pinned template point.
    const third = await h.call("POST", "/v1/sandboxes", { body: { template: coldTemplate.id, name: "cold" } });
    assert.equal(third.status, 201, third.text);
    const s3 = third.body.sandbox;
    assert.equal(s3.warm_claimed, false);
    assert.equal(s3.template_id, coldTemplate.id);
    assert.equal(s3.state, "running");
    assert.notEqual(s3.machine_id, s2.machine_id);
    assert.equal((await h.client.machine.get(id.machine(s3.machine_id))).labels?.["herd.kind"], "sandbox");

    // Refill happens in the background after a claim; give it a moment and the pool is back at two.
    await waitFor(async () => (await h.call("GET", "/v1/templates/" + template.id)).body.template.warm.ready === 2, 3_000);
    const after = (await h.call("GET", "/v1/templates/" + template.id)).body.template;
    assert.equal(after.warm.ready, 2);
    assert.equal(after.warm.claimed, 2);

    // All three sandboxes are on three different private networks, each containing exactly one machine.
    const sandboxes = (await h.call("GET", "/v1/sandboxes")).body.sandboxes;
    assert.equal(sandboxes.length, 3);
    assert.equal(new Set(sandboxes.map((s: any) => s.network_id)).size, 3);
    for (const sandbox of sandboxes) {
      const members = await h.client.network.members(id.network(sandbox.network_id));
      assert.deepEqual(members.map((member) => member.machine), [sandbox.machine_id]);
    }

    // Template deletion is refused while sandboxes exist.
    const blocked = await h.call("DELETE", "/v1/templates/" + template.id);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "template_in_use");
    assert.equal(blocked.body.error.details.sandboxes.length, 2);

    // Delete the sandboxes: machines, disks and networks go; template deletion then succeeds.
    for (const sandbox of sandboxes) {
      const removed = await h.call("DELETE", "/v1/sandboxes/" + sandbox.id);
      assert.equal(removed.status, 200, removed.text);
      assert.equal(removed.body.sandbox.state, "deleted");
      assert.equal(await h.client.machine.get(id.machine(sandbox.machine_id)).then(() => true, (error) => failed(error, "missing") ? false : Promise.reject(error)), false);
      assert.equal(await h.client.network.get(id.network(sandbox.network_id)).then(() => true, (error) => failed(error, "missing") ? false : Promise.reject(error)), false);
    }
    const allGone = await h.client.machine.list({ labels: { "herd.managed": "true" } });
    assert.equal(allGone.length, 2, "only the two refreshed warm machines remain");
    assert.ok(allGone.every((machine) => machine.labels?.["herd.kind"] === "warm"));

    const deletedTemplate = await h.call("DELETE", "/v1/templates/" + template.id);
    assert.equal(deletedTemplate.status, 200, deletedTemplate.text);
    const deletedCold = await h.call("DELETE", "/v1/templates/" + coldTemplate.id);
    assert.equal(deletedCold.status, 200, deletedCold.text);
    assert.equal((await h.call("GET", "/v1/templates")).body.templates.length, 0);
    assert.equal((await h.client.machine.list({ labels: { "herd.managed": "true" } })).length, 0);
    assert.equal((await h.client.network.list({ labels: { "herd.managed": "true" } })).length, 0);
    assert.equal((await h.client.point.list({ labels: { "herd.managed": "true" } })).length, 0);
    // The template call's idempotency key or history does not keep the point alive.
    await assert.rejects(h.client.point.get(id.point(template.point_id)), (error) => failed(error, "missing"));
  });
});

test("exec, files, pause/resume and automatic wake on activity", async () => {
  const seen: FakeExec[] = [];
  await withHarness(
    {
      exec: (exec) => {
        seen.push(exec);
        if (exec.command[0] === "fail") return { output: "before\n", errors: "boom\n", code: 7 };
        return { output: `ran:${exec.command.join(" ")}\ncwd=${exec.cwd ?? ""}\nenv=${exec.env.HERD_TEST ?? ""}\n`, code: 0 };
      },
    },
    async (h) => {
      await h.call("POST", "/v1/templates", { body: TEMPLATE });
      const sandbox = (await h.call("POST", "/v1/sandboxes", { body: { template: "python-agent" } })).body.sandbox;

      const exec = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, {
        body: { command: ["echo", "hello"], cwd: "/workspace", env: { HERD_TEST: "yes" }, timeout_seconds: 9 },
      });
      assert.equal(exec.status, 200, exec.text);
      assert.equal(exec.body.exit_code, 0);
      assert.equal(exec.body.woke, false);
      assert.match(exec.body.stdout, /^ran:echo hello\ncwd=\/workspace\nenv=yes\n$/);
      assert.equal(exec.body.stderr, "");
      assert.equal(seen.at(-1)!.machine, sandbox.machine_id);
      assert.deepEqual(seen.at(-1)!.command, ["echo", "hello"]);
      assert.equal(seen.at(-1)!.cwd, "/workspace");
      assert.equal(seen.at(-1)!.env.HERD_TEST, "yes");

      const failing = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, { body: { command: ["fail"] } });
      assert.equal(failing.status, 200, "non-zero exit codes are command results, not API failures");
      assert.equal(failing.body.exit_code, 7);
      assert.equal(failing.body.stdout, "before\n");
      assert.equal(failing.body.stderr, "boom\n");

      const badCommand = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, { body: { command: [] } });
      assert.equal(badCommand.status, 400);

      // Files round-trip byte-for-byte.
      const binary = Uint8Array.from({ length: 4096 }, (_, index) => index % 256);
      const written = await h.call("PUT", `/v1/sandboxes/${sandbox.id}/files?path=${encodeURIComponent("/workspace/data/model.bin")}&mode=0600`, { raw: binary });
      assert.equal(written.status, 200, written.text);
      assert.equal(written.body.bytes, 4096);
      assert.equal(written.body.mode, 0o600);
      const read = await h.call("GET", `/v1/sandboxes/${sandbox.id}/files?path=${encodeURIComponent("/workspace/data/model.bin")}`);
      assert.equal(read.status, 200);
      assert.deepEqual(read.bytes, binary);
      assert.equal(h.app.engine.db.listAudit(h.app.engine.db.getTenantByName("default")!.id, 20).some((event) => event.action === "sandbox.file_written"), true);

      const missingFile = await h.call("GET", `/v1/sandboxes/${sandbox.id}/files?path=${encodeURIComponent("/workspace/nope")}`);
      assert.equal(missingFile.status, 404);
      assert.equal(missingFile.body.error.code, "file_not_found");
      const relative = await h.call("GET", `/v1/sandboxes/${sandbox.id}/files?path=relative.txt`);
      assert.equal(relative.status, 400);
      const tooBig = new Uint8Array(4 * 1024 * 1024 + 1);
      const tooBigResult = await h.call("PUT", `/v1/sandboxes/${sandbox.id}/files?path=${encodeURIComponent("/workspace/big")}`, { raw: tooBig });
      assert.equal(tooBigResult.status, 413);

      // Pause holds memory; exec is refused until resumed.
      const paused = await h.call("POST", `/v1/sandboxes/${sandbox.id}/pause`);
      assert.equal(paused.status, 200, paused.text);
      assert.equal(paused.body.sandbox.state, "paused");
      const refused = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, { body: { command: ["echo", "no"] } });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error.code, "sandbox_not_running");
      const resumed = await h.call("POST", `/v1/sandboxes/${sandbox.id}/resume`);
      assert.equal(resumed.body.sandbox.state, "running");

      // Hibernate frees the worker; re-issuing hibernate is a no-op. The next exec wakes it on a new worker.
      const hibernated = await h.call("POST", `/v1/sandboxes/${sandbox.id}/hibernate`);
      assert.equal(hibernated.status, 200);
      assert.equal(hibernated.body.sandbox.state, "hibernated");
      assert.equal(hibernated.body.sandbox.worker, null);
      const again = await h.call("POST", `/v1/sandboxes/${sandbox.id}/hibernate`);
      assert.equal(again.status, 200);
      assert.equal(again.body.sandbox.state, "hibernated");
      assert.equal((await h.client.machine.get(id.machine(sandbox.machine_id))).phase, "hibernated");

      const woken = await h.call("POST", `/v1/sandboxes/${sandbox.id}/exec`, { body: { command: ["echo", "after-sleep"] } });
      assert.equal(woken.status, 200, woken.text);
      assert.equal(woken.body.woke, true);
      assert.match(woken.body.stdout, /after-sleep/);
      const afterWake = (await h.call("GET", `/v1/sandboxes/${sandbox.id}`)).body.sandbox;
      assert.equal(afterWake.state, "running");
      assert.equal(afterWake.worker, "worker-2", "fake Virtax places a woken machine on worker-2");
      assert.equal(afterWake.hibernated_at, null);

      const wakeRunning = await h.call("POST", `/v1/sandboxes/${sandbox.id}/wake`);
      assert.equal(wakeRunning.status, 200);
      assert.equal(wakeRunning.body.sandbox.state, "running");

      // Reading a file also wakes a hibernated sandbox.
      await h.call("POST", `/v1/sandboxes/${sandbox.id}/hibernate`);
      const file = await h.call("GET", `/v1/sandboxes/${sandbox.id}/files?path=${encodeURIComponent("/workspace/data/model.bin")}`);
      assert.equal(file.status, 200, file.text);
      assert.equal((await h.call("GET", `/v1/sandboxes/${sandbox.id}`)).body.sandbox.state, "running");
    },
  );
});

test("checkpoints capture pinned points; forks get a fresh machine, network and inherited limits", async () => {
  await withHarness({}, async (h) => {
    const template = (await h.call("POST", "/v1/templates", { body: TEMPLATE })).body.template;
    const source = (
      await h.call("POST", "/v1/sandboxes", {
        body: {
          template: "python-agent",
          name: "source",
          ttl_seconds: 300,
          idle_timeout_seconds: 120,
          metadata: { run: "a" },
          egress: [{ action: "allow", to: "203.0.113.7/32", protocol: "tcp", ports: [443] }],
        },
      })
    ).body.sandbox;

    assert.equal(source.warm_claimed, true, "fork tests start from a live warm-claimed source");

    const checkpointResult = await h.call("POST", `/v1/sandboxes/${source.id}/checkpoints`, { body: { name: "pre-training", pin: true } });
    assert.equal(checkpointResult.status, 201, checkpointResult.text);
    const checkpoint = checkpointResult.body.checkpoint;
    assert.equal(checkpoint.name, "pre-training");
    assert.equal(checkpoint.pinned, true);
    assert.equal(checkpoint.sandbox_id, source.id);
    assert.match(checkpoint.point_id, /^pnt_/);
    const point = await h.client.point.get(id.point(checkpoint.point_id));
    assert.equal(point.ready, true);
    assert.ok(point.pinned !== undefined && point.pinned.workers === 2);
    assert.equal(point.labels?.["herd.kind"], "checkpoint");
    assert.equal(point.labels?.["herd.checkpoint"], checkpoint.id);
    assert.equal(point.labels?.["herd.sandbox"], source.id);

    const list = await h.call("GET", `/v1/sandboxes/${source.id}/checkpoints`);
    assert.equal(list.status, 200);
    assert.equal(list.body.checkpoints.length, 1);
    assert.equal(list.body.checkpoints[0].id, checkpoint.id);

    const forkResult = await h.call("POST", `/v1/sandboxes/${source.id}/fork`, {
      body: { checkpoint_id: checkpoint.id, name: "branch-a", ttl_seconds: 240, idle_timeout_seconds: 90, metadata: { branch: "a" } },
    });
    assert.equal(forkResult.status, 201, forkResult.text);
    const fork = forkResult.body.sandbox;
    assert.equal(fork.state, "running");
    assert.equal(fork.name, "branch-a");
    assert.equal(fork.warm_claimed, false);
    assert.equal(fork.forked_from_checkpoint_id, checkpoint.id);
    assert.equal(fork.template_id, template.id);
    assert.equal(fork.ttl_seconds, 240);
    assert.equal(fork.idle_timeout_seconds, 90);
    assert.equal(fork.cpus, source.cpus);
    assert.equal(fork.memory_mib, source.memory_mib);
    assert.deepEqual(fork.metadata, { run: "a", branch: "a" });
    assert.deepEqual(fork.egress, source.egress, "egress policy is copied to the fork");
    assert.notEqual(fork.machine_id, source.machine_id);
    assert.notEqual(fork.network_id, source.network_id);

    const forkMachine = (await h.client.machine.get(id.machine(fork.machine_id))) as OciMachine;
    assert.equal(forkMachine.kind, "oci");
    assert.equal(forkMachine.phase, "running");
    const forkNet = forkMachine.devices.find((device) => device.kind === "net");
    assert.ok(forkNet && forkNet.kind === "net");
    assert.equal(forkNet.network, fork.network_id);
    assert.deepEqual(forkNet.egress, source.egress);
    assert.equal(forkMachine.labels?.["herd.kind"], "sandbox");
    assert.equal(forkMachine.labels?.["herd.sandbox"], fork.id);

    // The source and fork coexist on separate networks.
    const sourceAfter = (await h.call("GET", `/v1/sandboxes/${source.id}`)).body.sandbox;
    assert.equal(sourceAfter.state, "running");
    assert.equal((await h.call("GET", "/v1/sandboxes")).body.sandboxes.length, 2);
    assert.notEqual(sourceAfter.network_id, fork.network_id);

    // Without an explicit checkpoint, fork takes a fresh live point of the source first.
    const freshFork = await h.call("POST", `/v1/sandboxes/${source.id}/fork`, { body: { name: "branch-b" } });
    assert.equal(freshFork.status, 201, freshFork.text);
    assert.notEqual(freshFork.body.sandbox.forked_from_checkpoint_id, checkpoint.id);
    assert.equal(freshFork.body.sandbox.ttl_seconds, 300, "fork inherits the source TTL by default");
    const checkpoints = (await h.call("GET", `/v1/sandboxes/${source.id}/checkpoints`)).body.checkpoints;
    assert.equal(checkpoints.length, 2);

    // A checkpoint belongs to its source sandbox and tenant.
    const wrongSource = await h.call("POST", `/v1/sandboxes/${fork.id}/fork`, { body: { checkpoint_id: checkpoint.id } });
    assert.equal(wrongSource.status, 404);
    assert.equal(wrongSource.body.error.code, "checkpoint_not_found");

    // Deleting a checkpoint removes its point, after which it cannot be forked.
    const removed = await h.call("DELETE", `/v1/checkpoints/${checkpoint.id}`);
    assert.equal(removed.status, 200);
    await assert.rejects(h.client.point.get(id.point(checkpoint.point_id)), (error) => failed(error, "missing"));
    const afterDelete = await h.call("POST", `/v1/sandboxes/${source.id}/fork`, { body: { checkpoint_id: checkpoint.id } });
    assert.equal(afterDelete.status, 404);

    // Deleting the source keeps its remaining checkpoints (and the fork) alive; deleting the template later cleans up points.
    const sourceDeleted = await h.call("DELETE", `/v1/sandboxes/${source.id}`);
    assert.equal(sourceDeleted.status, 200);
    const remainingPoints = await h.client.point.get(id.point(freshFork.body.sandbox.forked_from_checkpoint_id === null ? checkpoint.point_id : checkpoints.find((c: any) => c.id === freshFork.body.sandbox.forked_from_checkpoint_id).point_id));
    assert.equal(remainingPoints.ready, true);
    // Fork still works as its own sandbox after the source is gone.
    const childFork = await h.call("POST", `/v1/sandboxes/${fork.id}/fork`, { body: { name: "grandchild" } });
    assert.equal(childFork.status, 201, childFork.text);
    await h.call("DELETE", `/v1/sandboxes/${fork.id}`);
    await h.call("DELETE", `/v1/sandboxes/${childFork.body.sandbox.id}`);
    await h.call("DELETE", `/v1/sandboxes/${freshFork.body.sandbox.id}`);
    const templateDeleted = await h.call("DELETE", `/v1/templates/${template.id}`);
    assert.equal(templateDeleted.status, 200, templateDeleted.text);
    assert.equal((await h.client.point.list({ labels: { "herd.managed": "true" } })).length, 0);
    assert.equal((await h.client.machine.list({ labels: { "herd.managed": "true" } })).length, 0);
  });
});

test("quotas are enforced atomically and idempotency keys deduplicate concurrent creates", async () => {
  await withHarness({}, async (h) => {
    await h.call("POST", "/v1/templates", { body: { ...TEMPLATE, warm_pool: 1 } });
    const adminCreated = await h.admin("POST", "/v1/admin/tenants", {
      name: "small",
      max_sandboxes: 1,
      max_vcpus: 2,
      max_memory_mib: 1024,
      max_ttl_seconds: 60,
    });
    assert.equal(adminCreated.status, 201, adminCreated.text);
    const smallKey: string = adminCreated.body.api_key;
    assert.match(smallKey, /^hrd_/);
    assert.equal(adminCreated.body.tenant.quotas.max_sandboxes, 1);
    const listTenants = await h.admin("GET", "/v1/admin/tenants");
    assert.equal(listTenants.body.tenants.length, 2);

    // The new tenant cannot see the default tenant's template or sandboxes.
    const peek = await h.call("GET", "/v1/templates/python-agent", { key: smallKey });
    assert.equal(peek.status, 404);

    // Each tenant builds its own template (same name is fine across tenants), with no warm pool.
    const smallTemplate = await h.call("POST", "/v1/templates", { key: smallKey, body: { ...TEMPLATE, name: "tiny", warm_pool: 0, vcpus: 2, memory_mib: 1024 } });
    assert.equal(smallTemplate.status, 201, smallTemplate.text);
    assert.equal(smallTemplate.body.template.warm.ready, 0);

    const tooLong = await h.call("POST", "/v1/sandboxes", { key: smallKey, body: { template: "tiny", ttl_seconds: 61 } });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.error.code, "ttl_exceeds_tenant_max");

    const one = await h.call("POST", "/v1/sandboxes", { key: smallKey, body: { template: "tiny", ttl_seconds: 60 } });
    assert.equal(one.status, 201, one.text);
    assert.equal(one.body.sandbox.worker, "worker-1");
    assert.equal(one.body.sandbox.warm_claimed, false);

    const over = await h.call("POST", "/v1/sandboxes", { key: smallKey, body: { template: "tiny" } });
    assert.equal(over.status, 429);
    assert.equal(over.body.error.code, "quota_exceeded");
    assert.deepEqual(over.body.error.details, { resource: "sandboxes", limit: 1, used: 1, requested: 1 });

    // Tenant isolation: the default tenant cannot read, exec or delete small's sandbox.
    const otherGet = await h.call("GET", `/v1/sandboxes/${one.body.sandbox.id}`);
    assert.equal(otherGet.status, 404);
    const otherExec = await h.call("POST", `/v1/sandboxes/${one.body.sandbox.id}/exec`, { body: { command: ["true"] } });
    assert.equal(otherExec.status, 404);
    const otherDelete = await h.call("DELETE", `/v1/sandboxes/${one.body.sandbox.id}`);
    assert.equal(otherDelete.status, 404);

    // Deleting frees the quota.
    const release = await h.call("DELETE", `/v1/sandboxes/${one.body.sandbox.id}`, { key: smallKey });
    assert.equal(release.status, 200);
    const two = await h.call("POST", "/v1/sandboxes", { key: smallKey, body: { template: "tiny" } });
    assert.equal(two.status, 201, two.text);
    await h.call("DELETE", `/v1/sandboxes/${two.body.sandbox.id}`, { key: smallKey });

    // vCPU and memory quotas are separate from the sandbox count.
    const cpuTenant = await h.admin("POST", "/v1/admin/tenants", { name: "cpu-poor", max_sandboxes: 10, max_vcpus: 1, max_memory_mib: 1024, max_ttl_seconds: 60 });
    const cpuKey = cpuTenant.body.api_key as string;
    await h.call("POST", "/v1/templates", { key: cpuKey, body: { ...TEMPLATE, name: "two-vcpu", warm_pool: 0, vcpus: 2, memory_mib: 1024 } });
    const cpuBlocked = await h.call("POST", "/v1/sandboxes", { key: cpuKey, body: { template: "two-vcpu" } });
    assert.equal(cpuBlocked.status, 429);
    assert.equal(cpuBlocked.body.error.details.resource, "vcpus");

    const memTenant = await h.admin("POST", "/v1/admin/tenants", { name: "mem-poor", max_sandboxes: 10, max_vcpus: 8, max_memory_mib: 512, max_ttl_seconds: 60 });
    const memKey = memTenant.body.api_key as string;
    await h.call("POST", "/v1/templates", { key: memKey, body: { ...TEMPLATE, name: "one-gib", warm_pool: 0, vcpus: 1, memory_mib: 1024 } });
    const memBlocked = await h.call("POST", "/v1/sandboxes", { key: memKey, body: { template: "one-gib" } });
    assert.equal(memBlocked.status, 429);
    assert.equal(memBlocked.body.error.details.resource, "memory_mib");

    // Concurrent creates with the same Idempotency-Key produce one sandbox.
    const headers = { "idempotency-key": "create-agent-42" };
    const [a, b] = await Promise.all([
      h.call("POST", "/v1/sandboxes", { body: { template: "python-agent", name: "idem" }, headers }),
      h.call("POST", "/v1/sandboxes", { body: { template: "python-agent", name: "idem" }, headers }),
    ]);
    assert.equal(a.status, 201, a.text);
    assert.equal(b.status, 201, b.text);
    assert.equal(a.body.sandbox.id, b.body.sandbox.id);
    assert.equal(a.body.sandbox.machine_id, b.body.sandbox.machine_id);
    const replayed = [a.headers.get("idempotent-replayed"), b.headers.get("idempotent-replayed")].filter((value) => value === "true").length;
    assert.equal(replayed, 1);

    const again = await h.call("POST", "/v1/sandboxes", { body: { template: "python-agent", name: "idem" }, headers });
    assert.equal(again.body.sandbox.id, a.body.sandbox.id);
    assert.equal(again.headers.get("idempotent-replayed"), "true");

    const defaultTenant = h.app.engine.db.getTenantByName("default")!;
    assert.equal(h.app.engine.db.countSandboxes(defaultTenant.id, ["running", "paused", "hibernated"]), 1, "only the one idempotent sandbox exists");

    // A malformed idempotency key is rejected before any work starts.
    const badIdem = await h.call("POST", "/v1/sandboxes", { body: { template: "python-agent" }, headers: { "idempotency-key": "bad key with spaces" } });
    assert.equal(badIdem.status, 400);
    assert.equal(badIdem.body.error.code, "invalid_idempotency_key");
  });
});
