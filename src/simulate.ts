import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, type Client } from "virtax";
import { control, type Control, type FakeEntry, type FakeExec, type FakeRan } from "virtax/testing";

/**
 * Local evaluation mode.
 *
 * `virtax/testing` is the official in-memory control plane from the Virtax TypeScript SDK. It speaks the real gRPC
 * protocol, so Herd runs the exact same client and code paths as against a cluster. This module adds a small
 * command runner so `herd sandbox exec`, file copies and Python snippets do real work in a scratch directory on the
 * local machine. It is NOT a VM, NOT a security boundary, and only meant for demos, tests and UI development on a
 * machine without KVM. Production mode never imports virtax/testing.
 */

export interface SimulatedVirtax {
  readonly control: Control;
  readonly client: Client;
  readonly rootDir: string;
  close(): Promise<void>;
}

const ALLOWED = new Set([
  "python",
  "python3",
  "node",
  "sh",
  "bash",
  "cat",
  "ls",
  "echo",
  "pwd",
  "head",
  "tail",
  "wc",
  "env",
  "printenv",
  "grep",
  "true",
  "false",
  "date",
  "uname",
  "sleep",
]);

function materializeFiles(root: string, files: Map<string, FakeEntry>): void {
  for (const [path, entry] of files) {
    const target = join(root, path);
    try {
      if (entry.type === "ENTRY_TYPE_DIRECTORY") {
        mkdirSync(target, { recursive: true });
      } else if (entry.type === "ENTRY_TYPE_FILE" && entry.bytes !== undefined) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, entry.bytes, { mode: entry.mode ?? 0o644 });
      }
    } catch {
      // A path the fake filesystem allows but the host cannot create is skipped for this command.
    }
  }
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  mkdirSync(join(root, "root"), { recursive: true });
}

function walk(dir: string, base: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const relative = `/${base}/${name}`;
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, `${base}/${name}`, out);
    } else if (info.isFile()) {
      out.push(relative);
    }
  }
}

/** Copy files created or changed under /workspace back into the fake control plane's per-machine filesystem. */
function syncWorkspace(root: string, files: Map<string, FakeEntry>, machine: string): void {
  const found = new Set<string>();
  const entries: string[] = [];
  walk(join(root, "workspace"), "workspace", entries);
  for (const relative of entries) {
    found.add(relative);
    try {
      const bytes = readFileSync(join(root, relative));
      const mode = statSync(join(root, relative)).mode & 0o777;
      const existing = files.get(relative);
      const same = existing?.bytes !== undefined && existing.bytes.byteLength === bytes.byteLength && Buffer.compare(Buffer.from(existing.bytes), bytes) === 0;
      if (!same || (existing?.mode ?? 0o644) !== mode) {
        files.set(relative, { type: "ENTRY_TYPE_FILE", bytes: new Uint8Array(bytes), mode });
      }
    } catch {
      // Ignore files that vanished while syncing.
    }
  }
  for (const path of [...files.keys()]) {
    if (path.startsWith("/workspace/") && !found.has(path)) {
      if (files.get(path)?.type === "ENTRY_TYPE_FILE") files.delete(path);
    }
  }
  // Remember the machine that owns this directory; useful in tests and diagnostics.
  files.set("/.herd-sim-machine", { type: "ENTRY_TYPE_FILE", bytes: new TextEncoder().encode(`${machine}\n`), mode: 0o444 });
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; input: Uint8Array; timeoutMs: number },
): Promise<{ output: string; errors: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (code: number, extraError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const errors = Buffer.concat(err).toString("utf8") + (extraError ?? "");
      resolve({ output: Buffer.concat(out).toString("utf8"), errors, code });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(124, "\nherd-sim: command timed out\n");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => finish(127, `herd-sim: ${error.message}\n`));
    child.on("close", (code, signal) => finish(code ?? (signal === null ? 1 : 128 + signalNumber(signal))));
    if (options.input.byteLength > 0) child.stdin.write(Buffer.from(options.input));
    child.stdin.end();
  });
}

function signalNumber(signal: NodeJS.Signals): number {
  const signals: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  return signals[signal] ?? 1;
}

/**
 * Run one command for the simulated cluster. Commands from a small allowlist run as local subprocesses against a
 * per-machine scratch directory; /workspace and /tmp in arguments are mapped into it. Anything else exits 127.
 */
export async function simulatedExec(exec: FakeExec, files: Map<string, FakeEntry>, rootDir: string): Promise<FakeRan> {
  const root = join(rootDir, exec.machine);
  materializeFiles(root, files);
  const command = exec.command[0] ?? "";
  const base = command.includes("/") ? command.slice(command.lastIndexOf("/") + 1) : command;

  const hostName = `herd-${exec.machine.slice(-6)}`;
  // One pass only: the replacement contains the host's /tmp prefix, which must not be remapped again.
  const remap = (text: string): string =>
    text.replace(/(?<![A-Za-z0-9_.-])\/(workspace|tmp)(?=$|[\/\s"'`:;,\)\]])/g, (_match, name: string) => join(root, name));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/local/sbin:/usr/bin:/bin",
    HOME: join(root, "root"),
    TMPDIR: join(root, "tmp"),
    LANG: "C.UTF-8",
    HERD_SIMULATED: "1",
    HERD_MACHINE_ID: exec.machine,
    HOSTNAME: hostName,
  };
  for (const [key, value] of Object.entries(exec.env)) env[key] = value;

  // Command substitutions for things a scratch process cannot answer consistently across hosts.
  let argv = exec.command.slice(1);
  if (base === "hostname") return { output: `${hostName}\n`, code: 0 };
  if (base === "uname" && argv.includes("-a")) return { output: `Linux ${hostName} 6.17.0-herd x86_64 GNU/Linux\n`, code: 0 };

  if (!ALLOWED.has(base)) {
    return { output: "", errors: `herd-sim: command not available in simulation mode: ${command}\n`, code: 127 };
  }
  if (command.includes("/") && !command.startsWith("/usr/bin/") && !command.startsWith("/bin/") && !command.startsWith("/usr/local/bin/")) {
    return { output: "", errors: `herd-sim: command path not available in simulation mode: ${command}\n`, code: 127 };
  }

  // python -I would drop the working directory from sys.path; use -u -B instead (quiet mode is still -I? no: local execution).
  argv = argv.map((arg) => remap(arg));
  if (base === "python" || base === "python3") {
    const mapped = exec.command.slice(1).map((arg) => remap(arg));
    argv = ["-u", "-B", ...mapped];
  }

  const cwdRelative = exec.cwd ?? "/workspace";
  const cwd = join(root, cwdRelative);
  mkdirSync(cwd, { recursive: true });

  // Resolve the real python binary if the image-like name is python.
  const binary = base === "python" ? "python3" : base;
  const result = await runProcess(binary, argv, { cwd, env, input: exec.input, timeoutMs: 20_000 });
  syncWorkspace(root, files, exec.machine);
  return result;
}

export async function startSimulatedVirtax(options: { rootDir?: string } = {}): Promise<SimulatedVirtax> {
  const base = options.rootDir ?? join(tmpdir(), "herd-sim");
  mkdirSync(base, { recursive: true });
  const rootDir = mkdtempSync(join(base, "run-"));
  const ctl = await control({
    exec: (exec, files) => simulatedExec(exec, files, rootDir),
  });
  const client = await connect({ endpoint: "api.simulated.virtax.local" });
  return {
    control: ctl,
    client,
    rootDir,
    close: async () => {
      await client.close().catch(() => {});
      await ctl.close().catch(() => {});
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
