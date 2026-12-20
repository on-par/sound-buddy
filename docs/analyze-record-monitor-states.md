# Record tab: monitor, take and playback states (#1844, ADR-0170)

The Record tab holds a track list of inputs beyond Main + Measurement. It
monitors them, records them with Main + Measurement from the tab's transport,
and plays the finished take back as one. There is no Session tab, timeline,
or clip editing. This page shows the five states of that surface and what
each transition does to Listen, Record, and the speaker output.

Until ADR-0170 the same inputs were armed in a list on the Analyze card and
recorded by a Record button in the title bar. Both are gone; the states and
rules below are unchanged.

All of it (the Record tab, Settings ▸ Audio ▸ Record, Settings ▸ General ▸
Recording folder, and the record / monitor / take-playback IPC) is behind the
`record` feature flag, which is off by default. To turn it on, enable
Settings ▸ General ▸ Multitrack recording, or launch with
`SOUND_BUDDY_FEATURES=record`. See `resolveAppFeatureFlags` in
`app/electron/feature-flags.ts`. The tab stays available while a take runs,
even if the setting is turned off, so Stop is always reachable. Free users do
not see the tab.

Code: `app/renderer/src/record-take.ts` (`recordSurfacePhase`),
`app/renderer/src/record-tracks.ts` (track rules, rigs),
`app/renderer/src/stores/recordTakeStore.ts`,
`app/renderer/src/RecordPanel.tsx`,
`app/electron/ipc/record-take.ts`, `app/electron/ipc/record-monitor.ts`,
`packages/audio-engine/scripts/stream.py` (`--monitor-out`).

## Rules that hold in every state

- **Listen / RTA is never touched.** No transition calls `start-live`,
  `start-measurement`, or `stop-measurement`. Arming, Hear, Record, Stop, and
  Play all use processes of their own, so the Analyze RTA and coaching keep
  running.
- **Playback never starts a recording.** Play only spawns `playback.py`.
  Main refuses Play while a take records. Record stops any playback first.
- **The speakers carry one thing at a time.** Turning Hear on stops playback.
  Play turns Hear off (the meters keep running).
- **Main + Measurement still record with no tracks.** The take request is
  the same as before when the track list is empty.
- **A tab switch changes nothing here.** Leaving or entering the Record tab
  never starts, stops, or restarts a take, the monitor, or playback. The one
  exception: entering the tab starts the monitor if tracks exist and it is
  not running yet (`ensureMonitor`, idempotent). The monitor stops only when
  the tab becomes unavailable (`suspendMonitor`: the record flag turned off
  with no take running, or the license reads Free).
- **Hear is off after a relaunch and after Recall Rig.** The track list and
  rigs are restored by device name; Hear never turns on by itself.
- **Recording requires Pro** (`Recording requires a Pro license.`). Monitoring
  and take playback use the same `live-monitoring` entitlement.

## Diagram

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> monitoring: Add a track / Recall Rig / relaunch restore
  monitoring --> idle: Remove the last track
  monitoring --> monitoring: Add / Remove / Mono-stereo flip / Hear on-off
  idle --> recording: Record
  monitoring --> recording: Record
  recording --> stopping: Stop
  stopping --> idle: take saved, nothing armed
  stopping --> monitoring: take saved, inputs still armed
  idle --> playback: Play take
  monitoring --> playback: Play take (Hear turns off)
  playback --> playback: Play from start
  playback --> idle: Stop / take ends (nothing armed)
  playback --> monitoring: Stop / take ends (inputs armed)
  playback --> recording: Record (playback stops first)
```

`recording` covers the short `starting` step before the record processes are
up. Add, Remove, renaming, the mono/stereo flip, Save Rig and Recall Rig are
locked in `recording` and `stopping`. "Record" and "Stop" are the Record tab
transport (`#record-transport-toggle`).

## Transitions

| From → To | Listen / RTA | Record processes | Monitor processes | Speaker output |
| --- | --- | --- | --- | --- |
| idle → monitoring (Add track, Recall Rig, relaunch restore) | unchanged | none | one `stream.py` per armed device, meters only | silent (Hear off) |
| monitoring → monitoring (Add, Remove, flip) | unchanged | none | restarted with the new track list | unchanged |
| monitoring → monitoring (Hear on) | unchanged | none | restarted with `--monitor-out` | armed inputs, folded to stereo; playback stopped if it was running |
| monitoring → monitoring (Hear off) | unchanged | none | restarted without `--monitor-out` | silent |
| monitoring → idle (Remove last) | unchanged | none | stopped | silent |
| idle / monitoring → recording (Record) | unchanged | Main + Measurement + one per armed device, writing `<take>/main`, `<take>/measurement`, `<take>/inputs-<n>` | unchanged (keeps running) | unchanged (armed inputs if Hear is on) |
| recording → stopping (Stop) | unchanged | SIGTERM; each `stream.py` closes its stems and writes `session.json` | unchanged | unchanged |
| stopping → idle / monitoring | unchanged | gone; a take-level `<take>/session.json` lists every stem | unchanged | unchanged |
| idle / monitoring → playback (Play) | unchanged | none (Play is refused while recording) | restarted without `--monitor-out` if Hear was on | the take: every stem folded to the stereo master (`playback.py --master`) on the default output |
| playback → playback (Play from start) | unchanged | none | unchanged | the take again, from 0:00 |
| playback → idle / monitoring (Stop or end) | unchanged | none | unchanged | silent (Hear stays off until turned on) |
| playback → recording (Record) | unchanged | started as above | unchanged | playback stopped first |

## Limits

- Stems from different devices are not sample-aligned (ADR-0160, ADR-0003).
  Playback starts every stem at 0:00 together.
- `playback.py` does no sample-rate conversion. A stem at a different rate
  than the first stem is left out of playback and named in the UI. The file
  is still saved.
- Hear opens the default output device at the input's sample rate. If that
  output will not open, the meters and recording keep running and the UI says
  Hear could not start.
- A device holds at most as many tracks as it has inputs (no fixed cap), and
  one input belongs to at most one track. Each track's name (default "Ch N",
  or "Ch N+M" for a stereo pair) names its stem file and session.json label.
- Takes are written to the recording folder (`storageDir`, Settings ▸ General
  and ▸ Storage). If it cannot be created, the take goes to the platform
  default folder and the Record tab says so while it records.
