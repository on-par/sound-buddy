# Session regains a scoped mixer (groups, sends, routing, plugins) for virtual soundcheck and recording; supersedes ADR-0160's no-DAW scope

- Status: Accepted
- Date: 2026-12-20
- Supersedes: [ADR-0160](0160-the-header-record-button-records-main-and-measurement-only-on-dedicated-record-processes-independent-of-listen-multitrack-deferred.md) (the "will not regrow a DAW, multitrack is deferred" scope only; its header Record button mechanics stand)

## Context

ADR-0160 (2026-10-04) locked Sound Buddy out of DAW features: record Main + Measurement only, defer
multitrack. The product owner reversed that on 2026-12-20. Church engineers record the board's
multitrack (e.g. an M32R card: channels 1–30 = channel strips, 31–32 = Main L/R) and need to:

- play it back as a virtual soundcheck, choosing which device output each track, group or aux goes to;
- build submixes: group tracks, run pre/post-fader aux sends and returns, and mix down a new main;
- put effects (Audio Units: EQ, dynamics, reverb, third-party plugins) on tracks, buses and main;
- while recording, print a processed bus ("what it sounds like") to its own WAV beside the dry stems;
- see the console's channel names on the tracks automatically when the board is on the network.

Still not a general DAW: no clip editing, warping, MIDI, automation, or arrangement authoring. These
features serve recording, virtual soundcheck and mix prep. The design reference's tiebreaker
(measurement wins) still holds everywhere else.

## Decision

1. One serializable mix model, `SessionMix` in `packages/shared/src/mix-model.ts`, saved as
   `mix.json` beside a session's `session.json`. Tracks feed Main or a group; aux buses are reached
   only through pre/post-fader sends; buses output to Main or device channels and never to other
   buses (acyclic by construction). Solo is solo-in-place. Pan is constant-power. Inserts are Audio
   Units identified by `type:subtype:manufacturer`.
2. Two engines read that model. The Python path (playback.py plus an offline bounce) does gain, pan,
   mute/solo, groups, sends and routing, but no inserts (ADR-0015 keeps it numpy-only). A native Swift
   helper on AVAudioEngine does everything, including AU inserts, offline renders, and later the
   processed print during live recording. A mix with inserts needs the native engine.
3. AU first. Audio Units are free to host through AVFoundation, and every Mac ships Apple's built-in
   effects (AUNBandEQ, AUDynamicsProcessor, AUReverb2, AUDelay…). VST3 hosting is deferred. Spotify's
   pedalboard is ruled out because GPLv3 conflicts with the proprietary `app/` license.
4. The Session tab is no longer parked by product scope. Whether its `session` flag is promoted to
   default-on is decided in the PR that ships the mixer UI.

## Consequences

Positive: one mix contract for every engine, testable as pure data. Engines can be swapped (a future
full Swift rewrite reads the same mix.json). The console's own routing and names flow onto tracks.
Negative: two engines must agree on the mix semantics, so an engine-parity test is needed. A native
binary joins the signed bundle and the CI build. Plugins are third-party code running in a helper
process, so a crashing plugin must take down only the helper, never the app.

## References

- ADR-0010 — python-stream slot owns child lifecycle
- ADR-0013 — playback route hot-swap over NDJSON stdin
- ADR-0015 — numpy-only Python runtime
- ADR-0160 — superseded scope
