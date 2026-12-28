# REVIEW — Herd demo

## Creative calls

- **Format:** a captioned screen-recorded hackathon demo, not a promo. The real terminal and real browser console carry the proof; title, title cards and end ledger wrap them. No voiceover was requested and no music source is available in this environment, so the pictorially complete edit is silent.
- **One world with a frame:** all product footage sits in a 1680×945 window against Herd's pine stage, with a 240 px evidence rail (brand, one-line claim, simulation disclosure, run commands) and a 135 px caption band. The rail makes the simulation disclosure impossible to miss and keeps captions off the UI and terminal output.
- **Two inversions for rhythm:** title is pine with rising pen bars; end card is chalk with pine ink and a proof ledger. Footage returns to pine.
- **Type:** Bricolage Grotesque for display (the same face as the console) and IBM Plex Sans/Mono, all shipped as local WOFF2. Caption titles are 40 px and subtitles 28 px; no reading text in captions is below the 28 px floor.
- **Story choices:** the browser is the emotional centre; the second terminal segment carries the invisible engineering (quotas, tenant walls, TTL, reconciliation, metering). 
- **Storylines not built:** (1) a "before/after" film contrasting a cold boot with a warm claim using side-by-side timers; it was not used because the environment can only measure the fake cluster, and simulation timings are not Virtax benchmarks. (2) a pure kinetic-type explainer on the four Virtax primitives; it would have hidden the actual product and the judging criterion is engineering under the hood.

## Measurements and inspection

- `hyperframes check --json`: **ok = true, 0 errors**; warnings kept: `film_silent` (intentional, no music source/voiceover), `nested_media_start_basis_ambiguous` ×5 (trimmed `<video>` clips with nonzero local `data-start` in `ui-demo`).
- Snapshot frames were inspected at: title entrance and hold; terminal-a at 7.3 s, 10.8 s, 15.5 s, 22.0 s, 28.7 s; UI start/login at 28.95 s; selected red flag boundaries at 39.72 s, 43.8 s, 49.3 s, 57.6 s, 68.3 s, 78.75 s; terminal-b at 78.9 s, 84 s, 90 s, 94 s, 95.3 s; end card at 95.75 s and final frame. 
- Raw sources: terminal is 1920×1080 H.264 30 fps; browser is 1600×900 VP9 25 fps converted to 1600×900 H.264 30 fps, then scaled into the 1680×945 window. Footage is uncropped.
- Audio: **silent** — `npx hyperframes audio herd-demo.mp4 --json` reports `no audio stream`; duration 102.77 s, 1920×1080, 30 fps, H.264, 12.5 MB. Not heard because there is nothing to hear.

## Weakest shot and what to change next

- **UI segment middle (retimed 2–2.6×):** Playwright capture ran slowly under software encoding, so the browser interaction is retimed 2–2.6×; the cursor can feel brisk in the launch/egress section. With a live cluster or hardware-backed capture, record at 1× with slower cursor parks and let the launch form and template dialog breathe.
- **Terminal text size:** scaling the 1920×1080 terminal into the 1680×945 window keeps text crisp but small on phones. The caption band carries the claims; a phone-specific vertical cut could zoom the step 3 (warm vs cold) and step 8 (TTL) outputs.
- **End card top-right breathing room:** clean; no fix needed.

## Kept on purpose

- `film_silent`: see above. Add music/SFX later with `npx hyperframes` media tools if a licensed track is chosen.
- `nested_media_start_basis_ambiguous`: the UI scene uses six trimmed clips from one source; local timing was verified with snapshots at every boundary.

## Post-render audio note

The delivered MP4 is silent by design (no audio stream). Loudness and transient alignment are therefore not applicable.
