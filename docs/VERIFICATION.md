# Verification log

Environment: Linux x86-64, Node v22.23.5, 6 cores, 11 GiB RAM, no `/dev/kvm`. Date: 28 December 2026.

## Static checks

```text
$ npm run typecheck
(clean, strict TypeScript with noUnusedLocals + noUnusedParameters + erasableSyntaxOnly)
```

## Integration tests

```text
$ npm test
# tests 16
# pass 16
# fail 0
# duration_ms 34098.438408 (final clean run)
```

Coverage summary: 7 tests in `test/templates-sandboxes.test.ts`, 4 in `test/reliability.test.ts`, 3 in `test/lifecycle.test.ts`, 2 in `test/simulate-cli.test.ts`. All exercise the real HTTP server and the real `virtax` gRPC client against the official `virtax/testing` control plane.

## Browser walkthrough

```text
$ npm run test:browser
✓ sign in and seeded overview
✓ open inspector and run a command in the terminal
✓ launch a sandbox from the form with an egress allow list
✓ hibernate, command auto-wake, pause and resume
✓ checkpoint and fork from the inspector
✓ build a template from the dialog
✓ persisted sign-in, mobile layout and zero console errors

Browser test passed.
```

## Guided demo

```text
$ npm run demo
... 10 steps ... (exit 0, 134 lines, about 35 s)
[08] 2.4 s hibernated ... 4.4 s deleted ... verified: machine gone=true, network gone=true
[09] reconcile: orphan machines removed: 1 / orphan networks removed: 1
[10] usage + Prometheus lines
Done.
```

## HyperFrames video project

```text
$ cd herd-demo && npx hyperframes check --json
ok: true, errorCount: 0
warnings kept on purpose:
  nested_media_start_basis_ambiguous (5) — trimmed UI video clips with local nonzero data-start, verified at every boundary
```

Render: `herd-demo/herd-demo.mp4` and `docs/herd-demo.mp4` (byte-identical copies, md5 `bd5be284566c560f3c2a289ca7240ea4`). ffprobe: H.264 video 1920×1080 @ 30 fps + AAC stereo 48 kHz, **102.766667 s**, 15,130,641 bytes, ~1.18 Mb/s. Render log: 14.4 MiB, audio 2m 30s, rendered on software GPU.

Audio measured on the final MP4:

```text
$ npx hyperframes audio herd-demo.mp4 --json
lufsIntegrated: -20.9   lufsShortTermMax: -16.7
samplePeakDb: -1.3      truePeakDb: -1.2      clipping.count: 0
onsets (top): 26.985, 10.435, 53.085, 65.215, 48.435, 0.795, 56.38, 20.48 ...
```

Music: 42 s local synth score reused from the media-use cache (`resolve --type bgm --reuse efc056c46bf8797d`), mounted as three crossfaded copies at 0.58 gain. Effects: 24 placements from the bundled media-use SFX library (quiet click, notification pop, soft melodic chime, short whoosh), timed to real actions and the four scene cuts. No voiceover. See `herd-demo/REVIEW.md` for the visual and audio review and `herd-demo/SPEC.md` for the design brief. Contact sheets of the finished MP4 were inspected before and after the audio render.

## Project site

`docs/index.html` + `docs/site.css` + `docs/site.js` are a static project site served from the `docs/` folder on GitHub Pages: <https://bolajiev.github.io/herd/>. It embeds the scored demo MP4 and links the source, README, architecture and verification docs. Checked in Chromium at 1440×1000 and 390×844: zero console errors, zero horizontal overflow on mobile. Live check on GitHub Pages: HTTP 200, video metadata loads (102.766667 s, 1920×1080), clicking the Console chapter seeks to 28.9 s and plays.

## Not executed here

- `npm run smoke:cluster` against a real Virtax cluster: requires `VIRTAX_API` + `VIRTAX_API_KEY` and KVM-backed hosts; unavailable in this environment.
- Hackathon team registration, Discord join, and video upload: require the human's accounts/contact details and are listed in `docs/SUBMISSION.md`.
- GitHub star: performed from the environment's signed-in GitHub account (`bolajiev`) on 28 Dec 2026; other team members still need to star from their own accounts.
