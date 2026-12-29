# Hackathon submission checklist

**Event:** [virtax Holiday Hackathon](https://virtax.dev/hackathon/) by boxd / Virtax
**Deadline:** 2 January 2027, 23:59 CET
**Category:** Apps on top → AI sandboxes
**Project:** **Herd** — warm, isolated AI sandboxes on Virtax
**License:** Apache-2.0
**Public source:** <https://github.com/bolajiev/herd>
**Project site:** <https://bolajiev.github.io/herd/>
**Demo video:** [`docs/herd-demo.mp4`](herd-demo.mp4) (1 min 43 s, under the 3-minute limit)

## What is submitted

| Item | Where | Status |
|---|---|---|
| Source code | public repo: <https://github.com/bolajiev/herd> (local workspace `/root/vix`) | Complete, Apache-2.0, pushed |
| Project site | <https://bolajiev.github.io/herd/> (GitHub Pages from `docs/`) | Live |
| README with architecture, API, configuration and run instructions | `README.md` | Complete |
| Deep architecture notes | `docs/ARCHITECTURE.md` | Complete |
| Screen-recorded demo up to 3 minutes | `docs/herd-demo.mp4` (editable project in `herd-demo/`) | Rendered, 1:42.77, H.264 1080p30 + AAC stereo, 15.1 MB, scored |
| Real-cluster smoke test | `scripts/cluster-smoke.ts` (`npm run smoke:cluster`) | Included; needs a Virtax cluster to run |
| Automated tests | `test/` (16 tests), `scripts/browser-test.mjs` | Pass locally: 16/16 + browser walkthrough |
| Guided simulation demo | `npm run demo`, `npm run demo:server` | Pass locally |
| Deployment helpers | `deploy/herd.service`, `deploy/herd.env.example`, `deploy/Dockerfile` | Included |

## Engineering claims and how to verify them

| Claim | Verification |
|---|---|
| Uses the official Virtax SDK and real gRPC calls | `package.json` depends on `virtax@0.1.24`; only `src/simulate.ts` and tests import `virtax/testing`; real mode lazily loads simulation and never imports it |
| 16 integration tests pass | `npm run typecheck && npm test` → 16 pass, 0 fail (~32 s) |
| Browser walkthrough passes with zero console errors | `npm run test:browser` (needs Chromium; `HERD_CHROMIUM` or `npx playwright install chromium`) |
| Ledger of metering by state (running/paused/hibernated/deleted) | `test/lifecycle.test.ts` with an injected clock; table in README / `docs/ARCHITECTURE.md` |
| Idle hibernation and TTL delete machine + disks + network | `test/lifecycle.test.ts`; observed in `npm run demo` step 8 and in the video |
| Quotas enforced atomically (sandboxes, vCPUs, memory) and TTL capped | `test/templates-sandboxes.test.ts` |
| Idempotency survives concurrent retries | `test/templates-sandboxes.test.ts` concurrent `Idempotency-Key` test |
| Crash recovery preserves live sandboxes and checkpoints, finishes deletes, fails half-built templates, removes orphans and refills the warm pool | `test/reliability.test.ts` (simulated crash + restart on the same SQLite file) |
| Warm claims are atomic and unusable warm machines fall back to cold clones | `db.claimWarm` single `UPDATE … RETURNING`; covered by `test/templates-sandboxes.test.ts` |
| Per-sandbox network + egress rules are applied at claim time | `test/templates-sandboxes.test.ts` inspects the Virtax machine/network device and network membership |
| Real cluster path works | `npm run smoke:cluster` (requires `VIRTAX_API` / `VIRTAX_API_KEY`; not run here because this environment has no KVM/cluster) |

Last local verification (28 December 2026):

```text
$ npm run typecheck        # clean
$ npm test                 # tests 16, pass 16, fail 0 (34.1 s)
$ npm run test:browser     # Browser test passed (7/7 checks; zero console errors, mobile overflow <= 1 px)
$ npm run demo             # exit 0, 10 steps, metrics + lifecycle timing printed (134 lines)
$ npx hyperframes check    # herd-demo project: 0 errors, 5 explained warnings; MP4 rendered 102.77 s
$ npx hyperframes audio herd-demo.mp4 --json   # -20.9 LUFS, -1.2 dBFS true peak, 0 clipped samples
```

## Constraints of the build environment (stated plainly)

- **No `/dev/kvm`** on the build host, so no real Virtax cluster could be installed or benchmarked here. The video and live demo run in **simulation mode** (`virtax/testing` official in-memory control plane, same gRPC services/messages as a cluster, plus a local allowlisted scratch command runner). The simulation is clearly labelled in the UI, terminal, README, video rail and captions.
- Real-mode code is the same engine, HTTP server, SQLite store and `virtax` client; simulation affects only where the client dials and how `exec` behaves. Real-cluster timings and KVM behavior were not measured in this environment; do not treat simulation timings as Virtax benchmarks.
- The video carries a local synth score plus UI/terminal sound effects (captioned, no voiceover). Final MP4 audio measures −20.9 LUFS integrated, −1.2 dBFS true peak, zero clipped samples (see `herd-demo/REVIEW.md` and `docs/VERIFICATION.md`).

## Required actions that only the team can do

These need the human's accounts / personal details and were **not** performed by the coding agent:

1. **Join the boxd Discord** (https://discord.gg/ka46ermEUB) and the `#virtax-hackathon` channel — every team member must join.
2. **Star the Virtax repository** (https://github.com/boxd-sh/virtax) from each team member's GitHub account. Done from the build environment's signed-in account `bolajiev` on 28 Dec 2026 (verified `204`); each other team member must star it from their own account.
3. **Register the team** at https://virtax.dev/hackathon/#register with team name, members (1–4), contact email, and contact's country. This cannot be done without the human's contact and country.
4. **Source is published** at <https://github.com/bolajiev/herd> with the project site at <https://bolajiev.github.io/herd/> (done).
5. **Upload / share the demo video** as instructed by the organizers. Use `docs/herd-demo.mp4` (1:43, 15.1 MB, with music and sound effects) or link <https://bolajiev.github.io/herd/#demo>. If the form asks for a video link instead of a file, upload it to YouTube/Vimeo/Drive as unlisted and share that link.
6. If a real cluster is available, optionally run `VIRTAX_API=... VIRTAX_API_KEY=... npm run smoke:cluster` and record its output as extra evidence of on-cluster behavior.

## Suggested short submission description

> **Herd** is a self-hosted sandbox control plane for AI agents on Virtax. It bakes OCI images into pinned points, keeps warm pools of booted microVMs, hands each task its own network with egress rules, and turns checkpoints with memory into fresh forked sandboxes. Around that it adds tenants, atomic quotas, idempotent creates, idle-to-hibernate, TTL cleanup, per-state metering, Prometheus metrics, a browser console, CLI, and label-driven crash reconciliation. Built on the official `virtax` SDK, with 16 integration tests, a browser walkthrough, and a real-cluster smoke test.

## Judges' 30-second path

```sh
npm install
npm run demo          # full engineering story in ~45 s
npm run test:browser  # optional UI walkthrough (Chromium)
# or on a real cluster:
VIRTAX_API=https://api.example.com VIRTAX_API_KEY=... npm start
```
