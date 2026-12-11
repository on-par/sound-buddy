# Speech and balanced music targets are built on published program spectra as per Hz density offsets, not around flat

- Status: Accepted
- Date: 2026-12-04

## Context

The built in `speech-podcast` ("Speech – Clear Voice"), `broadcast` ("Speech – Broadcast") and `music-fullrange`
("Music – Balanced") targets were small shelf and bell offsets around a flat spectrum. Real program material is not flat.
Average speech has most of its energy between about 100 and 800 Hz and falls steeply above that, and a balanced music
mix falls roughly like pink noise. Measured against the flat based speech target, textbook average speech read about
+19.9 dB of bass band imbalance and a Muddy symptom at about +11.1 dB. It lost two letters and was told to cut bass and
low mids by 10 dB. Issue #1869 asks for the speech targets to follow a published long term average speech spectrum and
for the balanced music target to follow a real long term music slope.

The worship targets (`worship-service`, `worship-room`) were measured from real mixes and did not have this problem.

## Decision

### 1. Convention: `dbOffsets` are relative power per Hz on the 48 point grid

`dbOffsets` in `packages/audio-engine/src/profiles/index.ts` are the same quantity `spectrum.py`'s `curve_from_power`
measures: relative power spectral density (power per Hz) at each of the 48 log spaced grid points from 20 Hz to 20 kHz.
Only the shape matters. Comparison level matches by removing the mean.

Published spectra are usually third octave band levels. A third octave band is wider at higher frequencies (its width
is proportional to its center frequency), so a band level L(f) holds more Hz at high f. The per Hz density is

    density(f) = L(f) - 10 * log10(f)

up to a constant that the mean removal discards. Without this conversion a target built from third octave levels would
be wrong by 3 dB per octave.

`densityOffsetsFromThirdOctave(table)` applies the convention:

1. Convert each published band level to density with the formula above.
2. Interpolate linearly in log frequency onto `GRID_FREQS`.
3. Hold the end values outside the published range (63 Hz to 16 kHz for the LTASS table below). There is no published
   data below 63 Hz or above 16 kHz, so the target there does not invent a slope.
4. Subtract the grid mean and round to 0.01 dB.

### 2. Speech base: Byrne et al. 1994 international LTASS

Source: D. Byrne et al., "An international comparison of long-term average speech spectra", Journal of the Acoustical
Society of America 96(4), 2108 to 2120 (1994). The values are the combined (male and female) universal spectrum,
third octave band levels in dB SPL for an overall level of 70 dB SPL. They are held in
`BYRNE_1994_LTASS_THIRD_OCTAVE_DB`:

| Hz | dB | Hz | dB | Hz | dB | Hz | dB | Hz | dB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 63 | 38.6 | 80 | 43.5 | 100 | 54.4 | 125 | 57.7 | 160 | 56.8 |
| 200 | 60.2 | 250 | 60.3 | 315 | 59.0 | 400 | 62.1 | 500 | 62.1 |
| 630 | 60.5 | 800 | 56.8 | 1000 | 53.7 | 1250 | 53.0 | 1600 | 52.0 |
| 2000 | 48.7 | 2500 | 48.1 | 3150 | 46.8 | 4000 | 45.6 | 5000 | 44.5 |
| 6300 | 44.3 | 8000 | 43.7 | 10000 | 43.4 | 12500 | 41.3 | 16000 | 40.7 |

Verification status: verified. All 25 values were checked against Byrne et al. 1994, Table II, "Combined" column
(normalized to 70 dB SPL overall), and they match exactly. The paper notes that the 63, 80, 12500 and 16000 Hz values
were extrapolated, and that the 63 Hz value may be influenced by noise. Two further checks hold:

- The 25 band levels sum in power to 70.03 dB, which matches the 70 dB SPL overall level the table is published at.
- Converted to density, the table reproduces the independently measured +19.9 dB bass imbalance of textbook LTASS noise
  against the old flat based target: +19.8 dB from the grid reduction, and +19.9 dB for LTASS shaped noise run through
  the analyzer in the end to end test.

The source and the numbers live in this ADR, not in a code comment on the profile. A future correction is a data change
in one constant. The iOS fixture and bundled curves must be regenerated with it (section 5).

`LTASS_DENSITY_OFFSETS` is `densityOffsetsFromThirdOctave(BYRNE_1994_LTASS_THIRD_OCTAVE_DB)`.

### 3. The speech clarity shaping sits on top of the real shape

The shape helpers (`lowShelf`, `bell`, `highShelf`) are unchanged and are added to the base by `shapeOn(base, ...terms)`,
which rounds the sum to 0.01 dB.

- `speech-podcast`: LTASS base + `lowShelf(100, -3, 1.0)` + `bell(3000, 2, 1.0)`. This is a gentle low cut below about
  100 Hz and a modest 2 to 5 kHz presence lift.
- `broadcast`: the plain LTASS, `LTASS_DENSITY_OFFSETS` with no shaping terms. No published source gives a broadcast
  shaping on top of the LTASS, so none is invented here.

The old shaping terms were sized for a flat base, so they are not carried over. For example, the old speech target cut
6 dB below 110 Hz relative to flat. On the real speech shape the shelves only shape the clarity on top.

### 4. Balanced music base: a pink slope

`PINK_DENSITY_OFFSETS` is `-10 * log10(f)` on the grid, mean removed, rounded to 0.01 dB. `music-fullrange` is that base
plus its existing three terms, unchanged: `lowShelf(120, 3, 1.5)`, `bell(4500, 2.5, 1.1)`, `highShelf(12000, -1.5, 1.2)`.
Fine tuning against real mixes is left to #1865.

### 5. What stays the same, and parity

- Profile ids, labels and descriptions are unchanged, so saved choices and iOS keep working (#1742).
- `flat`, `worship-service` and `worship-room` are byte identical. Tests pin their full offsets.
- `app/renderer/ideal-curves.js` does not mirror the built in offsets (the renderer imports `PROFILES` from the engine;
  `profile-drift.test.ts` guards that), so it does not change.
- iOS bundles `speech-podcast` (its live speech target, #1690) and `music-fullrange`. Their
  `ideal-curve.v1.*.json` resources, the `Contracts/examples` copy of `music-fullrange`, and the band target fixture
  (`npx tsx apps/ios/scripts/make_band_targets_fixture.mjs`) are regenerated from `PROFILES`, never edited by hand. Only
  `dbOffsets` change in the curve files. Two Swift tests that re evaluated the old flat based shapes now check the new
  shapes.

New 7 band targets (from `bandTargetsFromProfile`):

| Profile | subBass | bass | lowMid | mid | highMid | presence | brilliance |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `speech-podcast` before | -5.90 | -1.68 | 0.05 | 1.89 | 3.83 | 2.93 | -0.62 |
| `speech-podcast` after | -2.79 | 14.51 | 14.89 | 6.50 | -5.67 | -10.99 | -17.84 |
| `music-fullrange` before | 2.96 | 1.21 | 0.04 | 0.67 | 2.10 | 2.44 | 0.42 |
| `music-fullrange` after | 15.37 | 8.31 | 2.48 | -1.82 | -4.55 | -6.48 | -11.88 |

### 6. Band balance rules are unchanged; deficits become advice only

No band balance threshold, no band balance formula and no `rules.ts` row changes. With correct targets, LTASS shaped
speech graded against `speech-podcast` has a worst band of about +3.6 dB in the end to end test, against the 12 dB
`hotDiff`. The same test holds `broadcast`, now the plain LTASS, under that limit. Neither target fires a tonal symptom.

The addendum to #1869 says taste differences must not cost letters. That is held by tests, not by new rules: a tilt of
1.5 dB per octave around any built in target, or a +4 dB bump in the mids, grades A with no cut advice.

A missing band is now reported as advice. The grading baseline on the source (`gradeBaselineFor` in
`app/renderer/src/report-card.ts`) also carries the profile's `dbOffsets`. `computeRecommendationItems` in
`app/renderer/grading.js` adds a `band_deficit` item when:

1. The level matched deviation of `src.curve` from the baseline shape is taken over the whole 20 Hz to 20 kHz grid.
   The deepest point is searched only on the low end, the grid points from 100 Hz up to but not including 500 Hz (the
   bass and low mid bands), because #1869 asks for a low end deficit on thin speech. The window starts at 100 Hz so a
   normal vocal high pass (24 dB per octave at 120 Hz, or 12 dB per octave at 150 Hz) is not read as missing body.
2. It is smoothed over up to 3 adjacent grid points, using only points inside the window. On a tie, the point with the
   fuller neighborhood wins.
3. The deepest smoothed point is at or below `CONFIG.bandBalance.bodyDeficitDb` (new, -4 dB).

The item carries a friendly frequency, the nearest (in log frequency) of 100, 120, 150, 200, 250, 300 and 400 Hz, and
the band key (`bass` below 250 Hz, `lowMid` from 250 Hz) of that friendly frequency, so the frequency shown and the band
agree at band edges (250 Hz is the low mids). The item comes after `lacks_air` and the tonal symptom, so it can never
push a symptom's fix off the 5 item list. Missing mids and highs are not reported as a deficit; missing highs stay with
`lacks_air`. A tilt within 1.5 dB per octave of the target gets no `band_deficit` item. It is advice only.
`computeGrade`, `explainGrade` and `computeScore` never read it. `bodyDeficitDb` is not shifted by the broadcast
strictness profile, and a rubric override set through `setRubricOverrides` applies to it like any other `CONFIG` leaf. It is not in
`GRADING_RUBRIC_KEYS`, so the rubric editor does not show it and saved settings do not carry it. Sources without baseline
offsets, such as history entries and the committed golden cases, get no `band_deficit` item, so none of the 13
committed golden cases moves.

## Consequences

- A clean voice graded against the speech targets no longer reads bass heavy or muddy, and no longer gets cut bass
  advice. Genuinely muddy speech still shows a low mid excess of more than 6 dB in the band comparison. Thin speech gets
  advice to add body.
- The Muddy rule (60 to 250 Hz against 500 Hz to 2 kHz) now measures excess over the real speech shape. Mud centered at
  250 to 400 Hz may not cost a letter until #1865 or a `rules.ts` change. Chesty voices may still trip the rule near its
  threshold until #1865 calibrates it.
- The iOS live speech target and the iOS Music Balanced curve change with the regenerated data. This must not ship in a
  TestFlight build that is already in flight.
- If the LTASS table is ever corrected, the change is one constant plus regenerating the iOS data, and the tests here
  show the effect.
