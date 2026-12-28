import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { startSimulatedVirtax } from "../src/simulate.ts";
import { startHarness } from "./helpers.ts";

const execFileAsync = promisify(execFile);

test("simulation mode runs real commands from an allowlist in a per-machine scratch workspace", async () => {
  const sim = await startSimulatedVirtax();
  try {
    const network = await sim.client.network.create({ name: "sim" });
    const machine = await sim.client.machine.create({
      name: "sim-machine",
      from: await sim.client.image.oci("python:3.12-slim"),
      command: ["sleep"],
      args: ["infinity"],
      devices: [sim.client.machine.device.net({ name: "main", network })],
    });
    const run = async (command: string[], options: { env?: Record<string, string>; cwd?: string } = {}) => {
      const result = await sim.client.machine.exec(machine, command, options);
      return { code: result.code, out: new TextDecoder().decode(result.output), err: new TextDecoder().decode(result.errors) };
    };

    // Python runs for real; relative paths land in the machine's /workspace scratch directory.
    const python = await run(["python3", "-c", "print(6 * 7); open('from-python.txt', 'w').write('written in python')"]);
    assert.equal(python.code, 0, python.err);
    assert.equal(python.out, "42\n");

    // Files written by a command are synced back and readable through the Virtax fs API, and vice versa.
    assert.equal(await sim.client.machine.fs.readText(machine, "/workspace/from-python.txt"), "written in python");
    await sim.client.machine.fs.write(machine, "/workspace/input.txt", "hello from fs\n");
    const cat = await run(["cat", "/workspace/input.txt"]);
    assert.equal(cat.code, 0, cat.err);
    assert.equal(cat.out, "hello from fs\n");

    // Absolute /workspace and /tmp paths inside arguments and Python snippets map into the scratch directory.
    const abs = await run(["python3", "-c", "print(open('/workspace/from-python.txt').read().upper())"]);
    assert.equal(abs.code, 0, abs.err);
    assert.equal(abs.out, "WRITTEN IN PYTHON\n");
    const tmp = await run(["sh", "-c", "echo temp > /tmp/note.txt && cat /tmp/note.txt"]);
    assert.equal(tmp.code, 0, tmp.err);
    assert.equal(tmp.out, "temp\n");

    // A hostname that cannot leak the host machine, environment variables and a working directory.
    const hostname = await run(["hostname"]);
    assert.equal(hostname.out, `herd-${machine.id.slice(-6)}\n`);
    const env = await run(["sh", "-c", "printf '%s' \"$GREETING-$HERD_SIMULATED\""], { env: { GREETING: "hi" } });
    assert.equal(env.out, "hi-1");
    await sim.client.machine.fs.mkdir(machine, "/workspace/sub", { mode: 0o755 });
    const cwd = await run(["python3", "-c", "import os; print(os.path.basename(os.getcwd()))"], { cwd: "/workspace/sub" });
    assert.equal(cwd.out.trim(), "sub");

    // Commands outside the allowlist are refused instead of touching the host.
    const refused = await run(["/bin/rm", "-rf", "/"]);
    assert.equal(refused.code, 127);
    assert.match(refused.err, /not available in simulation mode/);
    const unknown = await run(["sudo", "ls"]);
    assert.equal(unknown.code, 127);

    // stdout and stderr are kept apart, and a failing process returns its real exit code.
    const failing = await run(["python3", "-c", "import sys; print('out'); print('err', file=sys.stderr); sys.exit(3)"]);
    assert.equal(failing.code, 3);
    assert.equal(failing.out, "out\n");
    assert.equal(failing.err, "err\n");
  } finally {
    const root = sim.rootDir;
    await sim.close();
    assert.equal(existsSync(root), false, "simulation scratch directory is removed on close");
  }
});

test("the herd CLI talks to the HTTP API and prints useful output", async () => {
  const h = await startHarness({ exec: (exec) => ({ output: `cli-ran:${exec.command.join(" ")}\n`, code: 0 }) });
  try {
    const env = { ...process.env, HERD_URL: h.url, HERD_API_KEY: h.key, HERD_ADMIN_KEY: h.adminKey, NO_COLOR: "1" };
    const herd = async (...args: string[]) => {
      const { stdout, stderr } = await execFileAsync("node", ["--no-warnings=ExperimentalWarning", "src/cli.ts", ...args], { env, cwd: process.cwd() });
      return { stdout, stderr };
    };

    const health = await herd("health");
    assert.match(health.stdout, /herd v0\.1\.0/);
    assert.match(health.stdout, /readiness: ready/);

    const createdTemplate = await herd(
      "templates", "create", "--name", "cli-template", "--image", "python:3.12-slim",
      "--command", "sleep", "--arg", "infinity", "--setup", "python3 -c \"print('baked')\"", "--warm", "1", "--json",
    );
    const template = JSON.parse(createdTemplate.stdout);
    assert.equal(template.state, "ready");
    assert.equal(template.warm.ready, 1);
    assert.deepEqual(template.setup, [["python3", "-c", "print('baked')"]]);

    const createdSandbox = await herd("sandboxes", "create", "--template", "cli-template", "--name", "from-cli", "--ttl", "120", "--idle", "30", "--allow", "203.0.113.0/24@443", "--json");
    const sandbox = JSON.parse(createdSandbox.stdout);
    assert.equal(sandbox.warm_claimed, true);
    assert.deepEqual(sandbox.egress, [
      { action: "allow", to: "203.0.113.0/24", protocol: "tcp", ports: [443] },
      { action: "deny", to: "0.0.0.0/0" },
    ]);

    const exec = await herd("sandboxes", "exec", sandbox.id, "--env", "MODE=cli", "--", "echo", "hello");
    assert.match(exec.stdout, /cli-ran:echo hello/);

    const execJson = await herd("sandboxes", "exec", sandbox.id, "--json", "--", "echo", "hello", "json");
    assert.equal(JSON.parse(execJson.stdout).exit_code, 0);

    const list = await herd("sandboxes", "list");
    assert.match(list.stdout, /from-cli/);
    assert.match(list.stdout, /warm/);

    const hibernated = await herd("sandboxes", "hibernate", sandbox.id, "--json");
    assert.equal(JSON.parse(hibernated.stdout).state, "hibernated");

    const checkpoint = await herd("sandboxes", "checkpoint", sandbox.id, "--name", "cli-point", "--pin", "--json");
    assert.equal(JSON.parse(checkpoint.stdout).pinned, true);

    const usage = await herd("usage", "--json");
    assert.equal(JSON.parse(usage.stdout).active_sandboxes, 1);

    const tenant = await herd("tenants", "create", "cli-tenant", "--max-sandboxes", "1", "--json");
    const created = JSON.parse(tenant.stdout);
    assert.equal(created.tenant.name, "cli-tenant");
    assert.match(created.api_key, /^hrd_/);

    const reconcile = await herd("reconcile", "--json");
    assert.equal(JSON.parse(reconcile.stdout).orphan_machines, 0);

    // A CLI error maps to a non-zero exit code and a readable message.
    await assert.rejects(herd("sandboxes", "get", "sbx_does_not_exist"), (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /error: no sandbox sbx_does_not_exist \[404 sandbox_not_found\]/);
      return true;
    });
  } finally {
    await h.close();
  }
});
