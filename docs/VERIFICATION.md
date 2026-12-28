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
  film_silent (1) — no music source / no voiceover requested
  nested_media_start_basis_ambiguous (5) — trimmed UI video clips with local nonzero data-start, verified at every boundary
```

Render: `herd-demo/herd-demo.mp4` and `docs/herd-demo.mp4` (byte-identical copies). ffprobe: H.264 video only, 1920×1080, 30 fps, **102.766667 s**, 12,517,521 bytes, ~974 kb/s, no audio stream (`hyperframes audio` reports `no audio stream`). Render log: 11.9 MB, rendered in 20m 41s on software GPU. See `herd-demo/REVIEW.md` for the visual review and `herd-demo/SPEC.md` for the design brief; a 20-frame contact sheet of the finished MP4 was inspected for scene order, caption sync and blank-frame avoidance.

## Not executed here

- `npm run smoke:cluster` against a real Virtax cluster: requires `VIRTAX_API` + `VIRTAX_API_KEY` and KVM-backed hosts; unavailable in this environment.
- Hackathon team registration, Discord join, and video upload: require the human's accounts/contact details and are listed in `docs/SUBMISSION.md`.
- GitHub star: performed from the environment's signed-in GitHub account (`bolajiev`) on 28 Dec 2026; other team members still need to star from their own accounts.
