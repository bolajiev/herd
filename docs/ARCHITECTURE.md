# Herd architecture

Herd is a control plane that turns Virtax primitives into an AI-sandbox service. This document describes what is stored, which Virtax calls are made in which order, and which invariants hold when things fail.

## 1. Components

| Module | Role |
|---|---|
| `src/engine.ts` | All domain logic. Owns the Virtax client, SQLite store, mutexes, lifecycle, metering and reconciliation. |
| `src/db.ts` | Schema and synchronous queries over `node:sqlite` (WAL mode). |
| `src/http.ts` | `node:http` server, explicit routing, auth, validation, idempotency, static console, health, `/metrics`. |
| `src/app.ts` | Composition root: opens DB, connects Virtax or lazily starts simulation, bootstraps the first tenant, reconciles, listens, schedules ticks. |
| `src/validate.ts` | Pure input validation: template/sandbox/fork/exec/file/tenant inputs, egress rules, metadata. |
| `src/locks.ts` | In-process keyed mutex. |
| `src/cli.ts` | HTTP client CLI; no domain logic. |
| `src/simulate.ts` | Demo-only: `virtax/testing` + allowlisted host command runner. Never loaded in real mode. |
| `src/demo/*`, `scripts/*` | Guided demo, seeded demo server, real-cluster smoke test, browser smoke test. |
| `console/*` | Static HTML/CSS/JS console. No build step and no runtime dependencies. |

There is no framework. The service depends at runtime on one package: `virtax@0.1.24`.

## 2. State in SQLite

SQLite is the desired/known state. Virtax is the actual state. `reconcile()` compares the two.

```
tenants (id, name, key_hash UNIQUE, key_prefix, max_sandboxes, max_vcpus, max_memory_mib, max_ttl_seconds, created_at)
templates (id, tenant_id, name, image, command_json, args_json, setup_json, vcpus, memory_mib, disk_gib,
           warm_pool, pin, egress_json, state, point_id, source_machine_id, error, created_at, updated_at,
           UNIQUE(tenant_id, name))
sandboxes (id, tenant_id, template_id, name, state, machine_id, network_id, worker, metadata_json, egress_json,
           ttl_seconds, idle_timeout_seconds, cpus, memory_mib, disk_gib, created_at, last_active_at, expires_at,
           running_since, hibernated_at, deleting_at, deleted_at, error, warm_claimed, forked_from_checkpoint_id,
           billed_until, bill_vcpu_seconds, bill_memory_gib_seconds, bill_disk_gib_seconds)
warm_machines (id, template_id, tenant_id, machine_id, state, sandbox_id, created_at, ready_at, claimed_at)
checkpoints (id, tenant_id, sandbox_id, template_id, point_id, name, pinned, created_at, deleted_at)
idempotency (tenant_id, key, method, path, status, body_json, created_at, PRIMARY KEY(tenant_id, key, method, path))
audit (id, tenant_id, action, subject, detail_json, created_at)
```

Indexes cover sandbox tenant/state, sandbox machine, sandbox template, warm template/state, warm machine, checkpoint sandbox/tenant, and audit tenant/time.

### State machines

**Template**: `building → ready → deleting → (row removed)`, or `building → failed → deleting → (row removed)`.

**Sandbox**: `creating → running ⇄ paused`, `running|paused → hibernated ⇄ running`, any usable state `→ deleting → deleted`, or `→ failed → deleting → deleted`.

**Warm machine**: `warming → ready → claimed → (row removed once the sandbox is deleted)`, `warming|ready → retiring → (row removed)`, or `→ failed → (row removed/retried)`.

`warm_machines.sandbox_id` links a claimed warm machine to its sandbox. Claimed rows are deleted when the sandbox is deleted or fails, so they never count toward the pool.

### Cluster labels

Everything Herd creates on Virtax carries labels:

| Object | Labels |
|---|---|
| Bake machine | `herd.managed=true`, `herd.kind=template`, `herd.template=<id>`, `herd.tenant=<id>` |
| Template point | `herd.managed=true`, `herd.kind=template-point`, `herd.template=<id>`, `herd.tenant=<id>` |
| Warm machine | `herd.managed=true`, `herd.kind=warm`, `herd.template=<id>`, `herd.warm=<id>`, `herd.tenant=<id>` |
| Sandbox machine | `herd.managed=true`, `herd.kind=sandbox`, `herd.template=<id>`, `herd.sandbox=<id>`, `herd.tenant=<id>` (+ `herd.warm` if claimed) |
| Checkpoint point | `herd.managed=true`, `herd.kind=checkpoint`, `herd.checkpoint=<id>`, `herd.sandbox=<id>`, `herd.template=<id>`, `herd.tenant=<id>` |
| Sandbox network | `herd.managed=true`, `herd.kind=sandbox-network`, `herd.sandbox=<id>`, `herd.template=<id>`, `herd.tenant=<id>` |

Only objects with `herd.managed=true` are considered for garbage collection. Copies of boot disks made by `image.point` do not carry labels; the engine tracks their disk IDs until they are attached to a machine (`machine.remove(..., {disks: "all"})` owns them afterwards), and removes an unattached copy when a create/fork fails before machine creation.

## 3. Sequence: building a template

```mermaid
sequenceDiagram
    participant C as Client
    participant E as HerdEngine
    participant D as SQLite
    participant V as Virtax

    C->>E: POST /v1/templates
    E->>D: INSERT templates state=building
    E->>V: Image.Oci(image) waits until disk ready
    E->>V: Disk.Get(boot disk) (record disk_gib)
    E->>V: Machine.Create(from image, labels kind=template, cpus, memory)
    E->>D: UPDATE templates.source_machine_id
    E->>V: Machine.Get/Until running
    loop setup commands
        E->>V: Machine.Exec(cmd)
        alt non-zero exit
            E->>E: failTemplate -> destroy machine, remove points, state=failed
            E-->>C: 422 template_setup_failed (stdout/stderr tail)
        end
    end
    E->>V: Machine.Capture(wait=true, labels kind=template-point)
    E->>D: UPDATE templates.point_id
    opt pin=true
        E->>V: Point.Pin(point) all workers
    end
    E->>V: Machine.Stop(wait=true); Machine.Remove(disks=all)
    E->>D: UPDATE templates state=ready, source_machine_id=null
    E->>E: ensureWarmPool(template) (under tpl:<id> lock)
    E-->>C: 201 template
```

Failure at any step calls `failTemplate()`: it destroys the bake machine if it exists, removes the point by ID and any leftover points labelled for the template, removes `source_machine_id`/`point_id`, and sets `state=failed` with the error message. A failed template consumes no warm capacity.

## 4. Sequence: warm claim

```mermaid
sequenceDiagram
    participant C as Client
    participant E as HerdEngine
    participant D as SQLite
    participant V as Virtax

    C->>E: POST /v1/sandboxes
    E->>D: resolve template (id or name, tenant scoped)
    E->>D: BEGIN IMMEDIATE; check quota; INSERT sandbox state=creating; COMMIT
    E->>D: claimWarm(template, sandbox, now) UPDATE ... RETURNING one ready row
    alt claimed row exists
        E->>V: Machine.Get(warm machine)
        alt running
            E->>D: UPDATE sandbox.warm_claimed=1 later
        else missing / not running / wrong kind
            E->>V: destroy machine if any
            E->>D: delete warm row; fall back to cold clone
        end
    end
    E->>V: Network.Create(name=herd-<sandbox>, labels)
    E->>D: UPDATE sandboxes.network_id
    alt warm path
        E->>V: Machine.AddDevice(net main, network, egress)
        E->>V: Machine.Update(name, labels kind=sandbox, sandbox=id)
    else cold path
        E->>V: Point.Get(template.point_id) + Image.Point (wait point, Disk.Copy, wait copy)
        E->>V: Machine.Create(from copied disk, net main with egress, labels kind=sandbox)
    end
    E->>V: Machine.Until running (if not already)
    E->>D: UPDATE sandbox state=running, machine_id, network_id, worker, timestamps
    E->>E: background ensureWarmPool(template) after a claim
    E-->>C: 201 sandbox
```

Properties:

- The claim itself is a single SQL statement (`UPDATE … WHERE id = (SELECT … LIMIT 1) AND state='ready' RETURNING *`), so concurrent creates cannot claim the same warm machine.
- A warm machine has no network device. It joins no tenant or shared network while idle. The network is created per sandbox and hotplugged only after the claim.
- If the warm machine is unusable, it is retired and the request proceeds as a cold clone. The client still gets a working sandbox.
- If anything fails after the sandbox row is inserted, cleanup removes the copied disk (if unattached), machine (with disks) and network, deletes any claimed warm row, and marks the sandbox `failed` with the error. The API returns the mapped error.
- A failed sandbox stops counting against quota; `DELETE /v1/sandboxes/:id` clears the record.

## 5. Sequence: warm pool fill

`ensureWarmPool` holds the template lock (`tpl:<id>`), which it shares with `DELETE /v1/templates/:id`. It re-reads the template row inside the lock.

1. If the template is not `ready`, has no point or `warm_pool == 0`, return.
2. If a previous fill failed and `now < warmRetryAt`, skip until cooldown.
3. In one synchronous pass, compute `have = ready + warming`. Insert `warm_pool - have` rows in `warming`. If `have > warm_pool` (pool size lowered), retire ready machines beyond the target.
4. Spawn all new rows concurrently, each:
   - `Point.Get(template point)` → `Image.Point` (wait point, copy boot disk, wait copy)
   - `Machine.Create(from copy, labels kind=warm, warm=<id>, template=<id>, tenant=<id>)`
   - store `machine_id` on the warm row
   - wait for `running`
   - check again that the template still exists, is `ready`, the warm row is still `warming`, and `ready < warm_pool`; if not, destroy the machine and delete the row
   - mark `ready` with `ready_at`
5. Failures destroy the copied disk or machine, delete or mark the row `failed`, and set the template's retry time to `now + HERD_WARM_RETRY_MS`.

Because rows are reserved synchronously as `warming`, a tick, a claim-triggered refill and a concurrent reconcile cannot overfill the pool. Because the same template lock serializes deletion, a deleted template cannot have a warm machine appear after its cleanup.

## 6. Sequence: checkpoint and fork

Checkpoint (`POST /v1/sandboxes/:id/checkpoints`) runs under `sbx:<id>`:

1. Validate the sandbox is usable. If hibernated, wake it (with `last_active_at` and metering settled). Paused is allowed.
2. Generate `ckp_…`; call `machine.capture({ name, labels: checkpoint=<ckp>, sandbox, template, tenant }, { wait: true })`.
3. Optionally `point.pin(point)`. If pinning fails, remove the point and fail the request.
4. Insert the checkpoint row. If the insert fails, remove the point.
5. Audit and count.

Fork (`POST /v1/sandboxes/:id/fork`):

```mermaid
sequenceDiagram
    participant C as Client
    participant E as HerdEngine
    participant D as SQLite
    participant V as Virtax

    C->>E: fork(source, checkpoint_id? / ttl? / idle? / metadata?)
    alt no checkpoint_id
        E->>E: capture a fresh checkpoint on source
    else checkpoint_id given
        E->>D: get checkpoint; must belong to tenant and source sandbox, not deleted
    end
    E->>D: BEGIN IMMEDIATE; check quota; INSERT fork sandbox state=creating; COMMIT
    E->>E: mutex ckp:<id>
    E->>V: Point.Get(checkpoint point)
    E->>V: Image.Point (copied boot disk, waited)
    E->>E: release ckp:<id>
    E->>V: Network.Create(herd-<fork>, labels)
    E->>V: Machine.Create(from copied disk, net main with source egress, labels)
    E->>D: UPDATE fork state=running, machine_id, network_id, worker, forked_from_checkpoint_id
    E-->>C: 201 fork sandbox
```

- The checkpoint lock is shared with `DELETE /v1/checkpoints/:id`, so the point cannot be removed between reading it and copying its boot disk.
- The fork inherits the source's shape, egress policy, template and (unless overridden) TTL/idle settings; metadata is merged with the source's.
- A fork is a cold clone from the checkpoint point (`warm_claimed=false`), gets its own network, and does not touch the source.
- On failure the copied disk, machine and network are cleaned up and the row is marked `failed`.

## 7. Deletion semantics

**Sandbox**: `deleteSandbox` takes `sbx:<id>`, settles metering, sets `state=deleting`, then:

1. `destroyMachine(machine_id)` — reads the machine; if running/paused, `stop(wait=true)`; if stopped/hibernated, removes directly with `disks: "all"` (boot disk + any other attached disks). Missing machines are treated as already removed.
2. `destroyNetwork(network_id)` — removes the sandbox network. If the machine were still attached, Virtax refuses with `network-in-use`; the error leaves the row in `deleting` for retry.
3. Deletes any warm row claimed by this sandbox.
4. Sets `state=deleted`, `deleted_at`, clears worker/error. The row is kept for usage history.

If a step fails, the sandbox stays `deleting`. The lifecycle tick retries `deleting` rows, and startup reconciliation finishes them after a crash.

**Checkpoint**: `deleteCheckpoint` takes `ckp:<id>`, calls `point.remove`, marks `deleted_at`. Already-deleted or foreign checkpoints return `404`.

**Template**: `deleteTemplate` takes `tpl:<id>`. It refuses with `409 template_in_use` while any sandbox of that template is in `creating`, `running`, `paused`, `hibernated` or `deleting`. Otherwise:

1. Mark `deleting`.
2. For every warm row (of any state), destroy its machine with disks if a machine ID is known, then delete the row.
3. Remove all of the template's checkpoint points and mark those checkpoints deleted.
4. Remove the template point.
5. Delete the template row and audit.

A failure mid-way leaves the template in `deleting`; retrying `DELETE` or calling reconciliation resumes the idempotent cleanup (`destroy*` treat missing resources as success).

## 8. Lifecycle tick

`tick()` is serialized (one in-flight tick at a time). It runs every `HERD_TICK_MS`:

1. **Meter** every sandbox in `creating/running/paused/hibernated/deleting` under its own `sbx:` lock, settling elapsed time at `now`.
2. **Retry deletions** stuck in `deleting`.
3. **Expire TTLs**: sandboxes with `expires_at <= now` in running/paused/hibernated → delete (`reason=ttl`).
4. **Idle hibernate**: running/paused sandboxes with `idle_timeout_seconds > 0` and `now - last_active_at >= idle_timeout_seconds * 1000` → hibernate (`reason=idle`). Re-checked inside the lock.
5. **Refill warm pools** for ready templates.
6. **Reconcile** when due: `now - lastReconcileAt >= HERD_RECONCILE_MS`; if startup reconciliation has not succeeded yet, retries on `min(HERD_RECONCILE_MS, 5s)`.

The tick returns a `TickReport` (metered count, expired, idle hibernated, deleting retried, warm targets, errors) used by tests and debugging.

## 9. Reconciliation

`reconcile(initial)` returns a `ReconcileReport` and is safe to run at startup, periodically and from `POST /v1/admin/reconcile`.

Order matters:

1. **Templates**: `deleting` → finish delete; `building` → `failTemplate("interrupted")`.
2. **Sandboxes**: `deleting` → finish delete; `creating` when `initial` → fail (a create cannot survive the process that was placing it).
3. **Warm rows**:
   - `retiring` or `failed` → destroy machine if any, delete row.
   - `claimed` whose sandbox is missing/deleted/failed → destroy machine, delete row.
   - `warming` with no machine ID: on startup, or older than twice the wait timeout, delete the row.
4. Read `machine.list({ labels: { "herd.managed": "true" } })` and `network.list(...)`.
5. **Missing machines**: each active sandbox whose machine is not in the list → mark `failed`, remove its network, delete claimed warm row. Sandboxes whose machine is `stopped` → destroy the machine and network and mark `failed`.
6. **Sync drift**: if a machine's phase or worker no longer matches the sandbox row (for example a change made by an operator), update the row. (Only running/paused/hibernated are expected for active sandboxes; stopped was handled above.)
7. **Warm health**: a ready warm row whose machine is missing or not `running` → retire and delete. On startup (`initial`), a `warming` row with a machine ID is a spawn interrupted between `Machine.Create` and marking ready: if the machine is running and the template still wants the slot, the row is promoted to `ready` (`warm.promoted`, `report.promoted_warm`); otherwise it is retired and the pool later refilled. Periodic reconciles leave in-flight `warming` rows to the spawn that owns them.
8. **Garbage collect**: compute expected machine IDs (active sandbox machines + warm rows in warming/ready + claimed warm rows whose sandbox is active) and expected network IDs (active sandboxes). Destroy every listed herd-labelled machine not expected, then every listed herd-labelled network not expected. Machines before networks so networks are free. Unmanaged machines/networks are never listed.
9. **Top up warm pools**.

`destroyMachine` returning `false` (already gone) does not count as an orphan removal.

Reconcile errors are collected per item, logged, and returned in `report.errors`; one bad resource does not abort the rest. If listing the cluster fails, reconcile throws a mapped `503`/`502` and leaves the last known state untouched. `/readyz` stays unready until a reconcile succeeds, and the tick retries.

## 10. Concurrency and locks

| Lock key | Held by | Serializes against |
|---|---|---|
| `sbx:<sandbox>` | create completion? no — delete, hibernate, wake, pause, resume, exec, file read/write, checkpoint, fork checkpoint capture, meter settle, reconcile failure/deletion, tick transitions | Every other state change, exec or metering on that sandbox |
| `tpl:<template>` | `ensureWarmPool` (all fills), `deleteTemplate` | Pool refill vs. template delete, concurrent fills |
| `ckp:<checkpoint>` | reading a checkpoint point + copying its disk in `forkSandbox`; `deleteCheckpoint` | Checkpoint deletion vs. fork copy |
| idempotency composite key | HTTP idempotent route wrapper | Concurrent identical idempotent requests |
| SQLite `BEGIN IMMEDIATE` | quota check + sandbox insert | Concurrent quota checks across keys |

Locks are keyed so different sandboxes execute, fork and delete concurrently. No lock is held across another await except while performing Virtax calls that belong to that object's operation. Since Node is single-threaded, synchronous SQLite transactions never interleave.

Sandbox creation is not under `sbx:<id>` because the row does not exist until insertion and no other request knows its ID yet. Concurrent deletion of a template while a client creates a sandbox against it is resolved safely: either the delete sees the new row and refuses, or the create fails cleanly and removes any partial resources.

## 11. Metering math

Let `state(t)` be the sandbox state on interval `(billed_until, now]`:

- `running`: `vcpu += cpus * Δt`, `memory += (memory_mib/1024) * Δt`, `disk += disk_gib * Δt`
- `paused`: `memory += (memory_mib/1024) * Δt`, `disk += disk_gib * Δt`
- `hibernated`: `disk += disk_gib * Δt`
- `deleting`: `disk += disk_gib * Δt`
- `creating`, `failed`, `deleted`: no accrual

`billed_until` is set to the transition time on every change and to `now` on every tick. If the server is down for `T` seconds, the next tick after restart settles `T` seconds using the persisted last state (or, if a sandbox was created and never completed, `creating` accrues nothing). Usage is stored as floating-point seconds/byte-scaled values and rounded to 3 decimals in API responses. `disk_gib` is read from the template's boot disk via `disk.get` at build time (1 GiB in the fake).

## 12. HTTP layer details

- Body limit: 2 MiB JSON, 4 MiB file PUT, 1 KiB for no-body lifecycle POSTs that still need draining.
- JSON parse errors → `400 invalid_json`; oversized bodies → `413 payload_too_large`.
- Auth failure → `401 unauthorized` with `WWW-Authenticate: Bearer`; admin endpoints without a matching key → `403 admin_required`.
- Idempotency keys: 1–128 chars of `[A-Za-z0-9_.:-]`. Responses stored only for 2xx; replays send the stored status/body with `Idempotent-Replayed: true`. Invalid keys are rejected before work starts.
- Request logging: `text` or JSON per line with method, path, status, duration and request ID. `/healthz`, `/readyz` and `/metrics` log at debug.
- Console static files are served only from `HERD_CONSOLE_DIR`; path traversal and NUL bytes are rejected. The console HTML gets a restrictive CSP (`default-src 'self'`, scripts limited to self, `style-src 'self' 'unsafe-inline'` for JS-set bar widths, `frame-ancestors 'none'`). All fonts are local.
- The console stores the API key in `localStorage` by design for a self-hosted single-user demo; a production UI would use short-lived sessions.

## 13. Error mapping

Virtax `VirtaxError.failure.class` maps to HTTP statuses:

| Virtax class | Herd HTTP | Herd error code |
|---|---:|---|
| `invalid` | 400 | `virtax_invalid` |
| `missing` | 404 | `virtax_missing` |
| `conflict` | 409 | `virtax_conflict` |
| `exhausted` (for example `no-room`) | 503 | `virtax_exhausted` |
| `forbidden` | 403 | `virtax_forbidden` |
| `unavailable` (no leader, timeout) | 503 | `virtax_unavailable` |

The response includes `details.virtax_code` and the failure's fields. Command non-zero exit codes are not API errors: `exec` returns `200` with `exit_code`.

## 14. Observability

`GET /metrics` exposes Prometheus text:

- `herd_sandboxes{state}` — creating, running, paused, hibernated, failed (deleted rows excluded).
- `herd_templates{state}`
- `herd_warm_machines{template,state}` — ready, warming, claimed, retiring, failed.
- `herd_usage_vcpu_seconds{tenant}`, `herd_usage_memory_gib_seconds{tenant}`, `herd_usage_disk_gib_seconds{tenant}`
- `herd_operations_total{operation}` — template ready/failed, warm ready/failed, sandbox create warm/cold, exec, checkpoint, fork, hibernate, idle hibernate, wake, delete, expire, fail, reconcile orphans.
- `herd_cluster_workers`, `herd_cluster_machines`, `herd_cluster_memory_bytes{kind=total|in_use}`, `herd_cluster_pool_bytes{kind=total|used}` (from the cached cluster snapshot).
- `herd_ready` (1 after a successful reconcile), `herd_last_tick_timestamp_seconds`.

Audit events are stored for every meaningful transition and exposed via `GET /v1/activity` and the console. Each includes tenant, action, subject and a small detail object (no secrets).

## 15. Security notes

- Each sandbox has its own Virtax network with no other members. Default egress is `false`; rules are validated (at most 32 rules, CIDR syntax, protocol, ports 1–65535) and passed unchanged to Virtax, which enforces them.
- The template bake machine has **no network device**, so unauthenticated images cannot be used to scan the cluster network even during setup. Registry pulls happen through Virtax's disk-from-image path, not from inside the machine.
- Herd API keys are random 192-bit values (`hrd_` + base64url); only SHA-256 hashes are stored. Admin access requires a separate static key.
- The admin and tenant APIs are separate checks; the admin key is never accepted as a tenant key.
- Exec commands, files and metadata are tenant-scoped by ID lookup; cross-tenant requests return `404`.
- Simulation mode is unauthenticated only in the sense that it uses a known demo key; the simulated command runner is **not** an isolation layer and must only be used locally for demos (`HERD_HOST` defaults to loopback).
