# Audio Unit hosting and offline mix rendering run in a separate signed Swift helper, with plugins loaded out of process; AU first, VST3 deferred

- Status: Accepted
- Date: 2026-12-20
- Builds on: [ADR-0168](0168-session-regains-a-scoped-mixer-groups-sends-routing-and-plugins-for-virtual-soundcheck-and-recording-supersedes-adr-0160s-no-daw-scope.md) (the `SessionMix` contract and its two engines)

## Context

ADR-0168 gave the Session mixer Audio Unit inserts on tracks, buses and Main, and assigned them to
a native engine because the Python path stays numpy-only (ADR-0015). Hosting plugins means running
third-party code. Electron's main process cannot host AUs. Loading them into the app would put every
plugin's crash, hang or memory corruption inside Sound Buddy. Under the hardened runtime it would
also need `disable-library-validation` for arbitrary vendor code. Later slices need the same graph
in real time: live virtual-soundcheck playback, and the processed print while recording.

## Decision

1. **A separate helper process.** `native/mix-engine` is a Swift package (macOS 13+, arm64) that
   builds one executable, `sb-mix-engine`. Electron spawns it per job (`list-plugins`, `render`) and
   reads NDJSON events on stdout: `plugins`, `start`, `progress`, `warning`, `done`, `cancelled` and
   `error` (`code` + actionable `message`). Exit codes: 0 done, 1 error, 2 usage, 130 cancelled.
   SIGTERM cancels cleanly: the render loop polls a signal-safe flag between 4096-frame chunks,
   deletes its `.partial-*` files and reports `cancelled`. The helper also stops if its parent dies.
   `app/electron/mix-engine.ts` holds the injected-spawn runner and the pure NDJSON parser.
   `ipc/mix-engine.ts` is a thin shim exposing `list-mix-plugins`, `render-mix-native` (Pro, like
   virtual-soundcheck playback) and `cancel-render-mix-native`.
2. **Plugins load out of process.** Inserts are instantiated with `.loadOutOfProcess`, so macOS
   hosts each AU in its own service. A crashing plugin ends that service and fails the render with
   an error; it cannot take down the app, and normally not even the helper. `--in-process` exists
   for diagnostics only.
3. **A pure plan layer under an AVFoundation wiring layer.** The `MixPlan` target turns mix.json
   plus session.json into a topologically ordered list of nodes and connections. It has no
   AVFoundation, and its validation messages match `validateSessionMix` word for word. Every gain
   stage (fader + pan, send levels, bus sums, the output pack) is one in-process AUv3 "matrix" node
   owned by the engine, so the mix laws are exact sample math and gains can change live later.
   `MixGraph` attaches a plan to any `AVAudioEngine` up to its output node. The offline renderer
   connects that node to manual rendering and writes 24-bit WAVs at the session rate: `main.wav`
   plus `bus-<id>.wav` per `print: true` bus, all from one pass. A real-time player will connect
   the same graph to a device instead.
4. **Semantics the model left open, fixed here** (the Python engine must match them for parity):
   stereo-track balance applies the constant-power pan gains to each side, so centre is -3 dB per
   side, the same as a centred mono track. Pre-fader sends are unpanned: mono feeds both sides of
   the aux at the send level. An effectively muted track (mute or solo-in-place) silences its
   pre-fader sends too. A mono track whose chain has an AU that cannot run 1-in/1-out is upmixed to
   dual-mono before its inserts, and the result is identical to panning the mono signal. Bypassed
   inserts stay in the graph with `shouldBypassEffect`. `directOut` and device outputs are ignored
   offline, and a bus routed to device channels does not reach Main. Plugin latency is not
   compensated yet.
5. **AU first, VST3 deferred.** AVFoundation hosts AUv2 and AUv3 effects (`aufx`, `aumf`) for
   free, and every Mac ships Apple's set (AUNBandEQ, AUDynamicsProcessor, AUReverb2, AUDelay…).
   VST3 hosting would need the Steinberg SDK and its licence review; it is deferred, not rejected.
6. **Signed like the other bundled tools.** `app/build/afterPack.js` runs
   `swift build -c release --arch arm64`, copies the product to `Contents/Resources/bin/sb-mix-engine`,
   and fails the build unless that copy lists Apple's AUNBandEQ. The existing batched Developer ID
   pass over `bin/` signs it with the hardened runtime and a secure timestamp. It needs no extra
   entitlements, because out-of-process AUs never load into the helper. `mac.signIgnore` already
   skips `bin/`. release.yml checks the signed helper for `flags=0x10000(runtime)` and a Developer
   ID authority, and runs it, before the notarized build ships.

## Consequences

Positive: a plugin crash cannot take down the app. Every routing rule is unit-tested as data. The
graph builder is ready for real-time reuse. Signing and notarization reuse the existing bin/ path.
Negative: Swift joins the toolchain. Builders need Xcode or the Command Line Tools, and `swift test`
runs only on macOS (CI's `macos-packaged` job, and `scripts/verify.sh` on a Mac). Out-of-process
AUs cost some IPC per render quantum. That is fine offline and must be measured before live use. The
Python and Swift engines must stay in parity with point 4.

## References

- ADR-0010: python-stream slot owns child lifecycle (same one-child-per-job shape)
- ADR-0015: numpy-only Python runtime
- ADR-0168: session mixer scope and the `SessionMix` contract
- docs/signing-and-notarization.md: bundled-binary signing
