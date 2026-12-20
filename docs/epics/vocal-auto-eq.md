# Epic: Vocal auto-EQ (deterministic, no AI)

Status: Draft plan. Not filed as GitHub issues yet.

## Goal

Listen to a vocalist's channel and read that channel's current EQ from the console.
Then recommend an EQ, and eventually apply one, that moves the vocal toward a target
profile. All of it is DSP and statistics (numpy only, ADR 0015). No AI model runs on
the machine.

## Shared core: `packages/audio-engine` vocal-eq solver (pure, TDD)

1. **Voiced-frame gate.** Keep frames that are above a level gate and have low
   spectral flatness, so only singing counts. Silence and bleed are dropped.
2. **LTAS.** Build a long-term average spectrum at 1/6 octave, using the mean-power
   convention (docs/rta-target-convention.md).
3. **Pitch range.** Estimate F0 by autocorrelation and keep the 5th and 95th
   percentiles. They set the HPF and protect the fundamentals.
4. **Back out the current EQ.** Compute the response of the console's 4-band PEQ and
   HPF from the parameters read over OSC, then subtract it. This matters only when
   the capture tap is post-EQ.
5. **Persistent resonances.** A peak counts only if it appears in at least N% of
   phrases. A single held note is not a resonance.
6. **Fit.** Compare the error to the target curve, then greedily pick up to 4 PEQ
   bands. Limits: cuts down to −6 dB, boosts up to +3 dB, Q from 0.7 to 4. Each band
   must reduce the weighted error by at least X dB, or it is dropped.
7. **Output.** `{ hpfHz, bands: [{ fHz, gainDb, q }], errorBeforeDb, errorAfterDb }`.

## Stages (one PR each)

### Stage 1: Coach (suggest only)
- The solver and its tests, on synthetic fixtures (pink noise plus known resonances).
- A "Suggest vocal EQ" action on a live channel: an overlay on the RTA and a list of
  the moves in M32 units (`packages/console/src/scaling.ts`).
- Nothing is written to the console. The read-only guard stays as it is.

### Stage 2: Vocalist fingerprint
- A soundcheck capture of 30–60 s per singer, saved as a profile of person and mic:
  the LTAS, the pitch range, and the persistent resonances.
- Profiles are stored locally (pattern in `app/electron/storage.ts`).
- On recall, the solver targets the saved baseline and suggests only the difference
  from it. A flag appears for a large drift, such as a mic change.

### Stage 3: Autopilot (writes to the M32)
- Prerequisites: an ADR, an update to the threat model (docs/security), and a new
  write-consent tier on top of ADR 0006.
- The guard allows writes only to `/ch/NN/eq/*`.
- Safeguards:
  - Snapshot before every apply, with one-click undo.
  - A cap on dB per second and on the total change.
  - Freeze when feedback is detected or the channel is muted.
  - Default mode is an "Apply" button. A slow continuous mode is opt-in.

## Open questions
- Capture tap: is the M32 card output pre-EQ or post-EQ in the user's rig? The answer
  decides whether step 4 runs.
- Default vocal target curve: reuse the existing profile in
  `packages/audio-engine/src/profiles`, or add voice-type variants (low, mid, high)?
