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
assets/audio/bgm.wav       local synth score, 42 s (reused from media-use cache; 3 crossfaded copies in index.html)
assets/audio/sfx-*.mp3     click, pop, chime, whoosh from the bundled media-use SFX library
.media/                    media-use ledger records for the resolved audio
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

## Sound

- **Music:** `bgm.wav` is the "original local synth score, clean tech underscore" reused from the media-use cache (`resolve --type bgm --reuse efc056c46bf8797d`). It is 42 s long, so `index.html` mounts it three times: 0–42 s, 41.85–83.85 s and 83.7–102.77 s, each crossfaded, at 0.58 gain.
- **Effects:** `sfx-click.mp3` (Quiet short click), `sfx-pop.mp3` (Notification chime), `sfx-chime.mp3` (Soft melodic chime), `sfx-whoosh.mp3` (Short whoosh), all from the bundled media-use SFX library. 24 placements are in `index.html`, timed so their first strong transient lands one frame after the on-screen action. Register clicks, confirmation pops/chimes, and four short whooshes on the scene cuts (title→CLI, CLI→console, console→engine, engine→end card).
- **Mix:** no voiceover. Levels were checked with a local offline mix before rendering and measured on the final MP4 with `npx hyperframes audio` / `ebur128`.
- **Final mix (measured on `herd-demo.mp4`):** −20.9 LUFS integrated, loudness range 8.9 LU, −1.2 dBFS true peak, 0 clipped samples; AAC stereo 48 kHz. No silent gaps besides a 0.25 s soft start and two ~0.4 s phrase breaths at the loop joins. Click/pop/chime onsets land about one frame after their visual targets.

## Intentional warnings

- `nested_media_start_basis_ambiguous` ×5 — the UI scene uses multiple trimmed `<video>` clips with nonzero local `data-start`; this is correct in HyperFrames (local to the sub-composition) and verified in snapshots around every segment boundary.
