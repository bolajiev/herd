# SPEC — Herd demo

GOAL: A judge understands in under two minutes that Herd is a real, engineered sandbox control plane on Virtax, and sees the actual CLI, API and browser console doing the work.

OUTPUT: HyperFrames, 1920×1080, 30 fps, 102.74 s; H.264 + AAC stereo; captioned, with a synth music bed and sparse UI/terminal sound effects (no voiceover).

TIME: 0–7.2 title; 7.2–28.9 terminal (warm pools/claims/forks); 28.9–78.84 browser (inspector/egress/template); 78.84–95.24 terminal (quotas/lifecycle/reconcile/meter); 95.24–102.74 end card.

LOOK:
- Ground pine `#0d2824`, chalk `#eef3f1`, marigold `#f2b33d`, cobalt `#5f7cff`, rule rgba(238,243,241,.17); end card inverted to chalk ground with pine ink.
- Display Bricolage Grotesque 700; body IBM Plex Sans; data IBM Plex Mono. All local WOFF2.
- Footage window 1680×945 at top-left; 240 px pine evidence rail at right with disclosure and run commands; 135 px caption band at bottom, 2 px marigold top rule.
- Caption typography: 40 px title, 28 px subtitle, 52 px left/right margin. No text below 28 px in captions. Rail text ≥28 px.
- No gradients, glow, pills, cards, rounded cards or HUD decoration. Structural lines only.

MOTION:
- Title: lines rise through masks at 0.34 s / 0.58 s; 22 pens rise with 0.038 s stagger; a few warm/running pens breathe on `sine.inOut` while the title holds; subcopy/meta settle by 1.8 s.
- Demo: video clips are trimmed/retimed with `data-media-start` and `data-playback-rate` (1.25× CLI, 2–2.6× browser, 0.9× engine segment). Each caption enters `power3.out` 0.34 s and leaves `power2.in` 0.24 s. Rail and band stay static.
- End: mark scales 0.84→1 (`back.out`), wordmark wipes in, tagline/rule/ledger reveal 0.15 s apart; later a gentle rule + foot pulse keeps the hold alive.

CAPTIONS: 5 CLI warm/fork beats, 10 browser beats, 4 engine beats; each held at least ~3.4 s except the last engine beat (2.48 s, six-word line, above the 2.3 s read floor).

SOUND: 42 s local synth score looped three times with 0.35–0.8 s crossfades at 0.58 gain; short click/pop/chime effects aligned one frame after the action; four short whooshes landing on scene cuts. No voiceover. Mix peak ≤ −1 dBTP, no clipping; measured from the rendered file.

BANNED: black/dark void with floating elements; glow/particles; purple gradients; cream-serif-paper; numbered eyebrow chips; three-card grids; title over a dimmed screenshot; logo docked small in a corner of the title; captions covering the UI; simulated timings presented as real Virtax benchmarks; wall-to-wall effects or effects with no on-screen cause.

QA: check passes with 0 errors; warnings kept on purpose: `nested_media_start_basis_ambiguous` ×5. Audio checked for stream presence, loudness, true peak and zero clipping. Snapshots inspected at title, every terminal section, each browser segment boundary, and end card. End card text must be ≥28 px and not collide.
