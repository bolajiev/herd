# Herd

**Warm, isolated AI sandboxes on Virtax.** Herd keeps a pool of booted microVMs, hands each agent task a private one, captures runnable checkpoints with memory, forks them into fresh machines, and meters what was used.

Herd is built for the [virtax Holiday Hackathon](https://virtax.dev/hackathon/) in the **Apps on top → AI sandboxes** category. It uses the official [`virtax`](https://www.npmjs.com/package/virtax) TypeScript SDK (`0.1.24`) and the platform's real primitives: **machines, disks, points and networks**.

![Herd console](docs/console.png)

**Project site:** <https://bolajiev.github.io/herd/> · **Source:** <https://github.com/bolajiev/herd>

**Demo video:** [`docs/herd-demo.mp4`](docs/herd-demo.mp4) — a 1 min 43 s captioned screen recording of the CLI, API, console and tests, with a synth music bed and UI/terminal sound effects. It was recorded in simulation mode on a host without KVM; the video discloses this on screen. See [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) and [docs/SUBMISSION.md](docs/SUBMISSION.md).

## Why Herd

Virtax already gives you the hard parts: fast microVMs, snapshots with memory, copy-on-write forks, pinning and private networks. An AI agent platform still needs a control plane around those primitives — one that knows how to keep warm capacity, decide who gets which machine, isolate tenants, sleep idle sandboxes, clean up after crashes, and bill for use.

Herd is that control plane. It is a small, self-hosted service you put next to a Virtax cluster.

| Herd gives you | Built from Virtax primitives |
|---|---|
| Template baking: boot an OCI image, run setup, capture, pin, destroy the bake machine | `image.oci`, `machine.create`, `machine.exec`, `machine.capture`, `point.pin` |
| Warm pools: pre-booted machines waiting to be claimed | `image.point`, `machine.create`, `disk.copy`, `machine.remove` |
| Per-sandbox isolation: one network per sandbox, hotplugged at claim time, default no egress | `network.create`, `machine.addDevice`, ordered egress rules |
| Forkable checkpoints: a running or paused sandbox at one instant, copied into fresh sandboxes | `machine.capture`, `point.pin`, `image.point`, `disk.copy` |
| Sleep on idle, wake on command, TTL cleanup | `machine.hibernate`, `machine.wake`, `machine.stop`, `machine.remove(disks: "all")` |
| Crash safety and garbage collection | herd labels on machines, networks and points + startup/periodic reconciliation |
| Multi-tenant quota, idempotency, metering, metrics | Herd's SQLite state, engine and HTTP layer |

## Quickstart

Requirements: **Node.js 22.18 or newer** (Herd runs TypeScript directly using Node's type stripping and stores state in `node:sqlite`). No KVM is needed for the local demo.

```sh
npm install

# Guided engineering demo (about 20 seconds)
npm run demo

# Seeded server + console to explore yourself
npm run demo:server
#   open http://127.0.0.1:7788/  and sign in with hrd_demo_ui_0001

# CLI (in another terminal)
HERD_URL=http://127.0.0.1:7788 HERD_API_KEY=hrd_demo_ui_0001 ./bin/herd sandboxes list
```

No KVM? Both `npm run demo` and `npm run demo:server` start a **simulation** powered by `virtax/testing`, the official in-memory control plane that ships with the Virtax SDK. Herd's engine, HTTP server, CLI, SQLite state and gRPC client are the exact same code used against a real cluster. A tiny command runner (`src/simulate.ts`) executes an allowlist of commands (`python3`, `node`, `sh`, `ls`, `cat`, …) in a per-machine scratch directory so the demo can show real command output and file round-trips. It is **not a VM and not a security boundary**. See [Simulation vs. real Virtax](#simulation-vs-real-virtax).

### Against a real Virtax cluster

```sh
export VIRTAX_API=https://api.example.com      # HTTPS via ingress, or a control node name inside the network
export VIRTAX_API_KEY=...                      # from `vx key create`
export HERD_DEFAULT_API_KEY="$(openssl rand -hex 24)"   # optional: choose the first tenant key
export HERD_ADMIN_KEY="$(openssl rand -hex 24)"         # optional: enables /v1/admin/*

npm start
```

The first start creates the `default` tenant and prints its API key once if `HERD_DEFAULT_API_KEY` wasn't set. Then open `http://localhost:7777/`, paste the key, and build a template. Or run the CLI:

```sh
export HERD_URL=http://127.0.0.1:7777
export HERD_API_KEY=...

./bin/herd templates create \
  --name python-agent --image python:3.12-slim \
  --command sleep --arg infinity \
  --setup 'pip install --no-cache-dir numpy' \
  --vcpus 2 --memory-mib 1024 --warm 2 --pin

./bin/herd sandboxes create --template python-agent --name eval-1 --ttl 1800 --idle 300 --allow '203.0.113.0/24@443'
./bin/herd sandboxes exec <sandbox-id> -- python3 -c 'print(6 * 7)'
./bin/herd sandboxes checkpoint <sandbox-id> --name before-training --pin
./bin/herd sandboxes fork <sandbox-id> --checkpoint <checkpoint-id> --name branch-a
./bin/herd sandboxes hibernate <sandbox-id>
```

Before running a long job on a new cluster, verify the full lifecycle with:

```sh
VIRTAX_API=... VIRTAX_API_KEY=... npm run smoke:cluster
```

`scripts/cluster-smoke.ts` bakes `docker.io/library/busybox:1.37` (override with `HERD_SMOKE_IMAGE`), execs inside it, writes and reads a file, checkpoints and forks, hibernates and auto-wakes, then removes everything it created.

Deployment helpers live in [`deploy/`](deploy/): a systemd unit, an environment example and a Dockerfile.

## What is in the box

- **Engine** (`src/engine.ts`) — templates, warm pools, sandbox lifecycle, claims, forks, quota, metering, reconciliation and lifecycle ticks.
- **HTTP API** (`src/http.ts`, `src/app.ts`) — tenant API, admin API, health, readiness, Prometheus `/metrics`, and the console's static files. No web framework.
- **SQLite store** (`src/db.ts`) — tenants, templates, warm machines, sandboxes, checkpoints, idempotency keys and audit log, in WAL mode.
- **Console** (`console/`) — dependency-free UI for the herd strip, sandbox list, launch form, templates, quota/meter and a per-sandbox inspector with terminal, checkpoints and forks.
- **CLI** (`src/cli.ts`, `bin/herd`) — a thin HTTP client with JSON output for scripting.
- **Simulation** (`src/simulate.ts`) — `virtax/testing` plus a small allowlisted scratch runner for local demos.
- **Tests** (`test/`) — 16 integration tests over the real HTTP API and gRPC wire protocol, plus a Playwright browser smoke test in `scripts/browser-test.mjs`.

```
                 ┌────────────────────────────────────────────────────────────┐
  console / CLI  │  HTTP API  ·  tenant keys  ·  admin key  ·  /metrics       │
  curl / SDKs ──▶│  idempotency keys  ·  request limits  ·  static console   │
                 └──────────────────────────┬─────────────────────────────────┘
                                            │
                               ┌────────────▼─────────────┐
                               │        HerdEngine        │
                               │  keyed mutex per thing   │
                               │  warm pool · TTL/idle    │
                               │  quota · metering        │
                               │  reconcile · audit       │
                               └──────┬─────────────┬─────┘
                                      │             │
                            ┌─────────▼──────┐  ┌───▼──────────────┐
                            │  SQLite (WAL)  │  │ official `virtax`│
                            │  desired state │  │ SDK (gRPC)       │
                            └────────────────┘  └───┬──────────────┘
                                                     │
                                      ┌──────────────▼───────────────┐
                                      │        Virtax cluster        │
                                      │ control nodes · workers      │
                                      │ machines · disks · points    │
                                      │ networks · pool              │
                                      └──────────────────────────────┘
```

## How the sandbox lifecycle works on Virtax

### 1. Building a template

`POST /v1/templates` takes an image, runtime command, resources, setup commands, default egress and a warm pool size.

1. `image.oci(image)` pulls the image into a boot disk.
2. A **bake machine** is created with no network device, labelled `herd.kind=template`.
3. Each setup command runs with `machine.exec`; a non-zero exit fails the build with the captured output.
4. `machine.capture(..., { wait: true })` takes a **point** — memory, CPU, devices and disks — labelled `herd.kind=template-point`.
5. `point.pin` pins the point to every worker (`pin: true`) so clones start without reading the pool.
6. The bake machine is stopped and removed with its disks. Only the pinned point remains.
7. The warm pool is filled (see below).

A failed build marks the template `failed`, removes the bake machine and any captured point, and returns the error to the caller. Failed templates can be deleted and their name reused.

### 2. Warm claims vs. cold clones

A warm machine is a real, running Virtax machine booted from the template point, with **no network device** until a sandbox claims it. A claim (`POST /v1/sandboxes`) runs:

1. Atomically claim the oldest ready warm machine for the template (`UPDATE … RETURNING` in SQLite, so two concurrent creates can never win the same one).
2. Create a **new private network** for this sandbox, labelled with its ID and tenant.
3. Hotplug a `main` net device into the running machine with the sandbox's egress policy (`machine.addDevice`).
4. Relabel the machine from `herd.kind=warm` to `herd.kind=sandbox` and give it the sandbox name.
5. Record the sandbox as `running`; refill the warm pool in the background.

If no warm machine is ready (or a claimed one is missing, not running, or damaged), Herd falls back to a **cold clone**: wait for the template point, copy its boot disk (`image.point` does `point.get` + `waitForReady` + `disk.copy` + `disk.wait`), and create a machine with its network already attached. The same flow is used for templates with `warm_pool: 0`.

Every sandbox — warm or cold, source or fork — has its own network with exactly one member. Networks are never shared. With the default `egress: false`, a sandbox has no outbound traffic; explicit ordered rules can allow destinations such as a package mirror or model API. Ingress is not exposed; commands and files go through Virtax's `exec` and `fs` APIs.

### 3. Exec, files and wake-on-command

- `machine.exec` runs every command, with optional `cwd`, `env` and a timeout (1–600 s). Non-zero exit codes are returned as command results alongside stdout and stderr, truncated at 1 MB.
- `machine.fs.read/write` backs the file API (up to 4 MiB per write), with paths validated as absolute.
- A hibernated sandbox wakes automatically on `exec`, file read/write or checkpoint. Paused sandboxes stay paused until resumed.
- Every activity updates `last_active_at`, which is what the idle timer measures.

### 4. Checkpoints and forks

`POST /v1/sandboxes/:id/checkpoints` calls `machine.capture(..., { wait: true })`, labels the point with the checkpoint, sandbox, template and tenant IDs, and optionally pins it. A sandbox can have many checkpoints.

`POST /v1/sandboxes/:id/fork`:

1. Uses the given checkpoint (which must belong to that sandbox), or captures a fresh one first.
2. Reserves quota and inserts a new sandbox row.
3. Under a checkpoint lock, copies the point's boot disk into a fresh disk.
4. Creates a new network and machine with the source's egress policy, resource shape, TTL/idle settings and merged metadata.
5. Records `forked_from_checkpoint_id` on the new sandbox.

The source stays untouched. Deleting a sandbox removes its machine, disks and network but keeps its checkpoints so existing forks and future forks of live siblings are unaffected. Deleting a template requires all its sandboxes to be deleted first; it removes the template point, its warm machines and its checkpoints' points.

### 5. Idle sleep and TTL

A lifecycle tick runs every `HERD_TICK_MS` (default 2 s). For each sandbox:

- **TTL**: when `expires_at` passes, the sandbox is deleted: stop the machine, remove it with all disks, remove its network, mark the row `deleted`. Deleted rows stay for usage history and are excluded from lists and quota.
- **Idle**: when `now - last_active_at >= idle_timeout_seconds` (and the timeout is > 0), a running or paused sandbox is hibernated. Its memory goes to Virtax shared storage, its worker is freed, and it can wake on any worker.

Herd itself is stateless about timers: everything is derived from timestamps in SQLite, so a restart does not lose TTLs or idle deadlines.

### 6. Quotas, tenants and idempotency

- Each tenant has its own API key; only a SHA-256 hash and a prefix are stored.
- Quotas limit concurrent sandboxes, total vCPUs and total memory in `creating/running/paused/hibernated` states. Quota check and row insertion happen in one immediate SQLite transaction.
- Tenant-scoped lookups mean another tenant's sandbox, template or checkpoint is indistinguishable from a missing one (`404`).
- `Idempotency-Key` on `POST /sandboxes`, `/fork` and `/templates` deduplicates retries, including concurrent ones: the second request waits for the first and replays the stored response with `Idempotent-Replayed: true`.
- The admin key (optional) enables tenant creation, tenant listing and forcing a reconciliation.

### 7. Metering

Herd bills **resource-seconds**, not wall-clock time of the request:

| Sandbox state | vCPU seconds | Memory GiB·s | Disk GiB·s |
|---|---:|---:|---:|
| running | ✓ | ✓ | ✓ |
| paused | — | ✓ | ✓ |
| hibernated | — | — | ✓ |
| creating, failed, deleted | — | — | — |

Time is measured from `billed_until` in SQLite, settled under the sandbox lock before every state transition and on every tick, using the exact state that was active during the interval. The final partial interval is billed before a sandbox is deleted. Usage is exposed in `GET /v1/usage`, the CLI `herd usage`, the console meter, and Prometheus counters. Rows survive deletion, so totals include historical sandboxes.

### 8. Crash recovery and reconciliation

Herd labels everything it creates (`herd.managed=true`, `herd.kind=…`, `herd.sandbox=…`, `herd.warm=…`, …). On every startup and periodically (and on `POST /v1/admin/reconcile`), `reconcile()`:

1. Finishes template deletions interrupted midway; fails template builds that were still `building`.
2. Finishes sandbox deletes stuck in `deleting`; fails interrupted `creating` rows.
3. Retires warm machines in `retiring`/`failed` states and claimed warm rows whose sandbox no longer exists.
4. Lists herd-labelled machines and networks from the cluster.
5. Marks sandboxes whose machine disappeared — or stopped unexpectedly — as `failed` and removes their leftover networks.
6. Syncs phase/worker changes made outside the API (for example an operator action).
7. Retires warm machines that are no longer running. On startup, a warm row left in `warming` with a healthy machine (a crash between `Machine.Create` and marking it ready) is promoted to `ready` if the pool still wants it.
8. Removes every herd-labelled machine and network that the database does not expect. It never touches machines without `herd.managed=true`.
9. Tops the warm pools back up.

A test in `test/reliability.test.ts` simulates a process crash with a live sandbox, a checkpoint, a half-deleted sandbox, an orphan, a retiring warm machine and a half-built template, restarts the engine on the same SQLite file and verifies every cleanup and preservation rule.

### 9. Concurrency model

- One Herd process owns a SQLite database. State changes for a sandbox (`sbx:<id>`), template deletion and pool fills (`tpl:<id>`), checkpoint reads/deletes (`ckp:<id>`) and idempotent requests use in-process keyed mutexes, so slow cluster calls never interleave on the same object.
- Different sandboxes create, exec, hibernate and delete concurrently.
- `node:sqlite` calls are synchronous; no awaits happen inside a database transaction.
- Herd is designed as a **single active control process** (with an external load balancer or standby for HA). Running two writers against the same SQLite file is not supported.

## API sketch

All tenant routes require `Authorization: Bearer <tenant key>` (or `X-API-Key`). Errors are `{ "error": { "code", "message", "details" } }`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/healthz`, `/readyz`, `/metrics` | Liveness, readiness (checks Virtax + reconciliation), Prometheus metrics |
| `GET` | `/v1/me` | Tenant, quotas, current usage |
| `GET` | `/v1/overview` | Everything the console needs in one poll |
| `POST` / `GET` | `/v1/templates` | Build / list templates |
| `GET` / `DELETE` | `/v1/templates/:idOrName` | Inspect / delete a template |
| `POST` / `GET` | `/v1/sandboxes` | Create (warm claim with cold fallback) / list |
| `GET` / `DELETE` | `/v1/sandboxes/:id` | Inspect / delete a sandbox and its machine + network |
| `POST` | `/v1/sandboxes/:id/exec` | Run a command (`{ command, cwd?, env?, timeout_seconds? }`) |
| `GET` / `PUT` | `/v1/sandboxes/:id/files?path=…` | Read / write a file (raw bytes, max 4 MiB) |
| `POST` | `/v1/sandboxes/:id/hibernate`, `/wake`, `/pause`, `/resume` | Lifecycle transitions |
| `GET` / `POST` | `/v1/sandboxes/:id/checkpoints` | List / capture checkpoints |
| `DELETE` | `/v1/checkpoints/:id` | Delete a checkpoint's point |
| `POST` | `/v1/sandboxes/:id/fork` | Fork from a checkpoint or the live state |
| `GET` | `/v1/usage`, `/v1/activity` | Metered usage; audit trail |
| `POST` / `GET` | `/v1/admin/tenants` | Create / list tenants (admin key) |
| `POST` | `/v1/admin/reconcile` | Force reconciliation (admin key) |

Example (`curl`):

```sh
curl -sS -X POST http://127.0.0.1:7777/v1/templates \
  -H "Authorization: Bearer $HERD_API_KEY" -H 'Content-Type: application/json' \
  -d '{"name":"python-agent","image":"python:3.12-slim","command":["sleep"],"args":["infinity"],
       "vcpus":2,"memory_mib":1024,"warm_pool":2,"pin":true}'

curl -sS -X POST http://127.0.0.1:7777/v1/sandboxes \
  -H "Authorization: Bearer $HERD_API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: task-42-attempt-1" \
  -d '{"template":"python-agent","name":"task-42","ttl_seconds":1800,"idle_timeout_seconds":300,
       "egress":[{"action":"allow","to":"203.0.113.0/24","protocol":"tcp","ports":[443]},
                 {"action":"deny","to":"0.0.0.0/0"}]}'
```

`docs/ARCHITECTURE.md` goes deeper into each flow and its invariants.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `VIRTAX_API` | — | Virtax API endpoint (`https://api.example.com` via ingress, or a control node name:7400) |
| `VIRTAX_API_KEY` | — | Virtax API key (`vx key create`) |
| `HERD_HOST` / `HERD_PORT` | `127.0.0.1` / `7777` | Herd listen address |
| `HERD_DATA_DIR` | `./data` | SQLite database directory (`herd.db`) |
| `HERD_DEFAULT_API_KEY` | random, printed once | API key for the bootstrap tenant when the database has no tenants |
| `HERD_TENANT_NAME` | `default` | Name of the bootstrap tenant |
| `HERD_ADMIN_KEY` | disabled | Enables `/v1/admin/*`; send as `Authorization: Bearer <admin key>` |
| `HERD_TICK_MS` | `2000` | Lifecycle tick interval |
| `HERD_RECONCILE_MS` | `30000` | Periodic reconciliation interval |
| `HERD_WARM_RETRY_MS` | `10000` | Cooldown before retrying a failed warm-pool fill |
| `HERD_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |
| `HERD_LOG_FORMAT` | `text` | `text` or `json` (one JSON object per line) |
| `HERD_SIMULATE` | off | `1` starts the local `virtax/testing` simulation instead of connecting to a cluster |
| `HERD_CONSOLE_DIR` | `./console` | Static console directory |
| `HERD_REQUEST_TIMEOUT_MS` | `600000` | HTTP request timeout (template builds can be slow) |

CLI variables: `HERD_URL`, `HERD_API_KEY`, `HERD_ADMIN_KEY`.

## Testing and verification

```sh
npm run typecheck      # strict TypeScript, erasable syntax only
npm test               # 16 integration tests, real HTTP + real gRPC wire protocol via virtax/testing
npm run test:browser   # optional Playwright walkthrough; needs Chromium (HERD_CHROMIUM or npx playwright install chromium)
npm run demo           # guided 10-step demo with CLI output, metrics and lifecycle timing
```

The test suite covers:

- Health, auth, error envelopes, Prometheus presence.
- Template build with setup, point capture, pinning, warm pool, cleanup; failed setup output and cleanup.
- Warm claims, per-sandbox network hotplug, egress propagation, cold clones, pool refill, deletion ordering.
- Exec results (stdout/stderr/exit codes), binary file round-trip, size limits, pause/resume, hibernate, wake-on-command and worker change.
- Checkpoints, pinned points, forks, cross-sandbox checkpoint rejection, deletion semantics, template cleanup.
- Quota enforcement for sandboxes/vCPUs/memory, tenant isolation, concurrent idempotent creates.
- Deterministic clock tests for metering in every state and for idle/TTL transitions, including half-done deletion retry.
- Reconciliation: orphan machines/networks, unmanaged machines untouched, dead warm machines, vanished/stopped sandbox machines, full crash recovery and a clean second reconcile.
- Simulation runner allowlist and scratch filesystem behavior.
- CLI commands, JSON output, exit codes.
- Browser walkthrough: login, inspector, terminal, launch with egress, hibernate/wake, pause/resume, checkpoint/fork, build template, persisted login, mobile overflow, zero console errors.

`npm test` output from this repository:

```text
# tests 16
# pass 16
# fail 0
```

## Simulation vs. real Virtax

`HERD_SIMULATE=1`, `npm run demo`, `npm run demo:server` and `npm run test:browser` use `virtax/testing`; nothing else does.

- `virtax/testing` is the **official fake control plane from the Virtax TypeScript SDK**. It speaks the same gRPC services and protobuf messages as a cluster, so the `virtax` client, wire codecs, typed IDs, wait/event logic, error mapping and every Herd call path are exercised unchanged. The fake has no VMM; `Machine.Create`, `Capture`, `Fork`, `Hibernate`, `Wake`, etc. update in-memory state and settle points after 20 ms.
- `src/simulate.ts` adds a command runner behind the fake's `exec` handler. It executes a whitelist of binaries (`python`, `python3`, `node`, `sh`, `bash`, `ls`, `cat`, `grep`, …) as host subprocesses in a per-machine scratch directory, mapping `/workspace` and `/tmp` into it and syncing `/workspace` back to the fake filesystem. `hostname` and `uname -a` are synthesised. Unknown commands exit 127. This is a convenience for demos and tests, **not isolation**.
- In real mode (`HERD_SIMULATE` unset), `src/simulate.ts` is loaded lazily and never imported, so `virtax/testing` is never loaded and no calls are redirected. `src/simulate.ts` is referenced only by simulation, demo and test code.
- Real-mode timings depend on your cluster, image pulls, storage pool and workers. The millisecond numbers printed by the simulation are local fake-cluster timings and should not be read as Virtax benchmarks.

## Limitations and next steps

- **Single active control process.** SQLite WAL plus one process; HA would use an external lease or leader election.
- **No public ingress per sandbox yet.** Commands and files use Virtax's exec and fs; sandboxes are not exposed on public ports or TLS hosts. A gateway data plane on top of `client.port`/`client.host` is a natural next step.
- **One region, one cluster per Herd.** Multi-cluster placement would sit above `clusterInfo()`.
- **Template builds are synchronous.** A long `pip install` holds the HTTP request open (up to the request timeout). An async build job with progress events is planned.
- **Fork copies one boot disk at a time.** For many simultaneous forks from one checkpoint, pre-copying a small pool of disks would remove the copy from the critical path.
- **Metering is resource-seconds, not money.** Rates, invoices and Stripe integration are intentionally left to the operator.
- **No in-guest agent service yet.** Virtax's guest services (`before-capture`, `after-start-from-point`, `after-wake`) would let Herd ask an agent to flush state before checkpoints and reset caches on fork; that is a clean next integration point.

## Repository layout

```
src/               engine, HTTP API, SQLite store, CLI, config, logging, simulation
console/           console HTML, CSS, JS and locally hosted fonts
test/              16 integration tests + helpers
scripts/           demo.ts, demo-server.ts, cluster-smoke.ts, browser-test.mjs
deploy/            systemd unit, env example, Dockerfile
docs/              architecture, demo/video script, submission checklist, screenshot
bin/herd           CLI launcher
```

## License

Apache-2.0. See [LICENSE](LICENSE).
