# The Session mixer plays and bounces mix.json through one numpy mix engine, and the session flag is default-on

- Status: Accepted
- Date: 2026-12-20
- Relates to: [ADR-0168](0168-session-regains-a-scoped-mixer-groups-sends-routing-and-plugins-for-virtual-soundcheck-and-recording-supersedes-adr-0160s-no-daw-scope.md) (the `SessionMix` contract), [ADR-0171](0171-audio-unit-hosting-and-offline-mix-rendering-run-in-a-separate-signed-swift-helper-with-plugins-loaded-out-of-process-au-first-vst3-deferred.md) (native engine semantics, §4), [ADR-0148](0148-non-hedgehog-workspaces-sit-behind-an-env-only-feature-flag-registry-default-off-enforced-at-switchmode.md) (feature flags), ADR-0010, ADR-0013, ADR-0015

## Context

ADR-0168 fixed the `SessionMix` shape (`mix.json`) and said the Python path does gain, pan,
mute/solo, groups, sends and routing, with no inserts. This slice (#1937) ships that path and the
Session-tab mixer UI. It also has to decide whether the Session tab's `session` flag becomes
default-on, which ADR-0168 deferred to this PR. Two engines will read the same `mix.json`, so the
Python engine must render exactly what the native engine (ADR-0171) renders.

## Decision

1. **One engine module, two drivers.** `packages/audio-engine/scripts/mix_engine.py` holds the mix
   maths as pure numpy functions (`compile_mix`, `render_buses`, `render_block`, `fold_to_stereo`,
   `bus_levels`). `playback.py` (live) and the new `bounce.py` (offline) both import it from their
   own folder; the whole scripts folder already ships in `Contents/Resources/scripts`.
2. **Mix semantics (ADR-0171 §4, shared with the native engine).** Gain is `dbToGain`, with -144 dB
   and below as exact silence. Pan is the constant-power `panGains` law: centre is -3 dB per side.
   A mono track feeds both sides through it, and a stereo track applies it per side (L × left,
   R × right), so a centred stereo track is also -3 dB. Pre-fader sends are unpanned: mono feeds
   both sides of the aux at the send level, stereo goes L→L and R→R. A muted or solo-silenced
   track silences its fader path, every pre and post send, and its direct out. A bus routed to
   device channels does not also reach Main. There is no plugin-latency compensation. A stereo
   signal sent to one device channel is the equal-power sum √½·(L+R), so a centred mono source
   arrives at unity. `test_mix_engine.py` pins each rule. The TS and Python gain/pan laws are
   asserted from one fixture (`packages/shared/src/mix-model.parity.json`) by both test suites.
3. **playback.py.** `--mix PATH` plays a mix. Without it, playback uses the session's own
   `mix.json` when one exists, else today's `--route` behaviour, unchanged. A stdin
   `{"type":"set-mix","mix":{…}}` swaps the whole compiled mix between blocks (ADR-0013's
   channel). A mix the engine cannot render is rejected to stderr and the old mix stays. The
   startup fold decision stands for the life of the stream: when the outputs need more channels
   than the device has, or with `--master`, every bus returns to Main on 0-1 and direct outs are
   dropped. There is no automatic headroom gain in mix mode, because the engineer's faders set the
   level. Level events add main and per-bus post-fader levels. One
   `inserts-need-native-engine` warning is emitted the first time a loaded mix has inserts.
4. **bounce.py.** It renders Main plus every `print: true` bus to
   `<session>/bounces/<UTC stamp>/` as 24-bit stereo WAV at the session sample rate, block by
   block and faster than real time. It writes `*.wav.partial` files and renames them only after
   every file has rendered. On SIGTERM or an error it removes the partials and the folder, so a
   cancelled bounce never reports or leaves a file that looks finished.
5. **Electron.** The main process validates with the real `validateSessionMix`. It does not keep a
   mirror. `packages/shared` gains a CJS build of `mix-model.ts` only, shipped as
   `Contents/Resources/shared` and loaded with `loadBundledCjs` (the scene-inspector pattern).
   `ipc/session-mix.ts` holds the logic with injected fs, validator and slot. The handlers in
   `ipc/playback.ts` (`load-session-mix`, `save-session-mix`, `set-playback-mix`, `start-bounce`,
   `cancel-bounce`) are thin. `mix.json` is written through a temp file and a rename. Bounce has its
   own python-stream slot (ADR-0010) and is Pro-gated like playback.
6. **The mixer is on when mix.json exists.** "Mix this session" saves the default mix. While the
   mixer is on, Play passes the mix to `start-playback` (saved, then `--mix`), every edit is pushed
   live with `set-playback-mix` and saved after a 400 ms debounce, and the Routing drawer's route
   hot-swaps are not sent. Turning the mixer off removes `mix.json` and Routing applies again. A
   playing stream cannot change mode, so the toggle is disabled while playing.
7. **The `session` flag is default-on.** `DEFAULT_FEATURE_FLAGS` turns on `session` only.
   `SOUND_BUDDY_FEATURES` still turns flags on (an id or `all`), and a new `-id` token turns one
   off (`-session`). An explicit off always wins. The renderer still fails closed to all-off when
   the flags IPC itself fails (ADR-0148's safety stance is unchanged).

## Consequences

Positive: one tested mix renderer for live and offline, bit-identical in both. The mix rules are
pinned in tests both engines can be checked against. The validator is not duplicated. Mix edits
are heard on the next block and survive a relaunch. The Session tab is reachable without an env
var.

Negative: the Python engine cannot run inserts. A mix with inserts plays live without them. Since
#1951 the panel adds Audio Unit inserts, and Bounce sends any mix with an insert (bypassed or not,
on a track, bus or Main) to the native engine's `render-mix-native` IPC (ADR-0171), which writes to
the same `<session>/bounces/<UTC stamp>/` folder layout. A mix without inserts keeps the Python
bounce. The panel replaces playback.py's `inserts-need-native-engine` warning with its own note:
inserts are heard in Bounce, not yet in live playback (live native playback is a later slice). A device-size fold is fixed at stream open, so a
live edit that needs a wider device takes effect only on the next Play. Every live edit is
validated in the main process, which re-reads `session.json` each time. This is cheap, but it is
per edit.
