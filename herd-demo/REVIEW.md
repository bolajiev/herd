# REVIEW — Herd demo

## Creative calls

- **Format:** a captioned, scored screen-recorded hackathon demo, not a promo. The real terminal and real browser console carry the proof; title, title cards and end ledger wrap them. No voiceover; a local synth underscore and sparse, action-aligned sound effects carry the sound design.
- **One world with a frame:** all product footage sits in a 1680×945 window against Herd's pine stage, with a 240 px evidence rail (brand, one-line claim, simulation disclosure, run commands) and a 135 px caption band. The rail makes the simulation disclosure impossible to miss and keeps captions off the UI and terminal output.
- **Two inversions for rhythm:** title is pine with rising pen bars; end card is chalk with pine ink and a proof ledger. Footage returns to pine.
- **Type:** Bricolage Grotesque for display (the same face as the console) and IBM Plex Sans/Mono, all shipped as local WOFF2. Caption titles are 40 px and subtitles 28 px; no reading text in captions is below the 28 px floor.
- **Story choices:** the browser is the emotional centre; the second terminal segment carries the invisible engineering (quotas, tenant walls, TTL, reconciliation, metering). 
- **Storylines not built:** (1) a "before/after" film contrasting a cold boot with a warm claim using side-by-side timers; it was not used because the environment can only measure the fake cluster, and simulation timings are not Virtax benchmarks. (2) a pure kinetic-type explainer on the four Virtax primitives; it would have hidden the actual product and the judging criterion is engineering under the hood.

## Measurements and inspection

- `hyperframes check --json`: **ok = true, 0 errors**; warnings kept: `nested_media_start_basis_ambiguous` ×5 (trimmed `<video>` clips with nonzero local `data-start` in `ui-demo`). The former `film_silent` warning is resolved: the film now has a music bed and sound effects.
- Audio design: 42 s local synth score ("clean tech underscore", reused from the media-use cache via `resolve --type bgm --reuse efc056c46bf8797d`) is mounted as three crossfaded 0.58-gain copies (0–42 s, 41.85–83.85 s, 83.7–102.77 s); 24 bundled SFX placements: 11 quiet clicks, 7 notification pops, 3 soft melodic chimes and 4 short whooshes on the scene cuts. Every click/pop/chime onset lands ~one frame after its visual action; whooshes swell across each cut.
- Snapshot frames were inspected at: title entrance and hold; terminal-a at 7.3 s, 10.8 s, 15.5 s, 22.0 s, 28.7 s; UI start/login at 28.95 s; selected red flag boundaries at 39.72 s, 43.8 s, 49.3 s, 57.6 s, 68.3 s, 78.75 s; terminal-b at 78.9 s, 84 s, 90 s, 94 s, 95.3 s; end card at 95.75 s and final frame. 
- Raw sources: terminal is 1920×1080 H.264 30 fps; browser is 1600×900 VP9 25 fps converted to 1600×900 H.264 30 fps, then scaled into the 1680×945 window. Footage is uncropped.
- **Final MP4:** 102.766667 s, 1920×1080, 30 fps, H.264 + AAC stereo 48 kHz, 15,130,641 bytes, ~1.18 Mb/s.
- **Audio measured on the final MP4** with `npx hyperframes audio herd-demo.mp4 --json` and `ffmpeg … ebur128=peak=true`: integrated **−20.9 LUFS**, loudness range 8.9 LU, short-term max −16.7 LUFS, true peak **−1.2 dBFS**, sample peak −1.3 dBFS, **0 clipped samples**. No silent gaps except a 0.25 s soft start and two ~0.4 s phrase breaths at the 42 s and 83.8 s loop joins. Detected strongest onsets match the SFX plan: 0.795 (title click), 10.435 (warm-pool pop), 11.735 (claims click), 20.480 (wake chime), 26.985 (fork pop), 48.435 (console wake pop), 53.085 (checkpoint pop), 56.380 (fork chime), 65.215 (launch pop), 78.2 (template pop/whoosh region), 91.035 (reconcile click). Audio was measured, not heard.

## Weakest shot and what to change next

- **UI segment middle (retimed 2–2.6×):** Playwright capture ran slowly under software encoding, so the browser interaction is retimed 2–2.6×; the cursor can feel brisk in the launch/egress section. With a live cluster or hardware-backed capture, record at 1× with slower cursor parks and let the launch form and template dialog breathe.
- **Terminal text size:** scaling the 1920×1080 terminal into the 1680×945 window keeps text crisp but small on phones. The caption band carries the claims; a phone-specific vertical cut could zoom the step 3 (warm vs cold) and step 8 (TTL) outputs.
- **End card top-right breathing room:** clean; no fix needed.

## Kept on purpose

- `nested_media_start_basis_ambiguous`: the UI scene uses six trimmed clips from one source; local timing was verified with snapshots at every boundary.
- The 42 s score is shorter than the film; the loop joins land inside terminal sections (42.5 s and 83.9 s) where a short musical breath is unobtrusive. With a longer or bespoke 103 s score, those two seams disappear.

## Post-render audio note

The delivered MP4 has stereo AAC audio. Measured on the final file: −20.9 LUFS integrated, −1.2 dBFS true peak, 0 clipped samples, LRA 8.9 LU. The mix was tuned from an offline simulation before render and verified on the rendered file; it was not auditioned by ear in this environment.
