# Tier 1 / Tier 2 data-flow threat model

- **Issue:** [#379](https://github.com/on-par/sound-buddy/issues/379)
- **Source:** Council deliberation 2026-07-14 (Security Engineer proposal, 9/9)
- **Epic:** [#383](https://github.com/on-par/sound-buddy/issues/383)
- **Date:** 2026-07-18
- **Status:** Approved — Patrick, 2026-10-10 CT (amended by ADR-0161). The ADR-0176 amendment
  (Virtual Soundcheck writes) awaits Patrick's sign-off; see [Review & sign-off](#review--sign-off).
- **Related:** [#371](https://github.com/on-par/sound-buddy/issues/371) (OSC feasibility
  spike — blocked on this doc), [#378](https://github.com/on-par/sound-buddy/issues/378)
  (consent modal), [#383](https://github.com/on-par/sound-buddy/issues/383) (epic)

The council mandated this document (9/9, 2026-07-14) before any Tier 2
(console-network) work begins, including the OSC feasibility spike #371. It classifies
all 22 features from the Drew Brashler + MxU research synthesis, provides data-flow
diagrams for each tier, an attack-surface analysis for Tier 2, and documented
mitigations.

---

## Tier definitions

- **Tier 1 (local-only):** the feature consumes only local inputs — audio files, the
  local microphone, or imported `.scn` scene files (parsed by
  `packages/scene-inspector`) — and produces only local outputs. No sockets opened, no
  packets sent. Ships freely.
- **Tier 2 (console-network):** the feature opens an OSC-over-UDP session to a Midas
  M32/X32 console on the church LAN. New attack surface. Must not ship before the #378
  consent modal and this doc's mitigations exist. Read-only OSC only; anything requiring
  **write** access to the console (e.g. one-knob novice mode applying settings) is out
  of scope for v1 entirely, not merely Tier 2. **Amended 2026-10-10 by
  [ADR-0161](../adr/0161-ios-may-write-console-eq-only-through-a-separate-armed-writer-with-delta-limits-auto-relock-and-pre-session-undo-the-read-only-path-stays-unable-to-write.md)
  (Patrick approved, [#1660](https://github.com/on-par/sound-buddy/issues/1660)):** the iOS
  app may write channel and Main LR **EQ only**, through a separate armed writer with
  delta limits, auto-relock and pre-session undo. **Amended 2026-12-20 by
  [ADR-0171](../adr/0171-the-mac-vocal-eq-coach-may-write-one-channels-eq-and-high-pass-through-an-allowlisted-encoder-behind-consent-and-a-separate-labs-opt-in-with-explicit-apply-caps-mute-refusal-and-main-held-undo.md):** the
  Mac vocal EQ coach may write one input channel's EQ and high-pass. **Amended 2026-12-24
  by [ADR-0176](../adr/0176-virtual-soundcheck-may-write-allowlisted-channel-settings-through-a-separate-armed-writer-with-a-pre-session-snapshot-step-clamps-read-back-and-revert-the-read-only-path-stays-unable-to-write.md)
  (sign-off pending):** Virtual Soundcheck on the Mac may write only the channel EQ,
  high-pass, gate, compressor, fader, FX send and FX return settings on that ADR's
  allowlist, through its own armed writer. Only EQ and high-pass are reachable at launch.
  All other writes, from the Mac app or the iOS app, remain out of scope.

**Key boundary nuance:** importing a `.scn` **file** is Tier 1 (file parsing, no
network); reading the same data **live over OSC** is Tier 2. Several features therefore
have a Tier 1 as-scoped form and a Tier 2 "live" variant — see the Notes column below.

---

## Existing network surfaces (outside the tier model)

"Fully local" in this document, and elsewhere in Sound Buddy's messaging, refers
specifically to **audio and console data**. The app already has pre-existing,
disclosed control-plane network touchpoints, none of which carry audio or console
data:

1. **License activation/validation** against the Cloudflare worker (Stripe-backed).
2. **The check-only updater** hitting GitHub releases.
3. **The user-supplied AI narrative endpoint** — local Ollama or the user's own API
   key. The app never proxies AI requests (see CLAUDE.md design decision).

The license/Stripe code path stays fully decoupled from any console-networking code
(#378 requirement) — see [Mitigations](#mitigations).

---

## Feature classification

Frozen classification from the council transcript, #371, #378, #383, and the
synthesis groups A–E. Group legend: A = EQ Curve Targets & Harshness Detection
(#1–4), B = Compression/Dynamics (#5–10), C = Routing & Gain-Structure Diagnostics
(#11–14), D = Troubleshooting Wizards (#15–17), E = Workflow/UX (#18–22).

| # | Feature | Group | Tier | v1 status | Notes / Tier 2 variant |
|---|---------|-------|------|-----------|-------|
| 1 | Acoustic Guitar EQ Recipe | A | Tier 1 | → blog (#380) | static content |
| 2 | Harshness Rules Engine | A | Tier 1 | post-launch (#381) | file-analysis form; live-console-spectrum variant is Tier 2 |
| 3 | Dynamic EQ Advisor | A | Tier 2 | killed (wontfix-v1) | needs live console telemetry |
| 4 | De-Esser Starting Points | A | Tier 1 | → blog (#380) | static content |
| 5 | Vocal Compressor Starting Preset | B | Tier 1 | → blog (#380) | static content |
| 6 | Genre-Realistic Comp Path | B | Tier 1 | killed | advisory content, no console |
| 7 | Acoustic Guitar Comp Recipe | B | Tier 1 | → blog (#380) | static content |
| 8 | Series Compression Chain Advisor | B | Tier 1 | killed | via imported .scn; live variant Tier 2 |
| 9 | Gate Attack Warning | B | Tier 1 | killed | recording analysis |
| 10 | One-Knob Novice Mode | B | Tier 2 | killed | would need console **write** — excluded from v1 scope entirely |
| 11 | Bus Tap Point Advisor | C | Tier 1 | killed | via imported .scn (scene-inspector); live variant Tier 2 |
| 12 | Gain Structure Checker | C | Tier 1 | shipped as post-service report (#368) | full live version is Tier 2 (#371) |
| 13 | Input Block Conflict Checker | C | Tier 2 | killed | live console config required (#371) |
| 14 | Multi-Console Gain Ownership Flag | C | Tier 2 | killed | multi-console live state (#371) |
| 15 | Feedback Ring-Out Assistant | D | Tier 1 | mvp-in P0 (#366) | local mic/RTA FFT — explicitly NOT console API |
| 16 | Doubling/Phase Bug Detector | D | Tier 1 | mvp-in as guided checklist (#370) | "with live routing" variant is Tier 2 (#371) |
| 17 | Level-Mismatch Clip Diagnostic | D | Tier 1 | killed | recording analysis |
| 18 | Channel Build-Order Guide | E | Tier 1 | mvp-in (#367) | UI content |
| 19 | Rough-Pass / Contextual-Pass Mode | E | Tier 1 | mvp-in (#365) | UI mode |
| 20 | Skill-Tree Onboarding | E | Tier 1 | thin slice #374; full deferred (#382) | content/progression |
| 21 | Reverb/Delay Send Correctness Check | E | Tier 1 | killed | via imported .scn; live variant Tier 2 |
| 22 | DCA/Mute-Group Template | E | Tier 1 | killed | as template/content; applying live to console = write = out of scope |

---

## Tier 1 data flow

```mermaid
flowchart LR
    subgraph Sources
        AF[Audio file]
        MIC[Local microphone]
        SCN[Imported .scn scene file]
    end

    subgraph Local analysis
        SOX["Bundled sox / ffprobe"]
        PY["Bundled Python: numpy/scipy"]
        SI["packages/scene-inspector"]
    end

    RC["Report card / recommendations in the renderer"]
    DISK[("Local disk (user-chosen folder)")]
    LLM["User-supplied LLM: Ollama localhost or the user's own API key"]

    AF --> SOX
    MIC --> SOX
    SOX --> PY
    SCN --> SI
    PY --> RC
    SI --> RC
    RC --> DISK
    RC -. optional, user-initiated .-> LLM

    style LLM stroke-dasharray: 5 5
```

No network boundary is crossed by audio or console data in Tier 1. The only
optional, dashed edge — report summary to a user-supplied LLM — is user-initiated,
disclosed, and never proxied through Sound Buddy's own infrastructure.

---

## Tier 2 data flow

```mermaid
flowchart LR
    subgraph LAN["Trust boundary: church LAN"]
        CONSOLE["Midas M32/X32 console"]
    end

    subgraph App["Electron main process"]
        CONSENT["Consent modal gate (#378)"]
        UDP["UDP socket: OSC read-only queries"]
    end

    ANALYSIS["Local analysis"]
    UI["Renderer UI"]

    CONSENT -->|user opts in| UDP
    UDP <-->|"OSC queries: channel names, levels, routing config"| CONSOLE
    UDP --> ANALYSIS
    ANALYSIS --> UI
```

The consent modal (#378) gates every Tier 2 code path before the socket ever opens.
The OSC session is read-only and stays inside the church LAN trust boundary drawn
above — there is no cloud relay, and console data never leaves the LAN session.

---

## Tier 2 attack surface

1. **Unauthenticated, unencrypted protocol.** X32/M32 OSC has no authentication or
   transport security; any device on the LAN can read or spoof traffic.
2. **UDP spoofing / malicious responder.** Forged source addresses; a hostile device
   impersonating the console and feeding crafted responses.
3. **Untrusted input into the app.** The OSC parser processes attacker-controllable
   packets; malformed or oversized packets target parser bugs in the Electron main
   process.
4. **User-supplied console address.** Connect-to-arbitrary-IP risk — the app could be
   coerced into sending OSC traffic to hosts outside the LAN.
5. **Console availability.** App-side bugs or retry storms could flood the console
   mid-service (church WiFi instability is a known concern from #371).
6. **Discovery behavior.** Subnet scanning for consoles resembles hostile behavior on
   shared networks; discovery must be bounded and user-initiated.
7. **Brand/privacy risk.** Console access makes "fully local" *conditionally* true;
   nondisclosure of that fact is itself a threat — this is the council's core "why"
   for requiring this document before Tier 2 work starts.

---

## Mitigations

1. **First-run consent modal (#378).** Unmistakable opt-in, revocable in Settings,
   names exactly what is read. Gates every Tier 2 code path before any socket opens.
   Addresses: brand/privacy risk (7).
2. **Read-only OSC enforced in code.** Allowlist of query address patterns; no
   write/set commands exist anywhere in the codebase (#378 "read-only scope enforced
   in code"). Addresses: unauthenticated/unencrypted protocol (1), untrusted input (3).
   *Amended by ADR-0161: the iOS EQ-only writer (`ConsoleEQWriter`) is the single exception;
   the read-only path still cannot produce a write. That writer is not in the iOS app since
   the console link was removed for the 0.9.0 launch (ADR-0161, 2026-12-28 amendment).*
   *Amended by ADR-0171: on the Mac, the vocal EQ coach's channel EQ/high-pass write
   (`encodeEqWriteMessage`) is a second, separately encoded exception, covered in
   "Tier 2 write surface: vocal EQ apply (Mac)" below. The read-only path still cannot
   produce a write.*
   *Amended by ADR-0176: the Virtual Soundcheck writer
   (`packages/console/src/soundcheck-write.ts`) is a third, separately encoded exception,
   covered in "Tier 2 write surface: Virtual Soundcheck (Mac)" below. It accepts no
   caller-supplied address. The read-only path still cannot produce a write.*
3. **Local-subnet-only enforcement.** Console IP must be RFC 1918 and on-link;
   public/off-subnet addresses are refused with an actionable error. Addresses:
   user-supplied console address (4).
4. **No cloud relay, ever.** No raw console data is persisted or transmitted beyond
   the LAN session. Addresses: brand/privacy risk (7).
   *Exception for local files: the scene capture (#889) and the ADR-0176 arm snapshot save console
   settings, including channel names, under userData on this Mac. They are never transmitted.*
5. **Defensive OSC parsing.** Bounded packet size, strict type/length validation; the
   parser is treated as an untrusted-input surface and unit-tested against malformed
   packets. Addresses: UDP spoofing/malicious responder (2), untrusted input (3).
6. **Rate limiting + bounded exponential backoff on queries.** Offline/degraded mode
   is specified for every Tier 2 feature (#371 requirement). Addresses: console
   availability (5).
7. **Bounded, user-initiated console discovery.** No background subnet sweeps.
   Addresses: discovery behavior (6).
8. **Decoupled licensing.** The licensing/Stripe code path is fully decoupled from
   console-networking modules (#378). Addresses: brand/privacy risk (7), and limits
   blast radius if console-networking code is ever compromised.
9. **Off by default.** Tier 2 features are off by default; Tier 1 builds contain no
   reachable console-network code paths. Addresses: all surfaces above by default-deny.

---

## Tier 2 write surface: vocal EQ apply (Mac)

Added by [ADR-0171](../adr/0171-the-mac-vocal-eq-coach-may-write-one-channels-eq-and-high-pass-through-an-allowlisted-encoder-behind-consent-and-a-separate-labs-opt-in-with-explicit-apply-caps-mute-refusal-and-main-held-undo.md)
([#1940](https://github.com/on-par/sound-buddy/issues/1940)). The vocal EQ coach in Analyze
can set one input channel's high-pass and four EQ bands on the console, and undo that change.
It is off by default. It runs only when the user presses "Apply to console" or "Undo on
console".

```mermaid
flowchart LR
    UI["Renderer: coach result + chosen channel"] -->|"apply / undo request (untrusted)"| MAIN
    subgraph App["Electron main process"]
        MAIN["console-eq-write.ts: gate, validate, read, plan, snapshot"]
        ENC["encodeEqWriteMessage (EQ/HPF allowlist)"]
        MAIN --> ENC
    end
    MAIN <-->|"/node reads: mix, preamp, eq, eq/1-4"| CONSOLE["Midas M32/X32 console"]
    ENC -->|"/ch/NN/eq/B/type,f,g,q  /ch/NN/eq/on  /ch/NN/preamp/hpon,hpf,hpslope"| CONSOLE
```

### Threats

- **W1. Wrong or oversized write on a live mix.** A bug, a stale result, or a bad payload
  could put a large boost or cut on a channel during a service, and feedback could follow.
- **W2. A write outside EQ.** A bug or a crafted payload could reach faders, mutes, routing,
  scenes or `/-action`.
- **W3. A compromised or buggy renderer.** The renderer could send any values, any channel,
  or many requests.
- **W4. Silent write.** The user could change the console without meaning to, for example
  through an automatic mode, a timer, or a read-only consent grant.
- **W5. No way back.** After a bad write the engineer could not easily restore the previous
  EQ, especially if the band types changed.
- **W6. Write lands differently than intended.** The console could drop UDP packets, or step
  and clamp values, so the console state differs from what the app shows.
- **W7. Writing to a muted or wrong channel.** A muted channel gives no audible check. A
  channel picked by mistake changes the wrong source.
- **W8. LAN attacker.** The console has no authentication. Any device on the LAN can already
  write to it, and it can also spoof the readback that the app trusts.

### Mitigations

| # | Mitigation | Threats |
|---|------------|---------|
| WM1 | A separate encoder, `encodeEqWriteMessage`, allows only 8 address shapes on input channels 01-32. Each needs exactly one argument of the right type and range. The read-only `encodeOscMessage` guard is unchanged. The unguarded byte encoder is not exported. Gate tests stop any other main-process file from reaching the write encoder, and keep `console.ts` and the Mixer read-only. | W2, W3 |
| WM2 | Two gates are re-read in main on every call: console consent (ADR-0006) and a separate Labs opt-in. The opt-in defaults to off and its help text says it changes the live console. | W4 |
| WM3 | Writes happen only on an explicit button press, only for a full-EQ (absolute) result, and only on a console channel the user picked. There is no timer, auto-apply or continuous mode. One change runs at a time. | W4, W7 |
| WM4 | Main validates the payload: channel 1-32, at most 4 bell bands, gain −6 to +3 dB, Q 0.7 to 4, 20 Hz to 20 kHz, and an HPF of 20-400 Hz at 12, 18 or 24 dB/oct. A band may move at most 6 dB from the console's current value. Active low cuts and high cuts are never replaced. | W1, W3 |
| WM5 | Main reads the channel before writing. It refuses a muted channel, and it refuses when a reply is missing, belongs to another channel, or does not parse. | W1, W7 |
| WM6 | Main stores the first pre-apply reading, keyed by console IP and channel. Undo takes no values from the renderer, restores that reading exactly, and is dropped only after a readback confirms it. The console's global undo is never used. | W3, W5 |
| WM7 | Main reads back after every write and lists each parameter that differs by more than the console's step size. Undo stays available. | W6 |
| WM8 | All messages are encoded before the socket opens, so a refused message sends nothing. Messages are sent in order on one socket. | W2, W6 |
| WM9 | Residual risk for W8 is unchanged: these rails stop our own mistakes, not a hostile host. A spoofed readback can only hide a mismatch or block an apply. The write itself is still bounded by WM1 and WM4. Keep the console on a management VLAN (ADR-0060). | W8 |

### Residual risks

- Mute detection reads only the channel's own on switch. Mute groups and DCA mutes are not seen.
- Undo overwrites any desk change made to that channel after the Apply.
- Snapshots are held in memory only. A restart loses Undo.
- The consent modal copy still names reads only. The write disclosure is in the Labs opt-in.
  If writes leave Labs, the modal and its scope list must name them.
- Feedback detection and a dB-per-second rate cap are not built. They matter only for a
  continuous mode, and ADR-0171 rules that mode out.
- Enum orders and inverse scalings follow the published protocol and the iOS writer. They
  have not yet been checked by writing to a real M32.

---

## Tier 2 write surface: Virtual Soundcheck (Mac)

Added by [ADR-0176](../adr/0176-virtual-soundcheck-may-write-allowlisted-channel-settings-through-a-separate-armed-writer-with-a-pre-session-snapshot-step-clamps-read-back-and-revert-the-read-only-path-stays-unable-to-write.md),
which holds the full allowlist, clamps and budgets. During a Virtual Soundcheck session the
app can change allowlisted channel and FX return settings, and revert them. It is off by
default.

```mermaid
flowchart LR
    UI["Renderer"] -->|"stepId or revert target only (untrusted)"| MAIN
    subgraph App["Electron main process"]
        MAIN["console-soundcheck-write.ts: gates, guard, clamps, ledger"]
        ENC["soundcheck-write.ts encoder (typed allowlist)"]
        MAIN --> ENC
    end
    MAIN <-->|"/node reads"| CONSOLE["Midas M32/X32 console"]
    ENC -->|"allowlisted settings, one shared socket"| CONSOLE
    MAIN -->|"snapshot at arm"| DISK[("userData console-captures: .local.scn")]
```

### Threats and mitigations

| # | Threat | Mitigation |
|---|--------|------------|
| V1 | A wrong or oversized change reaches the PA. | Per-step clamps from a fresh pre-read, plus session budgets from the baseline. A switched-off EQ counts as flat, so switching it cannot bypass the gain clamp. One step at a time, at most 20 messages per second. |
| V2 | A write reaches a mute, monitor mix, routing or scene. | A typed encoder with no caller-supplied address, its own allowlist, then the guard's 12 deny prefixes. FX sends only to a bus that feeds an FX slot. |
| V3 | A compromised or buggy renderer sends values. | Apply carries a `stepId` only. Revert names a channel, an FX return or the session. Main uses the value it computed. Gate tests stop any other file from reaching the encoder. |
| V4 | A silent write. | Three gates: consent, a Labs setting with no environment layer, and an arm step per session. No writes outside a Virtual Soundcheck session. Auto relock after 2 minutes idle, at session end, and on link, identity, power, consent or read-back trouble. |
| V5 | A change on a muted or wrong channel is not heard until later. | The mute guard refuses the whole step for channel off, `-oo`, source OFF, active mute group, muted DCA or unconfirmed mapping. |
| V6 | No way back. | A 2103-path snapshot at arm, and revert per channel or session. Revert needs consent only. It skips any value the desk changed, and a desk change seen before a step becomes the value revert restores. |
| V7 | A lost or altered write. | Read-back after every step. A mismatch or no answer halts and disarms. A write is never retried, queued or replayed. |
| V8 | The writer crowds out other console clients. | One shared socket per session (ADR-0175), never one per query. |
| V9 | A hostile LAN device writes to the console or spoofs a reply. | Not mitigated: the console has no authentication. A spoofed reply can mislead a step or a revert, but each write stays inside the allowlist. Keep the console on a management VLAN ([ADR-0060 OSC spike](../adr/0060-osc-feasibility-spike-371-concludes-feasible-with-environmental-security-risk-packages-console-owns-the-wire-format-electron-main-owns-the-socket.md)). |

### Residual risks

- The baseline and revert ledger are in memory. A restart loses one-click revert. The saved
  `.local.scn` file is for manual recovery only.
- Gate, compressor, FX send and level-grid details are unverified until the ADR-0176 desk run,
  so those kinds are unreachable at launch. The launch EQ and high-pass enums have not been
  checked by writing to a real M32 either.
- Some parameters have no session budget, and the high-pass switch and slope have no step clamp
  either (ADR-0176 §7).
- A lost write smaller than the read-back tolerance can pass as applied.
- Sound Buddy does not check that a channel is fed by playback rather than a live input.
- The desk may copy a write to a stereo-linked partner, which is outside the revert ledger.
- Arming saves console data, including channel names, to local disk (Mitigation 4 exception). It is
  never transmitted.
- The consent modal copy still names reads only while the feature is in Labs. If writes leave
  Labs, the modal must name them and existing grants must be confirmed again.

---

## Review & sign-off

Acceptance criteria from #379:

- [x] All 22 features from the research synthesis are classified as Tier 1 or Tier 2.
- [x] Tier 1 and Tier 2 data-flow diagrams exist.
- [x] Tier 2 attack surface is analyzed.
- [x] Mitigations are documented and mapped to the surfaces they address.
- [x] **Reviewed and approved before Tier 2 development begins.** — approved by Patrick
  on 2026-10-10 CT, together with the iOS EQ-only write tier
  ([ADR-0161](../adr/0161-ios-may-write-console-eq-only-through-a-separate-armed-writer-with-delta-limits-auto-relock-and-pre-session-undo-the-read-only-path-stays-unable-to-write.md),
  [#1660](https://github.com/on-par/sound-buddy/issues/1660)).
- [ ] **Virtual Soundcheck write tier
  ([ADR-0176](../adr/0176-virtual-soundcheck-may-write-allowlisted-channel-settings-through-a-separate-armed-writer-with-a-pre-session-snapshot-step-clamps-read-back-and-revert-the-read-only-path-stays-unable-to-write.md))
  reviewed and approved.** — awaiting Patrick.
