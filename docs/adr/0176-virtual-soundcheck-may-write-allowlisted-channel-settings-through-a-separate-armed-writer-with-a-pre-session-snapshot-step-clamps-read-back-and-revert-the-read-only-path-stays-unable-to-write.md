# Virtual Soundcheck may write allowlisted channel EQ, high-pass, gate, compressor, fader, FX send and FX return settings through a separate armed writer, with a pre-session snapshot, step clamps, read-back, and channel and session revert; the read-only path stays unable to write

- Status: Proposed (Accepted when Patrick checks the ADR-0176 sign-off line in the threat model; amends ADR-0161 §1, ADR-0075 and ADR-0163 §5 for this tier only)
- Date: 2026-12-24

## Context

Virtual Soundcheck plays a recorded multitrack back through the desk with nobody on stage. Smart
mixing measures each channel and works out setting changes. To hear a change through the real
desk, Sound Buddy has to write it to the console and be able to take it back.

Existing records limit that:

- ADR-0060 (read-only guardrail) puts the guarantee inside `encodeOscMessage` and expects a write
  tier to be a separate surface.
- ADR-0075 and `console-read-only-gate.test.ts` pin the console IPC surface to reads.
- ADR-0161 §1 keeps the Mac read-only. Its Consequences say any write beyond EQ "needs a new ADR,
  not an allowlist edit". This is that ADR for Virtual Soundcheck.
- ADR-0163 designs a Mixer writer for seven parameters. It is not built. Its §5 forbids a
  snapshot revert because a bulk revert during a live service can overwrite the desk.
- ADR-0171 is built. It writes one channel's EQ and high-pass for the vocal EQ coach.

Two facts differ from what ADR-0163 assumed. `packages/console/src/osc-encode.ts` now holds a
shared internal byte encoder, so a second serializer is no longer needed. And ADR-0175 showed
that one socket per query fails on this console family; that was the v0.10.2 failure.

The X32/M32 has no authentication. The rails must be structural, not a habit.

[DESK] marks an address, encoding or grid that comes from the unofficial X32 OSC protocol
document and is not grounded in this repo. It is unverified until the desk run in §17.

## Decision

### 1. Scope and what this amends

- The tier covers X32/M32 input channels 01 to 32 and the FX returns in §3, from the Electron
  main process, during a Virtual Soundcheck session only.
- It amends ADR-0161 §1 ("The Electron/Mac console surface stays read-only"), ADR-0075's
  read-only IPC surface, and ADR-0163 §5 (no snapshot revert). A soundcheck is not a live
  service, so a bounded session revert is acceptable here. **These amendments apply to this tier
  only.**
- The iOS writer (ADR-0161), the vocal EQ coach (ADR-0171) and the Mixer design (ADR-0163) are
  otherwise unchanged. The Mixer tab stays read-only.
- Every value comes from pure deterministic code. No model supplies a value.
- A wider write needs a new ADR, not an allowlist edit.

How the three write records fit together:

| Topic | ADR-0163 (design, not built) | ADR-0171 (built) | This ADR |
|---|---|---|---|
| Encoder | `armed-writer.ts`, own serializer, outside the index | `eq-write.ts`, shared `encodeOscBytes`, exported from the index | 0171's shape with 0163's typed union and deny-prefix recheck |
| Write consent | `mixerWrites` env flag plus arm | Consent plus Labs checkbox | Consent, Labs setting (no env layer) and per-session arm |
| Step size | ±3 dB, gentler only for dynamics | 6 dB per Apply | 0163's magnitudes in both directions, plus session budgets |
| Undo | Per move, no snapshot revert | First snapshot per channel, held in main | Baseline ledger, channel and session revert, desk-wins skip |
| Mismatch | Halt and disarm | Report, keep undo | Halt, disarm, keep revert |
| Mute | Never writable | Refuse a muted channel | Both, plus mute group, DCA, source OFF and `-oo` |

### 2. Encoder separation

- **Read path.** `encodeOscMessage` and `assertReadOnlyOscMessage` stay byte-identical.
  `app/electron/ipc/console.ts` gains no handler. Reads send `/node` only.
- **Encoder.** New `packages/console/src/soundcheck-write.ts` is the only encoder for this tier.
  Its input is a typed union, so no caller can supply an address (ADR-0163 §2).
- **Checks per message, in order.** First its own allowlist assert: address shape, exactly one
  argument, type and range (as ADR-0171 §1). Then `assertReadOnlyOscMessage({ address, args: [] })`,
  which enforces the guard's 12 deny prefixes. Then `encodeOscBytes`.
- **EQ and high-pass.** These kinds delegate inside the package to the unchanged
  `buildChannelEqWrite`. That function builds whole bands, so the encoder keeps only the messages
  for parameters the step changes. A parameter the step does not change is never sent.
- **App reach.** Only `app/electron/ipc/console-soundcheck-write.ts` may reference the encoder.

### 3. Allowlist ceiling

This table is the most the tier may ever write. `NN` is `01` to `32` for channels and `01` to `08`
for FX returns. `B` is an EQ band, `1` to `4`. `BB` is a bus, `01` to `16`.

| Kind | Address | Arg | Per-step clamp | Session budget from baseline | Reachable at launch |
|---|---|---|---|---|---|
| EQ band | `/ch/NN/eq/B/{type,f,g,q}` | as ADR-0171 | gain 3 dB, freq 1 octave, Q ×/÷ 2 | gain −6 to +3 dB, Q 0.7 to 4 | Yes |
| EQ on | `/ch/NN/eq/on` | int 0..1 | switch | n/a | Yes |
| HPF | `/ch/NN/preamp/{hpon,hpf,hpslope}` | as ADR-0171 | ½ octave | 20 to 400 Hz, 1.5 octaves | Yes |
| Gate | `/ch/NN/gate/{on,thr,range,attack,hold,release}` [DESK] | int or float | thr 6 dB, range 6 dB, times ×/÷ 2 | thr −80 to 0, range 3 to 60 | After desk proof |
| Compressor | `/ch/NN/dyn/{on,thr,ratio,knee,mgain,attack,hold,release}` [DESK] | float; ratio is an int index into `RATIO_TOKENS` | thr 3 dB, ratio 1 index, makeup 3 dB, times ×/÷ 2 | thr ±12 dB, makeup 0 to 12 dB | After desk proof |
| Fader | `/ch/NN/mix/fader` | float | 3 dB | ±6 dB, at most +10 dB, never to or from `-oo` | After desk proof |
| FX send level | `/ch/NN/mix/BB/level` [DESK] | float | 3 dB | ±6 dB, at most 0 dB, never to or from `-oo` | After desk proof |
| FX return | `/fxrtn/NN/mix/fader` | float | 3 dB | ±6 dB, at most 0 dB | After desk proof |
| FX slot parameter | `/fx/N/par/PP` | pinned type table | none | none | No (ceiling only) |

`RATIO_TOKENS` is the ordered list in ADR-0163 §3. It and its int encoding are [DESK]. The
fader-to-float inverse and its step grid are also [DESK] (ADR-0163 §10).

### 4. Reachable at launch

- "Reachable at launch" is a code constant, not a setting. No setting, flag or IPC payload can
  widen it.
- The launch set is **EQ band, EQ on and HPF**.
- Gate, compressor, fader, FX send level and FX return join the set one kind at a time. The PR
  that adds a kind carries its passing desk run (§17).
- FX slot parameters stay unreachable. They have no clamp, no budget and no pinned type table yet.
  Making them reachable needs an amendment to this ADR.
- Compressor `knee` has no step clamp in §3. It stays unreachable until an amendment sets one,
  even after the other compressor parameters pass the desk run.

### 5. Never writable

- Mutes: `/ch/NN/mix/on`, mute groups and DCAs.
- Pan, `/ch/NN/mix/BB/on`, and sends to any bus that feeds no FX slot. Those buses are monitor
  mixes.
- Trim, headamp, phantom, source, routing and `/ch/NN/insert`.
- `/ch/NN/gate/mode`, `/ch/NN/dyn/{mode,det,env,pos,keysrc,mix,auto}` and key filters.
- `/fx/N/type`, `/fx/N/source`, and every `/bus`, `/mtx` and `/main` address.
- The 12 deny prefixes: `/save`, `/load`, `/copy`, `/paste`, `/delete`, `/add`, `/undo`, `/scene`,
  `/snapshot`, `/cue`, `/-action`, `/-libs`.
- Any message with no argument.

### 6. Preconditions

All are read from the fresh pre-read (§11), never from a cached value.

- Compressor writes need the mode token `COMP`. On an expander the same change does the opposite.
- Gate writes are refused when the mode token is `DUCK`.
- FX send writes need `isActiveSend` (the send is on and above `-oo`) and a bus that an
  `/fx/N/source` line names.
- A line that is missing, belongs to another path or does not parse refuses the step.

### 7. Step clamps and session budgets

- A step clamp is measured from the pre-read value. A session budget is measured from the baseline
  taken at arm (§10). Both must pass.
- Some budget cells are fixed limits on the value sent, as in ADR-0171 §5: EQ gain −6 to +3 dB,
  EQ Q 0.7 to 4, HPF 20 to 400 Hz, gate threshold and range, makeup 0 to 12 dB, and every
  "at most". The ± figures and the HPF 1.5 octaves are distances from the baseline.
- Clamps work in both directions. ADR-0163's gentler-only rule for dynamics does not apply here.
- Where §3 gives a parameter no budget (EQ frequency, compressor ratio, gate and compressor
  times), only the step clamp and the argument's own range limit it.
- Main computes, clamps and quantizes. A step whose quantized value equals the pre-read value is
  refused as a no-op.

### 8. Three gates

Main re-reads the first two on every write. All three must hold.

1. **Consent.** `consoleNetworkConsentGranted`, granted only by the consent modal (ADR-0006).
   No socket opens before `assertConsoleNetworkConsent` passes.
2. **Labs setting.** `virtualSoundcheckApplyEnabled`, default off. It has **no environment layer**:
   no environment variable or launch argument can turn it on. Its help text says it changes the
   live console.
3. **Per-session arm.** Every session starts disarmed. Arming is an explicit action, is shown by a
   persistent indicator, and is never saved.

A read grant alone can never enable a write.

### 9. Mute guard

A fresh pre-read refuses the **whole step**, and no message is sent, when any of these holds:

- the channel is off (`/ch/NN/mix`);
- the fader is `-oo`;
- the source is OFF or unreadable (`/ch/NN/config`);
- the channel is in a mute group that is active (`/ch/NN/grp` against `/config/mute`);
- a DCA the channel belongs to is muted (`/ch/NN/grp` against `/dca/N`);
- the mapping from recorded track to console channel is unconfirmed.

An FX return has no source or track mapping. Its own on switch, fader, mute groups and DCAs are
checked the same way. The bit order of the group masks is [DESK]; the desk run confirms it.

### 10. Snapshot at arm

- Arming runs one full walk of the 2103 `/node` paths in `SCENE_NODE_PATHS`, over the session
  socket (§13).
- The result is saved under userData `console-captures/` as a `.local.scn` file. It is for manual
  recovery by the engineer. **The app never loads a scene.**
- The same lines are parsed into an in-memory baseline for every writable parameter.
- If the walk is incomplete, or the file cannot be saved, arming fails and nothing is writable.

### 11. Apply sequence

One step runs at a time.

1. Check the three gates (§8), the link state and the pinned console identity.
2. Pre-read the owning `/node` lines.
3. Run the mute guard, preconditions, clamps and budgets.
4. Quantize to the console grid. Refuse a no-op.
5. Encode **every** message. If one is refused, nothing is sent.
6. Record the attempted values in the ledger (§14), so a lost reply can still be reverted.
7. Send in order, at most 20 messages per second.
8. Settle, then read back.

A write datagram is **never retried, queued or replayed**. A lost write shows up in the read-back.

### 12. Read-back tolerances

| Kind | Tolerance |
|---|---|
| EQ and HPF | `readbackMismatches` as built: frequency 4 %, gain 0.25 dB, Q 10 %, HPF frequency 4 %; type, slope and switches exact |
| Gate and compressor threshold | 0.25 dB |
| Fader, FX send level, FX return | 0.1 dB |
| Compressor ratio | exact token |
| Any other gate or compressor parameter | ADR-0163 §18 rule: the larger of the last digit shown and half a grid step |

Comparisons use a tolerance, never float equality. A mismatch or a missing answer halts the
session, disarms it, and keeps revert available.

### 13. One shared session socket

- The session opens one `createSharedConsoleSocket` of its own (ADR-0175). Every read, write,
  read-back and the arm walk uses it, through one serialized queue.
- It never opens a socket per query.
- The queue only orders work inside a running step. It holds no writes across a disconnect.
- The shared light client's `send` has no completion callback, so the read-back is the proof of
  delivery.

### 14. Revert

- One click reverts one channel or the whole session.
- Parameters are restored newest first. For each one, main pre-reads the desk:
  - If the value still equals what Sound Buddy last wrote, it restores the baseline token and
    reads it back.
  - If the value already equals the baseline, there is nothing to send.
  - If the desk changed it, the desk value stays and is listed for the engineer. **The desk wins**
    (ADR-0163 §5).
- After an unconfirmed write, the attempted value also counts as Sound Buddy's.
- **Revert needs consent only.** It does not need the arm state or the Labs setting, so it
  survives a relock.
- Revert is exempt from step clamps, session budgets and the mute guard. It still uses the same
  encoder, allowlist and rate limit.
- The ledger is keyed by console IP and identity. Revert never writes to a different console.
- A parameter leaves the ledger only after its restore is confirmed.
- The console's own global undo is never used.

### 15. Auto relock

The session disarms on any of these:

- 2 minutes without a write or a measured pass;
- the link is not online;
- the console IP or identity changes;
- Electron `powerMonitor` reports `suspend` or `lock-screen`;
- consent is revoked, the feature flag is off, or the Labs setting is off;
- any read-back failure.

Reconnecting never re-arms. Arming again takes a new snapshot file, but the ledger keeps the
original baseline of any parameter that has not been reverted. Otherwise a second arm would make
revert return to Sound Buddy's own value.

### 16. Renderer isolation and gate tests

- IPC carries `{ stepId }` or `{ channel }` only. Main looks up the value it computed itself
  (ADR-0163 §15). The renderer cannot supply an address, value or IP. An unknown or stale id is
  refused.
- The gate tests are **extended in the same PR as the writer, and no existing assertion is
  loosened**:
  - `console.ts` keeps its exact handler list, and the read modules keep their checks.
  - No non-test file in `app/` except `console-soundcheck-write.ts` may name the new encoder. The
    scan covers all of `app/electron` and `app/renderer/src`, not only `app/electron/ipc`.
  - `console-soundcheck-write.ts` may not name `encodeOscMessage`, `encodeEqWriteMessage` or
    `buildChannelEqWrite`.
  - The soundcheck write IPC channels are pinned by name.
  - `mixer-read-only-gate.test.ts` passes unchanged.
- A package test encodes every never-writable address family (§5) and expects a refusal.

### 17. Real desk proof

Modeled on ADR-0163 §13. Run on a real X32 or M32 with no service in progress and the PA muted.
The PR that makes a kind reachable records every datagram sent, every `/node` reply and
screenshots. A failed item keeps that kind unreachable.

- [ ] Disarmed: apply a step. The log shows no write.
- [ ] Arm. The walk reads 2103 of 2103 paths over one source port and saves the `.local.scn` file.
- [ ] Break the link during the walk. Arming fails.
- [ ] EQ band, EQ on and HPF: apply one step each. The desk screen and the read-back agree. This
      confirms the band type and slope enums.
- [ ] Gate: confirm each [DESK] address, its argument type and its grid. Confirm `DUCK` is refused.
- [ ] Compressor: confirm each [DESK] address, the int ratio encoding and the full `RATIO_TOKENS`
      order, including tokens of 10 and above. Confirm a non-`COMP` mode is refused.
- [ ] Fader, FX send level and FX return: confirm the address and level grid. Confirm `-oo` is
      refused. Confirm a send to a monitor bus is refused.
- [ ] Only the changed parameters are sent. Neighboring EQ bands do not move.
- [ ] Mute guard: channel off, fader `-oo`, source OFF, active mute group and muted DCA each refuse
      with nothing sent. Test more than one mute group and DCA to confirm the mask bit order.
- [ ] Stereo-linked channels and FX returns: apply a step to one side. Record what the desk does to
      the other side.
- [ ] Revert one channel, then a session. Every value returns to its baseline token.
- [ ] Desk wins: change a written parameter on the desk, then revert. The desk value stays and is
      listed.
- [ ] Relock on each trigger in §15. Revert still works after a relock while consent stands.
- [ ] Pull the cable between write and read-back. The session halts and disarms, and nothing is
      resent on reconnect.
- [ ] Meters and the console watch stay live beside the session socket (the four-client cap,
      ADR-0063).

## Consequences

Positive:

- A suggested change can be heard through the real desk in one step and taken back in one click.
- The rails are structural: a typed input with no address, two address checks, main-held values,
  and gate tests that stop any other file from reaching the encoder.
- The read-only path is unchanged and stays unable to write.

Negative:

- **The console has no authentication.** These rails stop our own mistakes, not a hostile device on
  the LAN. ADR-0060's management-VLAN advice still stands.
- **Snapshots are in memory.** The baseline and the ledger are lost when the app quits or crashes,
  and one-click revert goes with them. The saved `.local.scn` file remains, but the engineer must
  restore it by hand.
- **[DESK] addresses are unverified until the desk run.** The EQ and HPF enums in the launch set
  have also not been checked by writing to a real desk (ADR-0171).
- **The consent dialog copy stays read-only while the feature is in Labs** (the ADR-0171
  precedent). The Labs setting and the arm step carry the write disclosure. If writes leave Labs,
  the dialog must name them and existing grants must be confirmed again.
- Compressor ratio, EQ frequency and gate and compressor times have no session budget. Repeated
  steps can move them across their full range.
- Channel and FX return linking is not guarded. If the desk copies a write to a linked partner, the
  partner is outside the ledger and revert may not restore it. The desk run records the behavior.
- `/node` text can be truncated (ADR-0163 §18), so revert restores the nearest grid value to the
  baseline token.
- Arming is slow. The measured walk took 22.9 seconds for 2103 paths.
- The session socket is one more client on a console that silently ignores clients past four.
- Baseline files contain channel names. They stay on this Mac and are never sent anywhere.

## References

- [ADR-0006: consent modal only](0006-tier-2-console-network-consent-is-granted-only-by-the-first-run-modal-never-by-a-settings-toggle.md)
- [ADR-0060: read-only guardrail inside encodeOscMessage](0060-read-only-guardrail-is-enforced-inside-encodeoscmessage-itself-not-by-callers.md)
- [ADR-0063: four-client cap](0063-silent-four-client-cap-refusal-is-detected-via-absence-of-meters-frames-not-absence-of-xremote-pushes.md)
- [ADR-0075: read-only console IPC surface](0075-the-console-ipc-surface-is-read-only-by-construction-two-read-channels-guarded-by-a-source-scan-gate.md)
- [ADR-0161: iOS EQ-only writer](0161-ios-may-write-console-eq-only-through-a-separate-armed-writer-with-delta-limits-auto-relock-and-pre-session-undo-the-read-only-path-stays-unable-to-write.md)
- [ADR-0163: Mac Mixer armed writer](0163-the-mac-mixer-may-write-seven-channel-parameters-only-through-a-separate-armed-writer-with-read-back-and-per-move-undo-the-read-only-path-stays-unable-to-write.md)
- [ADR-0171: Mac vocal EQ coach writer](0171-the-mac-vocal-eq-coach-may-write-one-channels-eq-and-high-pass-through-an-allowlisted-encoder-behind-consent-and-a-separate-labs-opt-in-with-explicit-apply-caps-mute-refusal-and-main-held-undo.md)
- [ADR-0175: one shared console socket](0175-a-console-watch-queries-over-one-shared-socket-and-a-missed-node-reply-never-ends-it.md)
- [Tier 1/Tier 2 threat model](../security/tier-1-tier-2-threat-model.md)
- [Unofficial X32/M32 OSC protocol (P-G. Maillot)](https://sites.google.com/site/patrickmaillot/x32): source of the [DESK] addresses
