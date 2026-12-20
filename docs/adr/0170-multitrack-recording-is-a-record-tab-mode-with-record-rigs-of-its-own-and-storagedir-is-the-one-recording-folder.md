# Multitrack recording is a Record tab mode with record rigs of its own, and storageDir is the one recording folder

- Status: Accepted (amends ADR-0160)
- Date: 2026-12-20

## Context

ADR-0160 put the Main + Measurement take on a floating Record button in the title bar
(`#record-button-island` in `#header-center`) and deferred multitrack. #1844 then added
multitrack in a small way: extra inputs armed in a list on the Analyze card, recorded by the same
header button. Two problems followed. The Analyze card got squeezed by the inputs list, which made
the Channel picker collide with the Room header and the band labels collide with the legend. A
32 input interface such as Dante Virtual Soundcard also does not fit in a card. Engineers asked for
a track list they can read at a glance, a quick way to make a stereo track, and a way to save and
recall the setup for each service.

Recording state is not owned by any component. It lives in the `recordTakeStore` zustand singleton
and in main process module state (the take and monitor slots in `app/electron/ipc/record-take.ts`
and `app/electron/ipc/record-monitor.ts`). Tab switching is CSS only (`mode-switch.ts` toggles
`.tab-content.active` and body classes). So a take can move to its own tab without any change to
how it records.

## Decision

### 1. Record is a workspace mode

`record` is a `WorkspaceMode`. Its tab is the second tab (Analyze | Record | History | ...) in
Simple and Advanced mode. `#tab-record` is a full stage sibling of `#tab-mixer` that holds only
`#record-island`, where App.tsx portals `RecordPanel` once at boot. `body.record-active` is set
while the mode is active, and `landAnalyzeWorkspace` clears it.

The title bar Record button, `#record-button-island`, `#header-center` and the Analyze record
inputs are removed. The header grid has two columns.

### 2. Availability is not a mode flag

The tab is available while the `record` flag is on (`SOUND_BUDDY_FEATURES=record` or the
Multitrack recording setting) OR while a take is starting, recording, or stopping
(`isRecordTabAvailable` in `simple-mode.ts`). `record` is deliberately absent from `MODE_FLAGS`:
the generic gate would redirect to Analyze the moment the setting turned off and strand Stop.

Free users do not see the Record tab. `isRecordTabReachable` adds the same rule LicenseChrome uses
for `body.not-pro` (`proUiGated`), and a license still loading never counts as Free. There is no
upgrade card in the tab. One predicate feeds three places: the tab's `hidden`, a `switchMode`
redirect to `showAnalyzeStage`, and `installRecordTabGuard`. When the tab becomes unreachable the
guard suspends the track monitor and, if Record is active, lands on the Analyze stage.

### 3. A tab switch never touches recording

`RecordPanel` never unmounts on a mode change, and no effect cleanup stops a take, the monitor, or
a track. The elapsed readout derives from the store's `startedAt`. Meter fills are DOM patched from
a store subscription, never React state (the ADR-0005 rule). The only record call a tab switch
makes is `ensureMonitor()` on Record tab entry, which is idempotent: it starts the track monitor
once when tracks exist. Leaving the tab never stops it; only `suspendMonitor()` (tab unreachable)
does.

While a take runs the Record tab button carries `data-recording="true"`, a pulsing dot
(`.tab-rec-dot`), and an accessible name that says it is recording, on every tab.

A Session recording (session flagged builds only) is stopped from the Session toolbar
(`#daw-session-record`). The Record tab transport is disabled while Session holds the recorder,
which keeps ADR-0160's one recorder at a time.

### 4. Tracks

One input channel belongs to at most one track per device. A track is mono `N` or stereo `N-M`
with `M = N + 1` at any parity, and tokens are checked with `isTrackToken`. The add picker offers
free mono inputs only; stereo is made on the row with the mono/stereo flip, idle only:

- mono to stereo pairs N with N+1; blocked on the device's last input;
- if N+1 is a mono track it is merged into the flipped track, which keeps its row and name;
- if N+1 is the left side of a stereo track the flip is blocked with a message;
- stereo to mono keeps the same single track, now mono on N, with its row and name; the right
  input N+1 leaves the track and becomes free in the add picker. No track is added (a split into
  two tracks would be unexpected).

A flip only changes what the next take records when the user makes it; nothing is dropped
without a user action. Tracks remember their device by name. The IPC payload
is unchanged: `{ device, channels, label }`.

The list is Pixel's DAW layout: each row is a fixed width Track Header (358px, 300px at 960px
and below; 340px there when tracks span devices) and a fluid meter lane under one sticky scale
row. The device shows as a short badge with the full name as tooltip, hidden in a compact window
when every track shares one device; there is no device column. The lane is linear in dB from
-48 to 0 (`record-meter.ts`): the ruler, gridlines, fill gradient, peak hold tick and clip flag
all come from one dB to percent helper. A stereo track draws L and R tracks from its one strip
level, because stream.py meters a stereo strip as one entry. The input strip's monitor status
counts inputs, not tracks, and stays visible while a take runs (the monitor keeps going).

### 5. Record rigs are separate from capture rigs

A record rig is not a `CaptureRig` (the Session capture rig): it has a different shape and a
different consumer. New types in `app/electron/ipc/api.ts`: `RecordRigTrack { deviceName;
channels; label }`, `RecordRig { id; name; tracks; hear; savedAt }` and
`RecordTrackSet { tracks; rigId }`. Two settings keys hold them:

- `recordRigs`: the saved rigs, written only through `save-record-rigs` (a full list replace,
  validated in main, gated by the `saved-rigs` entitlement, at most `MAX_RECORD_RIGS`). The
  generic `update-settings` path drops it. Reads stay ungated, so a lapsed license keeps them.
- `recordTracks`: the active track list, written after every user edit through
  `update-settings`.

At launch (`hydrate`, after renderer hydration, while the record flag is on) and at Recall Rig,
saved tracks resolve onto today's devices by name. A track whose device is missing, or whose
channels are out of range on a smaller device, is skipped with a notice that names the device. A
failed or partial restore never writes over the saved rig or the saved list; only a user edit
does.

Hear is always off after a launch restore and after Recall Rig (product decision 2026-12-20,
live mics near speakers). A rig still stores `hear`, but recall never turns Hear on.

### 6. storageDir is the one recording folder

There is no new setting key. Settings ▸ General has a Recording folder row, shown while the record
flag is on, that reads and writes `storageDir` with the same commit path as Settings ▸ Storage,
whose folder row is renamed Recording folder to match. A take no longer passes the Session capture
rig's `recordDir`; `start-record-take` uses `storageDir`, else the platform default. If the
configured folder cannot be created (an unplugged drive), the take falls back to the platform
default and the result carries `recordDir` and `usedDefaultDir`, so the Record tab shows where the
take is going while it records. Settings shows a note when `get-storage-usage` reports
`!isDefault && !exists`. `start-live` is unchanged.

### Amendments to ADR-0160

- "The header RecordButton records a Main + Measurement take" now reads: the Record tab transport
  records Main + Measurement plus every track in the Record tab's list.
- "Multitrack deferred" is superseded: multitrack recording is the Record tab.
- "A Session recording keeps the header button as its Stop" now reads: it is stopped from the
  Session toolbar, and the Record tab transport waits for it.
- Main and Measurement channel choices are still kept for the session only.

## Consequences

Positive: the Analyze card no longer shares its height with a track list, which removes the cause
of the two collisions (the card itself was also fixed to fit). A 32 input interface gets a full
stage track list. A take keeps rolling across tabs and Stop is one tab click away. Setups survive a
relaunch and can be saved per service. Takes have one folder, shown in two places.

Negative: stopping a Session recording from another tab now takes a tab click. If the last tab was
Record, `ensureMonitor()` opens the input device at boot and may raise the macOS microphone prompt.
Every track list edit restarts the monitor processes. Two identical interfaces resolve to the first
match by name. A take saved to the default folder while a drive is unplugged may surprise the
user, so the note stays visible while recording. With no Measurement Input chosen, Analyze's Listen
on the system default input still stops when the user leaves Analyze for any tab (#1646), the
Record tab included; a configured Measurement Input keeps listening across tabs.

## References

- ADR-0160 — the header Record take (amended here)
- ADR-0005 — animation rate updates go straight to the DOM, not through React state
- ADR-0146 and #1646 — Analyze entry and the system default input listen
- [docs/analyze-record-monitor-states.md](../analyze-record-monitor-states.md) — monitor, take and playback states
- `app/tests/e2e/record-tab.spec.ts` — continuity, visibility, rigs across relaunches, recording folder
