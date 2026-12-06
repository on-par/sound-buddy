# Analyze Live grades the Board measurement channel on the Session board capture when Measurement Input is None

- Status: Accepted
- Date: 2026-12-06

## Context

Since #1646, Analyze Live always started the secondary room mic stream. With Measurement Input set to
"None (use board channel)" that stream had an empty device name, so it opened the Mac's system default input and
graded it. The rig's Input Device and Board measurement channel were never used by Analyze. On a church rig with
Input Device = Dante Virtual Soundcard and Board measurement channel = Crowd Mic, Analyze graded the laptop's default
input instead of Crowd Mic, so the Measurement Input label "None (use board channel)" was false in Analyze.

## Decision

`decideAnalyzeListenSource` in `analyze-entry.ts` picks the audio Analyze Live grades:

1. An explicit Measurement Input (in memory or persisted, #1604) is the room mic stream, unchanged.
2. Measurement Input None, a board source (`liveCaptureStore.selectedDevice`) and a Board measurement channel
   (`measurementSource`, still a valid strip index) is the board channel.
3. Anything else falls back to the system default input, unchanged, and logs one `analyze-listen-source` debug line
   with the reason (`no-board-device` or `no-board-channel`).

For the board channel, `analyzeEntryStore.listenLive()` runs the Session board capture in monitor mode through
`startLiveCapture`, the same path Session's auto start uses. It never starts a second capture when one is already
running. A stop waits for a start still in flight, so a stop sent before `stream.py` spawns cannot orphan it. A start
that fails or is blocked ends the listen and drops ownership. A capture the user promotes to a recording (the top-bar
Record button) is never stopped by Analyze. The report card is unchanged: `bridge.ts` already feeds `roomFeed`, whose board branch grades the
`measurementSource` strip of `liveWindows` whenever no secondary stream is active. That is the path Session grades the
board channel on. The Analyze header shows the same board strip label as Session's Room slot (`eqPaneView`'s primary).

Ownership: the store remembers whether it started the capture. Stopping the listen inside Analyze (File, a file drop,
Stop listening) stops only a capture Analyze started. Leaving Analyze for Session hands the capture over still
running, so Session keeps metering with no stop and start race. Leaving for any other tab stops a capture Analyze
started, so nothing keeps running behind a tab that does not show it (Session can be flagged off, ADR 0148).

This narrows the ADR 0159 / #1640 guard in `analyze-layout-gate.test.ts`: `stores/analyzeEntryStore.ts` may import
exactly `runtime`, `startLiveCapture` and `stopCaptureIfRunning` from `LiveControls`. No Analyze module may import a
Session component, and none calls `startCapture` or `recordCapture` directly. Analyze does now drive Session's capture
path, but only through `startLiveCapture`, so the start runs the same guard and lifecycle hooks as Session's own start.

## Consequences

Positive: "None (use board channel)" is true in Analyze. Grading rules are unchanged, only the graded audio changes.
An explicit Measurement Input behaves exactly as before.

Negative: while Analyze listens on the board, the board capture owns the single start-live slot, so Analyze's Record
control refuses to start (ADR 0159). The listen channel picker does not apply to the board source; the Board
measurement channel setting picks the strip. Starting and stopping the board listen runs Session's capture lifecycle,
so it locks the rig while it runs, and a stop with enough windows saves a live session Report Card to history, the same
as stopping a Session capture.

## References

- ADR 0159 (Analyze record to file), ADR 0148 (Session flag), #1646, #1604
