# Demo video script

The deliverable is a screen-recorded demo, **1 min 43 s** (limit: 3 minutes), at [`docs/herd-demo.mp4`](herd-demo.mp4), with a synth music bed and sound effects. The editable HyperFrames project lives in [`../herd-demo/`](../herd-demo/) and its `herd-demo.mp4` render is the same file.

> **Recording disclosure:** the environment this was built in has no `/dev/kvm`, so the footage was captured in Herd's simulation mode: the official `virtax/testing` control plane over the real gRPC protocol, plus a local allowlisted scratch runner for commands. The video says so on screen throughout. Real-cluster code paths and a `npm run smoke:cluster` script are included and tested at the API level; see the README for how real and simulated modes differ.

## What the viewer sees

| Time | Scene | Source | What it proves |
|---|---|---|---|
| 0:00–0:07 | Title | HyperFrames | Problem and product in one frame: warm sandboxes, ready before an agent asks; pens rise into a live herd. |
| 0:07–0:29 | CLI + HTTP API | Real terminal capture (`recordings/terminal-raw.mp4`) | Template baked, captured, pinned, cooked into two warm machines. Three concurrent agents: two warm claims, one cold clone, three networks. Real Python command + file round trip. Hibernate then auto-wake on another worker. Checkpoint with memory and fork into a fresh machine/network. |
| 0:29–1:19 | Console | Real browser capture (`recordings/ui-raw.webm`, scaled/retimed) | Sign in. Live herd strip and sandbox list. Inspector: run Python, hibernate, run `hostname` to auto-wake, capture a pinned checkpoint, fork it. Launch a new sandbox with an egress allow list. Build a new template from the dialog; warm pool refills. |
| 1:19–1:35 | Engine + safety | Terminal capture, second segment | Tenant quota returns 429; cross-tenant read returns 404. Idle timeout hibernates, TTL deletes VM + disks + network while keeping history. Orphan resources are reconciled by labels. Metering and Prometheus output. |
| 1:35–1:43 | End card | HyperFrames | Proof: 16 passing integration tests over real HTTP and the gRPC wire protocol, coverage list, official `virtax` 0.1.24 SDK, run commands. Disclosure repeated. |

The frame system uses Herd's own console palette and typography (deep pine `#0d2824`, chalk `#eef3f1`, marigold `#f2b33d`, cobalt `#5f7cff`, Bricolage Grotesque + IBM Plex). Footage sits in a 1680×945 window with a 240 px evidence rail and a 135 px caption band so captions never cover the UI or the newest terminal lines.

## Narration / caption beats

The video is captioned; it has no voiceover. If you want to narrate over it, these are the beats (≈ 250 words, fits comfortably under 3 minutes when paused):

1. **0:00** — "Agents need a clean machine in milliseconds, not a cold boot. Herd is a sandbox control plane built on Virtax."
2. **0:07** — "Herd bakes an image once: run setup, capture a point with memory, pin it across workers, then keep pre-booted machines waiting. Three agents arrive together and get two warm claims and one cold clone, each on its own private network."
3. **0:14** — "Commands and files go through Virtax's exec and fs APIs. Hibernate frees the worker. The next command wakes the sandbox somewhere else. Checkpoint captures memory and disk as a point; forking it creates a fresh machine and network while the source keeps running."
4. **0:29** — "The console is the same API in a browser. Here the inspector runs Python, hibernates, and wakes the sandbox with `hostname`. A checkpoint is pinned, then forked. Launching with an allow list emits ordered Virtax egress rules — only `203.0.113.0/24:443`, then deny everything. Building a template from the dialog bakes, pins, and warms two machines for the next tasks."
5. **1:19** — "Under the hood: SQLite holds desired state and a keyed mutex protects each object. Quotas are atomic; tenants cannot see each other. Idle sandboxes sleep; TTL deletes the VM, disks, and network. On startup, reconciliation removes herd-labelled orphans the database does not know and leaves live sandboxes alone. Metering bills vCPU only while running, memory while paused, and disk until deletion, and exports it to Prometheus."
6. **1:35** — "Sixteen integration tests pass over real HTTP and the gRPC wire protocol, and the browser walkthrough passes with zero console errors. Herd is Apache-2.0 and runs against a real cluster with `npm start`."

## Rebuilding the footage

Prerequisites: Node 22.18+, `ffmpeg`, Xvfb + zutty (or any terminal), Chromium (Playwright cache or `HERD_CHROMIUM`), Playwright Core (`npm install`).

```sh
# 1. Full automated tests and browser walkthrough
npm run typecheck
npm test                      # 16/16
npm run test:browser          # needs Chromium; zero console errors

# 2. Guided terminal demo (used for the footage with DEMO_PAUSE_MS=550)
npm run demo
#    HERD_DEMO_KEEP=1 leaves the seeded server running for exploration.

# 3. Raw terminal capture, 1920x1080 @ 30fps, inside Xvfb + zutty
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &
DISPLAY=:99 zutty -font DejaVuSansMono -fontsize 26 -geometry 120x35 \
  -bg '#0d2824' -fg '#eef3f1' -cr '#f2b33d' \
  -e sh -c 'cd /path/to/herd && DEMO_PAUSE_MS=550 HERD_PORT=7791 node --no-warnings=ExperimentalWarning scripts/demo.ts; sleep 30' &
ffmpeg -y -f x11grab -framerate 30 -video_size 1920x1080 -i :99 \
  -c:v libx264 -preset ultrafast -crf 16 -pix_fmt yuv420p recordings/terminal-raw.mp4

# 4. Raw browser capture (1600x900, scaled into HyperFrames). The script starts the seeded simulation server itself.
node scripts/capture-ui.mjs   # walks login -> inspect -> Python + hibernate/wake -> checkpoint/fork
#    -> launch with egress allow list -> build template -> overview.
#    Writes recordings/ui-raw.webm and recordings/ui-timing.json.
ffmpeg -y -i recordings/ui-raw.webm -an -r 30 -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p \
  -movflags +faststart herd-demo/assets/ui.mp4

# 5. Render the edit (audio assets are already in herd-demo/assets/audio; resolve copies live in herd-demo/.media)
cd herd-demo
npx --yes hyperframes check
npx --yes hyperframes render --quality looks -o herd-demo.mp4
```

The raw sources are in `recordings/` (ignored by git because they are large); the trimmed, compressed media used by the HyperFrames project are in `herd-demo/assets/` (`terminal.mp4`, `ui.mp4`).

## Timing reference (raw terminal capture)

Measured with `DEMO_TIMING_FILE`; ffmpeg capture start is ~0.6 s before the zutty window paints.

| Step | Raw time (s) | Segment local time (s) |
|---|---:|---:|
| Header + health | 4.53–6.82 | 0.02–1.86 |
| Bake template + warm pool | 6.82–9.43 | 1.86–3.94 |
| Three concurrent arrivals | 9.43–11.00 | 3.94–5.20 |
| Exec + files | 11.00–18.22 | 5.20–10.98 |
| Hibernate + auto-wake | 18.22–24.11 | 10.98–15.69 |
| Checkpoint + fork | 24.11–31.63 | 15.69–21.70 |
| Quota + tenant isolation | 31.72–35.51 | 0.08–4.29 |
| Idle sleep + TTL | 35.51–41.01 | 4.29–10.40 |
| Orphan reconciliation | 41.01–44.10 | 10.40–13.83 |
| Usage + Prometheus | 44.10–46.41 | 13.83–16.40 |

## Why the edit is structured this way

- **Real footage, not mockups.** Both the terminal and the browser are recorded from the actual project. Only title, evidence frame, captions and end card are drawn in HyperFrames.
- **Sound.** A 42 s local synth score ("clean tech underscore", reused from the media-use cache) runs as three crossfaded copies across the edit, under a sparse layer of UI clicks, confirmation pops, soft chimes and short transition whooshes aligned to real actions and scene cuts. There is no voiceover; captions and the product's own output carry the words. Music sits at 0.58 gain; clicks, pops, chimes and whooshes are short transients above the bed. The final MP4 measures **−20.9 LUFS**, **−1.2 dBFS true peak**, **0 clipped samples**, with detected onsets matching the four scene cuts and the main UI confirms.
- **The disclosure is always visible** in the evidence rail so nobody mistakes the local simulation for KVM hardware.
