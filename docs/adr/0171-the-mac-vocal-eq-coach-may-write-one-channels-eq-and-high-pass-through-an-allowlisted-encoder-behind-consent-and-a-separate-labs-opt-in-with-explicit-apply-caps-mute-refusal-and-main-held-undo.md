# The Mac vocal EQ coach may write one channel's EQ and high-pass through an allowlisted encoder, behind consent and a separate Labs opt-in, with explicit Apply, caps, mute refusal and main-held undo

- Status: Accepted (amends ADR-0161 §1 and ADR-0075 for this one write)
- Date: 2026-12-20

## Context

Stages 1 and 2 of the vocal auto-EQ epic (docs/epics/vocal-auto-eq.md, #1938, #1939) ship a
deterministic coach in Analyze. It lists a high-pass and up to four bell moves in console units.
The engineer must then dial each move in by hand. Stage 3 (#1940) closes that loop on the
Mac. The epic names three prerequisites: an ADR, an update to the threat model, and a write
consent tier on top of ADR-0006.

Four existing records say the Mac console surface is read-only:

- ADR-0060 (read-only guardrail) puts the guarantee inside `encodeOscMessage`. It expects a
  future write tier to be "a separate, explicitly constructed surface".
- ADR-0075 and `console-read-only-gate.test.ts` pin the console IPC surface to reads.
- ADR-0161 §1 allows EQ writes on iOS only, and says the Electron surface stays read-only.
- The threat model's Mitigation 2 says no write commands exist except the iOS writer.

The X32/M32 has no authentication. A wrong write lands on a live mix with a congregation
listening. The rails must be structural (code that cannot send anything else) and not a habit.

## Decision

1. **Scope: one input channel's EQ and high-pass, nothing else.** The only writable addresses
   are `/ch/[01-32]/eq/[1-4]/{type,f,g,q}`, `/ch/[01-32]/eq/on`, and
   `/ch/[01-32]/preamp/{hpon,hpf,hpslope}`. Each message must carry exactly one argument of
   the correct OSC type and range: floats in [0, 1], and integer enums in range (band type
   0-5 in the protocol order LCut, LShv, PEQ, VEQ, HShv, HCut; HPF slope 0-2 for 12/18/24
   dB/oct; on/off 0-1). Faders, mutes, trim, sends, routing, buses, the main EQ, scenes,
   `/-action` and every other address stay unwritable. A wider write needs a new ADR, not an
   allowlist edit.
2. **A separate encoder, and the read path is unchanged.** `packages/console` exports
   `encodeEqWriteMessage`, which runs `assertEqWriteMessage` and then encodes.
   `encodeOscMessage` still runs the untouched `assertReadOnlyOscMessage`. Both call an
   internal, unguarded byte encoder (`osc-encode.ts`) that the package index does not export.
   In the app, only `console-eq-write.ts` may reference the write encoder or
   `buildChannelEqWrite`. Its IPC wiring is in `console-eq-write-ipc.ts`, outside `console.ts`.
   `console-read-only-gate.test.ts` pins both rules. The Mixer tab stays read-only
   (`mixer-read-only-gate.test.ts`).
3. **Two gates, both re-read in main on every call.** `consoleNetworkConsentGranted` (ADR-0006,
   granted only by the consent modal) AND a new setting, `vocalAutoEqConsoleWriteEnabled`.
   The new setting defaults to off and has its own Settings ▸ Labs checkbox under the Vocal EQ
   coach row. Its help text says it changes the live console. The consent modal copy still
   names reads only. The Labs checkbox is the write consent, so a read grant alone can never
   enable a write.
4. **Explicit Apply only.** The coach shows "Apply to console" only for an `absolute` result,
   because only an absolute result is the whole channel EQ. The engineer must pick the target
   console channel. The button is disabled, with the reason shown, when consent is missing, no
   console is being watched, or no channel is picked. There is no continuous or automatic
   mode. The epic's optional "slow continuous mode" is out of scope for this decision.
5. **Main never trusts the renderer.** Main checks the channel (1-32), at most four bands,
   bell (`peq`) bands only, gain −6 to +3 dB, Q 0.7 to 4, frequency 20 Hz to 20 kHz, and an
   HPF of 20 to 400 Hz at 12, 18 or 24 dB/oct. Only these numeric fields are copied forward.
6. **Read before writing, and refuse when unsure.** Before every Apply, main reads the
   channel's `/mix`, `/preamp`, `/eq` and `/eq/1-4` over the existing `/node` read path. It
   refuses the Apply in these cases:
   - the channel's own on switch is off (muted);
   - a line is missing, belongs to another channel, or does not parse;
   - a band type or HPF slope is unknown;
   - an active band is a low cut or high cut (the coach only replaces bells and shelves);
   - any band would move by more than `MAX_BAND_GAIN_CHANGE_DB` (6 dB) from the console's
     current value. A band on a switched-off EQ counts as flat.

   Bands the coach does not use are set to a flat bell. The EQ is switched on.
7. **Undo is a snapshot held in main.** The first reading before an Apply is stored in main,
   keyed by console IP and channel. A later Apply does not replace it, so Undo always returns
   to the EQ the channel had before Sound Buddy first changed it. Undo takes no EQ values from
   the renderer. It restores the snapshot exactly, including any band type, the EQ on switch
   and the HPF. The snapshot is dropped only after a readback confirms the restore. The
   console's own global undo is never used.
8. **Read back and say what did not land.** After a short settle (`READBACK_SETTLE_MS`), main
   reads the channel again. It reports every parameter that differs by more than the console's
   own step size. The renderer shows these differences, and Undo stays available.
9. **One change at a time.** A second Apply or Undo is refused while one is still running.
   Messages are encoded before the socket opens, so if one message is refused, nothing is sent.
   The messages are then sent in order on one socket, HPF first and EQ on last.

## Consequences

Positive: the coach's suggestion can be applied on the console in one press. The rails are
structural. A separate encoder has an allowlist of 8 address shapes. Gate tests stop any other
file from reaching that encoder. Main validates every field and holds the undo state, so a
compromised or buggy renderer can at most apply a bounded bell EQ to one channel, and it can
always be undone. The read-only path and the Mixer stay unable to write.

Negative:
- "Sound Buddy only reads your console" is no longer true on the Mac while the Labs opt-in
  is on. The consent modal and its scope list still say read-only. The Labs checkbox and the
  coach subtitle carry the write disclosure. If writes ever leave Labs, the modal copy must
  name them and existing grants must be re-confirmed (the same rule as the ADR-0161 amendment).
- The console has no authentication. These rails protect against our own mistakes, not
  against a hostile device on the LAN. The management-VLAN advice in ADR-0060 still stands.
- Mute detection reads only the channel's own on switch. A mute group or a DCA mute is not
  seen. A desk change made after an Apply is overwritten by Undo.
- The renderer tracks one Undo target. If channels A and B are both applied, A's snapshot
  stays in main until the app restarts, and the coach offers Undo only for B.
- Snapshots live in memory and are lost on restart.
- The epic's feedback freeze and dB-per-second rate cap are not built. They matter only for a
  continuous mode, and this decision rules that mode out.
- The enum orders and inverse scalings match the published X32/M32 protocol, the iOS writer and
  the existing forward scalings. They have not yet been checked against a real M32 by writing.

## References

- [Issue #1940 — Vocal auto-EQ stage 3](https://github.com/on-par/sound-buddy/issues/1940)
- [Epic: vocal auto-EQ](../epics/vocal-auto-eq.md)
- [Tier 1/Tier 2 threat model](../security/tier-1-tier-2-threat-model.md)
- [ADR-0006 — consent modal only](0006-tier-2-console-network-consent-is-granted-only-by-the-first-run-modal-never-by-a-settings-toggle.md)
- [ADR-0060 — read-only guardrail inside encodeOscMessage](0060-read-only-guardrail-is-enforced-inside-encodeoscmessage-itself-not-by-callers.md)
- [ADR-0075 — console IPC surface is read-only by construction](0075-the-console-ipc-surface-is-read-only-by-construction-two-read-channels-guarded-by-a-source-scan-gate.md)
- [ADR-0161 — iOS EQ-only writer](0161-ios-may-write-console-eq-only-through-a-separate-armed-writer-with-delta-limits-auto-relock-and-pre-session-undo-the-read-only-path-stays-unable-to-write.md)
- [Unofficial X32/M32 OSC protocol (P-G. Maillot)](https://sites.google.com/site/patrickmaillot/x32)
