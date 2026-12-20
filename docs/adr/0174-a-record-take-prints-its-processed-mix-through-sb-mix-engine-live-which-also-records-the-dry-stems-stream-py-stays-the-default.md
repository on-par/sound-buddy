# A Record take prints its processed mix through `sb-mix-engine live`, which also records the dry stems; stream.py stays the default

- Status: Accepted
- Date: 2026-12-20
- Builds on: [ADR-0168](0168-session-regains-a-scoped-mixer-groups-sends-routing-and-plugins-for-virtual-soundcheck-and-recording-supersedes-adr-0160s-no-daw-scope.md) (the `SessionMix` contract), [ADR-0170](0170-multitrack-recording-is-a-record-tab-mode-with-record-rigs-of-its-own-and-storagedir-is-the-one-recording-folder.md) (the Record tab), [ADR-0171](0171-audio-unit-hosting-and-offline-mix-rendering-run-in-a-separate-signed-swift-helper-with-plugins-loaded-out-of-process-au-first-vst3-deferred.md) (the native helper and its graph builder), [ADR-0173](0173-the-session-mixer-plays-and-bounces-mix-json-through-one-numpy-mix-engine-and-the-session-flag-is-default-on.md) (load/save session mix)

## Context

The owner wants a take to record "what it sounds like" when the mix is right: a processed WAV
beside the dry stems. While recording or monitoring, the mix should also go to chosen channels of a
multi-in/multi-out interface (an M32 card has 32 in and 32 out). ADR-0171 built the AVAudioEngine
graph so it could run in real time later, with Audio Units loaded out of process. stream.py records
the Record tab's tracks today. It is numpy-only (ADR-0015) and cannot host AUs.

## Decision

1. **One native process records and prints.** `sb-mix-engine live` opens one CoreAudio device
   through one AUHAL (by UID or name, else the default input). In each I/O cycle it:
   - copies the armed input channels into dry stems;
   - runs the take's `SessionMix` through the ADR-0171 `MixGraph` (AVAudioEngine real-time manual
     rendering, the same plan and matrix nodes as the offline render);
   - writes the output pack: Main, every `print: true` bus, then (live only) the buses routed to
     device channels;
   - with `--play-out`, adds Main and device-routed buses into the device outputs (a mono output
     carries (L+R)/2).

   Stems and session.json use stream.py's layout exactly: `NN-<slug>.wav`, ids `t1…`, labels,
   kinds, `sourceChannels` and `frames`. Every existing reader opens a printed take (take playback,
   the take-level session.json, Session, analysis). The print is written to `--print-dir`
   (`<take>/print/`): `main.wav` and `bus-<id>.wav`, 24-bit, sample-aligned with the stems. The
   take's mix is saved there as `mix.json`.
2. **The I/O thread is real-time safe.** It never allocates, locks, logs or does file I/O. It
   renders, copies and pushes whole frames into a lock-free single-producer ring (C11 atomics in
   `SBObjCSupport`). A writer thread drains the ring into the WAVs and emits meters at most every
   `--meter-interval` seconds (default 0.1, minimum 0.05). If the writer falls behind, the lost
   frames are counted and later written as silence, so every file keeps the same length.
3. **NDJSON contract.** stdout: `started` (device, rate, buffer, file paths, latency),
   `meters` (per track and bus peak/RMS dBFS, real-time load), `xrun` (overloads, render errors,
   dropped frames; sent only when a count changes), `mix-applied`, `warning`, `error`, and
   `stopped` (paths, frames, xruns, load, CPU %). stdin: `{"cmd":"set-mix","mix":…}` and
   `{"cmd":"stop"}`. SIGTERM, SIGINT, `stop`, the input ending, or the parent dying all end the
   take the same way: drain, close every WAV header, write session.json, emit `stopped`, exit 0.
4. **Hot-swap.** If a `set-mix` changes only levels (fader, pan, mute, solo, send level, bus or
   Main gain), the matrix gains change in place. Any other change (routing, buses, inserts, device
   feeds) builds a second graph beside the running one. An atomic slot then swaps it in between
   cycles, and the old graph is released once no cycle holds it. Dry stems never stop. The printed
   outputs are fixed for the take because their files are already open. A mix that changes them,
   or is invalid, is refused with a warning, and the take keeps its current mix.
5. **Plugins stay out of process** (ADR-0171): live inserts load with `.loadOutOfProcess`. Plugin
   latency is reported (the longest insert path), not compensated, so the print lags the stems by
   that much.
6. **Electron boundary.** `start-record-take` takes an optional `print`
   (`{ deviceName, mix, playOut }`). With it, the armed tracks are recorded by the live engine
   instead of stream.py, in `<take>/inputs-1`. The print starts first, so a device or plugin
   failure refuses the take before anything else spawns. Main and Measurement stay on their own
   stream.py processes. The gates are the same as every record path: the record flag, Pro, and the
   microphone TCC check. `stop-record-take` adds `prints`. `set-record-print-mix` hot-swaps the
   mix. Events go to the renderer on `record-print-event`. `electron/live-print.ts` holds the
   injected-spawn runner and parser, and `ipc/record-print.ts` is a thin shim.
7. **Renderer.** The Record tab has an opt-in "Print processed mix" row. The mix is the default
   (every track to Main) or a recorded session's saved mix, which comes through `load-session-mix`
   (ADR-0173) and must list `t1…tN` for the armed tracks. The row also picks which buses print and
   whether Main plays out, on which output pair. Play out can change during a take (hot-swapped);
   the rest is locked to the take. The row says that dry stems are always recorded.

### What stays stream.py, and the fallbacks

- **Print off (the default): nothing changes.** stream.py records every take, as before.
- The record monitor (meters and Hear) stays stream.py, also during a print take.
- Main and Measurement sources stay stream.py.
- **One interface only.** The live engine opens one device. Tracks on two interfaces are refused
  with a message telling the user to remove them or turn Print off. A different output device
  needs an Aggregate Device (Audio MIDI Setup). It is not offered, because separate clocks drift.
- A missing helper, a device that will not open, or a plugin that fails at start refuses the take
  with the helper's actionable error, and the user can press Record again with Print off.
- If the device goes away mid-take, the engine saves what it has and stops with a warning.
- Track `directOut` is still ignored, as offline (ADR-0171 point 4).

### Measured (Mac mini, Apple silicon, Release build)

- File-backed and paced at real time (`--input-file … --pace`): 32 tracks, each with AUNBandEQ
  and AUDynamicsProcessor out of process, a group with a compressor, a reverb aux, a Main EQ, all
  32 outputs captured. At a 128-frame buffer, the real-time load averaged 17% of the buffer, and
  one cycle peaked over 100% (plugin warm-up). At 256 frames, it averaged 11% and peaked at 57%.
  Helper CPU was 11–13% of one core. No frames were dropped. Reported plugin latency was 10.7 ms.
- Real device (a 1-in/2-out USB interface): duplex at 128 frames reported 5.75 ms in + 4.75 ms
  out = 10.5 ms round trip. Input only at the device's 512-frame default reported 13.75 ms input
  latency. Helper CPU was about 2%.
- An M32 card at 32 in/32 out is not measured yet. It is on the PR's hardware checklist.

## Consequences

Positive: a take can carry the mix that was heard, from the same graph as the offline render. One
process owns the device, so stems and print share a clock and are sample-aligned. Plugin crashes
stay out of the app. The whole path, routing included, runs in CI from a WAV
(`--input-file`, `--output-file`).
Negative: a print take's armed tracks no longer go through stream.py, so the two recorders must keep
writing the same layout (`LiveSetupTests` pins stream.py's names and session.json). There are two
processes on one input device (the monitor and the engine). Plugin delay is not compensated. Device
clocking, real xruns and true round-trip latency can be checked only on hardware.

## References

- `native/mix-engine/Sources/MixPlan/LiveSetup.swift`, `Sources/MixEngineCore/LiveEngine.swift`, `HALDriver.swift`, `FileDriver.swift`
- `app/electron/live-print.ts`, `app/electron/ipc/record-take.ts`, `app/electron/ipc/record-print.ts`
- `app/renderer/src/record-print.ts`, `RecordPrintControl.tsx`, `stores/recordPrintStore.ts`
- `app/tests/e2e/record-print.spec.ts`
