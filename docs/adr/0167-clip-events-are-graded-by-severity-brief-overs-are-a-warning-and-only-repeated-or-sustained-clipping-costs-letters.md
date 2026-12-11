# Clip events are graded by severity: brief overs are a warning, and only repeated or sustained clipping costs letters

- Status: Accepted
- Date: 2026-12-04

## Context

Before this change one sample at or above full scale set `clipping: true` from `sox stat`, and `grading.js` turned that
into an automatic F. `analyzeRecordingType` also labeled any file with a sample peak at or above -0.5 dBFS as clipping.
A service with two isolated overs of a few samples each, which nobody can hear, failed the same way as a service that
was hard clipped for minutes. Issue #1868 asks for brief overs to be a warning and for only real clipping to fail.

## Decision

### 1. The engine counts clip events on the decoded active channels

`packages/audio-engine/scripts/levels.py` reads the scratch WAV from ADR 0166 in blocks with numpy and soundfile. A
frame is clipped when any channel has an absolute sample value at or above 0.999. Detection runs on each channel's own
samples, never on a channel mean, so overs on one channel are not hidden by the others. An event is a run of
consecutive clipped frames, and a run that crosses a block boundary counts once.

The output is `analysis.clip`: the threshold, the event count, the longest run in samples and ms, the total clipped
samples and ms, the 20 longest events in time order (`t` in seconds and `samples`), the sample rate, the frame count and
the duration. `runLevels` in `run-levels.ts` runs the script. It sits in its own module because `levels.ts` must stay
free of Node built ins for the renderer. The field is optional, so older payloads and live captures still load.
`analysis.sox` and its `clipping` flag are unchanged.

### 2. Grading reads a severity from the clip summary

`clipSeverity(src)` in `app/renderer/grading.js` returns one of four values. Every threshold is in
`CONFIG.clipping`:

| Severity | Rule | Default |
| --- | --- | --- |
| `none` | no events | |
| `sustained` | longest run at least `sustainedRunMs`, or total clipped at least `sustainedTotalMs` | 1 ms, 50 ms |
| `brief` | longest run at most `briefMaxRunMs` and at most `briefMaxPer10Min` events per 10 minutes | 0.1 ms, 5 |
| `repeated` | any other set of events | |

A source without a clip summary (live capture, history entries, older payloads) keeps the old rule: `clipping: true`
is `sustained`.

- `sustained` is an automatic F, as before. The score loses 45.
- `repeated` drops two letters first, and then every other rule runs. The score loses 22.
- `brief` costs no letter. The product decision is that brief overs are a warning only, so the true peak rule does not
  fire for a brief source either. `CONFIG.clipping.briefTruePeakLetters` holds that decision (0). Set to 1, the true
  peak rule applies to brief overs again and can drop one letter.

`analyzeRecordingType` labels a file clipping only for `repeated` or `sustained`. The sample peak trigger is removed.
`computeGrade`, `explainGrade` and `computeScore` use the same severity, so they stay in lockstep.

`explainGrade` also returns `ruleIds` and `notMeasuredIds`, parallel to `deductions` and `notMeasured`, so tests and the
report can key on stable ids instead of display strings. `computeRecommendationItems` returns `{ id, text }` items, and
`computeRecommendations` is its text projection with the existing strings unchanged. The new item `brief_overs` carries
the event times.

`CONFIG.clipping` is not shifted by the broadcast profile. A user override that puts `briefMaxRunMs` above
`sustainedRunMs` is repaired by swapping the pair.

### 3. The report shows brief overs as a warning

The Clipping row shows brief overs as a warning tone with the count and the event times. Repeated clipping shows the
count and the longest run as an issue, with the deduction detail.

## Consequences

- One stray transient no longer fails a service. Real clipping still fails or costs two letters.
- The default thresholds are reasonable starting values. Issue #1865 tunes them against reference mixes by changing
  `CONFIG.clipping` only.
- `sox stat` still runs for the other level fields until it is removed from the bundle.

## Amendment, 2026-12-04: rate floor and brief run limit (#1865)

Two cases broke the rule that brief overs cost no letter.

- **Short files.** The event rate divided by the file length, so on a file under 2 minutes one over came out above
  `briefMaxPer10Min` and graded `repeated`. The rate now divides by `max(durationSeconds, rateFloorSeconds)`, with
  `CONFIG.clipping.rateFloorSeconds` at 600. Every file gets at least the brief over budget of a 10 minute file. Longer
  files are unchanged. A file with no measured duration still grades `repeated`.
- **Run length.** `briefMaxRunMs` was 0.1 ms, so two overs of 5 samples (0.104 ms at 48 kHz, 0.113 ms at 44.1 kHz)
  graded `repeated`. It is now 0.25 ms: the smallest quarter millisecond value that covers 5 samples at every common rate
  down to 22.05 kHz (0.227 ms). It stays well below `sustainedRunMs` (1 ms).

`sustained` and the many events case of `repeated` are unchanged. The values were chosen from sample arithmetic, not
from recordings. Issue #1865 still tunes `CONFIG.clipping` against the reference set.
