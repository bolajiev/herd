# Herd demo video (HyperFrames)

Editable HyperFrames project for the 1 min 43 s screen-recorded demo at `herd-demo.mp4` and `../docs/herd-demo.mp4`.

## Structure

```
index.html                 root timeline (103 s, 1920x1080, 30 fps)
compositions/title.html    0:00–0:07.2  designed title + rising herd pens
compositions/terminal-a.html 0:07.2–0:28.9  real terminal capture + captions + evidence rail
compositions/ui-demo.html  0:28.9–1:18.8  real browser capture, 6 retimed segments + captions
compositions/terminal-b.html 1:18.8–1:35.2  terminal capture, engine/safety steps
compositions/end.html      1:35.2–1:42.7  proof ledger + run commands
assets/terminal.mp4        raw terminal capture, 1920x1080 @ 30 fps, H.264
assets/ui.mp4              raw browser capture, 1600x900 @ 30 fps, H.264 (scaled to 1680x945)
assets/gsap.min.js         local GSAP 3.15
assets/fonts/              Bricolage Grotesque, IBM Plex Sans, IBM Plex Mono
```

Raw captures and timing logs live outside the project in `../recordings/` (git-ignored).

## Rebuild

```sh
cd herd-demo
npx --yes hyperframes check
npx --yes hyperframes preview --background      # http://127.0.0.1:3003
npx --yes hyperframes render --quality looks -o herd-demo.mp4
```

The final file keeps the project-folder name per house style. Copy it to `../docs/herd-demo.mp4` for the submission copy.

## Footage

- Terminal: `scripts/demo.ts` in simulation mode, recorded under Xvfb with zutty at 1920x1080 and `ffmpeg -f x11grab`. Timing markers (`DEMO_TIMING_FILE`) were used to compute trims.
- Browser: seeded `scripts/demo-server.ts` driven by Playwright/Chromium with a 1600x900 viewport recorded via Playwright's `recordVideo` (VP9), then converted to H.264. A small DOM cursor overlay was injected so pointer movement is visible; every click and keystroke is real. The capture walked login → inspector → Python exec → hibernate/auto-wake → checkpoint/fork → launch with egress allow list → build template.
- The right-hand rail discloses simulation mode for the entire runtime; the end card repeats it.

## Intentional warnings

- `film_silent` — no music or voiceover source was available; the demo is captioned and silent by design.
- `nested_media_start_basis_ambiguous` ×5 — the UI scene uses multiple trimmed `<video>` clips with nonzero local `data-start`; this is correct in HyperFrames (local to the sub-composition) and verified in snapshots around every segment boundary.
