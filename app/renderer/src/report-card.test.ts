// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import {
  iconSvg,
  fmt,
  pillLabel,
  pillIcon,
  statusPillHTML,
  gradeRingHTML,
  GRADE_RING_PX,
  GRADE_RING_STROKE,
  fmtDev,
  deviationMiniCurve,
  profileMatchHTML,
  buildMetricRows,
  metricRowsHTML,
  whyGradeHTML,
  buildScoreRows,
  scoreRowsHTML,
  recListHTML,
  levelColor,
  bandMeterHTML,
  reportCardSourceFromAnalysis,
  clipNote,
  contentTypeView,
  fmtClock,
  bandBreakdownHTML,
  reportCardFramesView,
  reportDeltaView,
  noteSubmitPayload,
  commitReportCardNote,
  buildAnalysisSummaryInput,
  MAX_TOP_FIXES,
  isStrongGrade,
  strongMixTargetMeta,
  type PillTone,
  type ProfileComparison,
  type BandDiffApi,
  type SummaryGradingApi,
  type ReportCardSource,
} from './report-card';
import type { AnalysisPayload } from '@sound-buddy/shared';

const require = createRequire(import.meta.url);
const grading = require('../grading.js');
const { makeSrc, flatBands } = require('../grading/fixtures.js');

describe('iconSvg', () => {
  it('renders an svg with the requested size and stroke width for a known name', () => {
    const svg = iconSvg('check', 24, { strokeWidth: 3 });
    expect(svg).toContain('width="24"');
    expect(svg).toContain('height="24"');
    expect(svg).toContain('stroke-width="3"');
  });

  it('returns an empty string for an unknown icon name', () => {
    expect(iconSvg('not-a-real-icon')).toBe('');
  });

  it('splits multi-M paths into multiple <path> elements', () => {
    const svg = iconSvg('info'); // 'M12 22a...zM12 16v-4M12 8h.01' has 3 M segments
    expect(svg.match(/<path /g)?.length).toBe(3);
  });
});

describe('fmt', () => {
  it('formats a finite number to the given decimal places', () => {
    expect(fmt(-17.25)).toBe('-17.3');
    expect(fmt(3, 0)).toBe('3');
  });
  it('falls back to -∞ for non-finite values', () => {
    expect(fmt(-Infinity)).toBe('-∞');
  });
});

describe('pillLabel / pillIcon', () => {
  it('maps every known tone to its label', () => {
    expect(pillLabel('good')).toBe('Good');
    expect(pillLabel('check')).toBe('Check');
    expect(pillLabel('issue')).toBe('Issue');
    expect(pillLabel('info')).toBe('Info');
  });
  it('falls through to Info for an unknown tone', () => {
    expect(pillLabel('bogus' as PillTone)).toBe('Info');
  });
  it('maps every known tone to its icon, including the check→alert-triangle fall-through', () => {
    expect(pillIcon('good')).toBe('check');
    expect(pillIcon('issue')).toBe('x');
    expect(pillIcon('info')).toBe('info');
    expect(pillIcon('check')).toBe('alert-triangle');
  });
});

describe('statusPillHTML', () => {
  it('contains the pill class, default label, and tone icon', () => {
    const html = statusPillHTML('good');
    expect(html).toContain('pill sm good');
    expect(html).toContain('Good');
  });
  it('accepts a custom label override', () => {
    const html = statusPillHTML('issue', 'Custom Label');
    expect(html).toContain('Custom Label');
    expect(html).not.toContain('>Issue<');
  });
});

describe('gradeRingHTML', () => {
  function expectedDash(score: number): number {
    const r = (GRADE_RING_PX - GRADE_RING_STROKE) / 2;
    const c = 2 * Math.PI * r;
    return Math.max(0, Math.min(100, score)) / 100 * c;
  }

  it('sets the dash length to the score percentage of the ring circumference', () => {
    const html = gradeRingHTML('B', 87);
    expect(html).toContain(`stroke-dasharray="${expectedDash(87)}`);
  });
  it('clamps scores above 100 and below 0', () => {
    expect(gradeRingHTML('A', 140)).toContain(`stroke-dasharray="${expectedDash(100)}`);
    expect(gradeRingHTML('F', -20)).toContain(`stroke-dasharray="${expectedDash(0)}`);
  });
  it('colors the letter via the grade CSS variable', () => {
    expect(gradeRingHTML('A', 95)).toContain('color:var(--grade-a)');
  });
  it('sanitizes a crafted grade string for the colorKey and escapes it for display', () => {
    const html = gradeRingHTML('<img>', 50);
    expect(html).not.toContain('<img');
    expect(html).toContain('var(--grade-img)');
  });
  it('shows the score over 100', () => {
    expect(gradeRingHTML('A', 87)).toContain('87<span class="slash">/100</span>');
  });
  it('degrades a falsy grade (e.g. a malformed disk record) to the base ring color, not a crash', () => {
    expect(gradeRingHTML('', 50)).toContain('var(--grade-)');
  });
});

describe('fmtDev', () => {
  it('formats positive and negative deviations with a sign and unit', () => {
    expect(fmtDev(2.1)).toBe('+2.1 dB');
    expect(fmtDev(-0.5)).toBe('-0.5 dB');
  });
});

describe('deviationMiniCurve', () => {
  it('renders the shared analyzer style with measured and target curves', () => {
    const svg = deviationMiniCurve([2, -3, 0]);
    expect(svg).toContain('data-eq-style="live-analyzer"');
    expect(svg).toContain('sb-analyzer-profile-match');
    expect(svg).toContain('sb-curve-line');
    expect(svg).toContain('sb-target-line');
  });
  it('always renders exactly one target line', () => {
    const svg = deviationMiniCurve([1, -1, 4, -4]);
    expect(svg.match(/class="sb-target-line"/g)?.length).toBe(1);
  });
});

describe('profileMatchHTML', () => {
  const baseCmp: ProfileComparison = { matchScore: 92, deviation: [1, -1], topOver: null, topUnder: null };

  it('escapes the profile label', () => {
    const html = profileMatchHTML({ label: '<b>Flat</b>' }, baseCmp, false);
    expect(html).not.toContain('<b>Flat</b>');
    expect(html).toContain('&lt;b&gt;Flat&lt;/b&gt;');
  });
  it('shows the (auto) suffix only when isAuto is true', () => {
    expect(profileMatchHTML({ label: 'Flat' }, baseCmp, true)).toContain('(auto)');
    expect(profileMatchHTML({ label: 'Flat' }, baseCmp, false)).not.toContain('(auto)');
  });
  it('renders the Over region only when topOver.deviation >= 1', () => {
    const shown = profileMatchHTML({ label: 'Flat' }, { ...baseCmp, topOver: { label: 'Presence', deviation: 1 } }, false);
    expect(shown).toContain('rcp-region over');
    const hidden = profileMatchHTML({ label: 'Flat' }, { ...baseCmp, topOver: { label: 'Presence', deviation: 0.9 } }, false);
    expect(hidden).not.toContain('rcp-region over');
  });
  it('renders the Under region only when topUnder.deviation <= -1', () => {
    const shown = profileMatchHTML({ label: 'Flat' }, { ...baseCmp, topUnder: { label: 'Sub Bass', deviation: -1 } }, false);
    expect(shown).toContain('rcp-region under');
    const hidden = profileMatchHTML({ label: 'Flat' }, { ...baseCmp, topUnder: { label: 'Sub Bass', deviation: -0.9 } }, false);
    expect(hidden).not.toContain('rcp-region under');
  });
  it('falls back to "Well matched" when neither region qualifies', () => {
    const html = profileMatchHTML({ label: 'Flat' }, baseCmp, false);
    expect(html).toContain('Well matched across the spectrum.');
  });
  it('renders the match score with the /100 closeness caption', () => {
    const html = profileMatchHTML({ label: 'Flat' }, baseCmp, false);
    expect(html).toContain('<span class="num">92</span>');
    expect(html).toContain('/100 closeness');
  });
});

describe('buildMetricRows', () => {
  it('returns the 5 metrics in order, all "good" for a clean fixture', () => {
    const rows = buildMetricRows(makeSrc(), grading);
    expect(rows.map((r) => r.name)).toEqual(['Peak Level', 'RMS Level', 'Dynamic Range', 'Clipping', 'Spectral Centroid']);
    expect(rows.every((r) => r.tone === 'good')).toBe(true);
    expect(rows[1].target).toBe(grading.rcMetricTarget('rms'));
    expect(rows[3].target).toBeNull();
  });
  it('shows a "—" DR value with a live-capture note and null target when dynamicRange is null', () => {
    const rows = buildMetricRows(makeSrc({ dynamicRange: null }), grading);
    const dr = rows.find((r) => r.name === 'Dynamic Range')!;
    expect(dr.value).toBe('—');
    expect(dr.unit).toBe('');
    expect(dr.note).toBe('Not measured for live capture');
    expect(dr.target).toBeNull();
    expect(dr.tone).toBe('check');
  });
  it('flags clipping as an issue', () => {
    const rows = buildMetricRows(makeSrc({ clipping: true }), grading);
    const clip = rows.find((r) => r.name === 'Clipping')!;
    expect(clip.value).toBe('Yes');
    expect(clip.tone).toBe('issue');
  });
  it('shows a "—" centroid and null target when centroid is missing', () => {
    const rows = buildMetricRows(makeSrc({ centroid: undefined }), grading);
    const centroid = rows.find((r) => r.name === 'Spectral Centroid')!;
    expect(centroid.value).toBe('—');
    expect(centroid.target).toBeNull();
  });

  it('inserts True Peak / Integrated Loudness / Loudness Range rows in order when measured (#134)', () => {
    const rows = buildMetricRows(makeSrc({ lufsIntegrated: -14.2, loudnessRange: 6.3, truePeakDbtp: -1.05 }), grading);
    expect(rows.map((r) => r.name)).toEqual([
      'Peak Level', 'True Peak', 'RMS Level', 'Integrated Loudness', 'Loudness Range', 'Dynamic Range', 'Clipping', 'Spectral Centroid',
    ]);
    const truePeak = rows.find((r) => r.name === 'True Peak')!;
    const integrated = rows.find((r) => r.name === 'Integrated Loudness')!;
    const lra = rows.find((r) => r.name === 'Loudness Range')!;
    expect(truePeak.unit).toBe('dBTP');
    // fmt() is a straight toFixed(1); -1.05's nearest double is fractionally
    // below -1.05, so JS rounds it to -1.1, not -1.0 (Number.prototype.toFixed
    // is not IEEE-round-half-to-even).
    expect(truePeak.value).toBe('-1.1');
    // #135 — True Peak / Integrated Loudness now mirror the grade rules via
    // rcTruePeakStatus/rcLufsStatus instead of a fixed 'info' tone.
    expect(truePeak.tone).toBe('good'); // -1.05 ≤ -1 ceiling
    expect(truePeak.target).toBe('≤ -1 dBTP');
    expect(integrated.unit).toBe('LUFS');
    expect(integrated.value).toBe('-14.2');
    expect(integrated.tone).toBe('good'); // in the -20..-14 acceptable band
    expect(integrated.target).toBe('-20 to -14 LUFS');
    expect(lra.unit).toBe('LU');
    expect(lra.value).toBe('6.3');
    expect(lra.tone).toBe('info'); // no LRA grading rule — stays display-only
    expect(lra.target).toBeNull();
  });

  it('flags out-of-range True Peak / Integrated Loudness rows as "issue" (#135)', () => {
    const rows = buildMetricRows(makeSrc({ lufsIntegrated: -12, loudnessRange: 6.3, truePeakDbtp: -0.3 }), grading);
    const truePeak = rows.find((r) => r.name === 'True Peak')!;
    const integrated = rows.find((r) => r.name === 'Integrated Loudness')!;
    expect(truePeak.tone).toBe('issue');
    expect(integrated.tone).toBe('issue');
  });

  it('shows the RMS Level row as "info" (not graded) once LUFS supersedes it (#135 review fix)', () => {
    // computeGrade/explainGrade stop judging RMS the moment lufsIntegrated is
    // measured (#135) — the RMS row must follow, or a clean LUFS-driven A
    // grade could sit next to a red "issue" RMS pill, breaking #131's
    // invariant that the pill never contradicts the grade. Pick RMS values
    // that would read "good"/"issue" under the old unconditional rcRmsStatus
    // call to prove the row no longer asserts either.
    const rmsInBand = buildMetricRows(makeSrc({ rms: -17, lufsIntegrated: -16, truePeakDbtp: -5 }), grading);
    const rmsOutOfBand = buildMetricRows(makeSrc({ rms: -30, lufsIntegrated: -16, truePeakDbtp: -5 }), grading);
    for (const rows of [rmsInBand, rmsOutOfBand]) {
      const rmsRow = rows.find((r) => r.name === 'RMS Level')!;
      expect(rmsRow.tone).toBe('info');
      expect(rmsRow.target).toBeNull();
    }
  });

  it('keeps the RMS Level row graded via rcRmsStatus when LUFS is not measured (fallback, #135)', () => {
    const rows = buildMetricRows(makeSrc({ rms: -30 }), grading);
    const rmsRow = rows.find((r) => r.name === 'RMS Level')!;
    expect(rmsRow.tone).toBe('issue');
    expect(rmsRow.target).toBe('-20 to -14 dBFS');
  });

  it('omits the loudness rows individually when their field is null, undefined, or NaN (#134)', () => {
    const nullRows = buildMetricRows(makeSrc({ lufsIntegrated: null, loudnessRange: 6.3, truePeakDbtp: -1.05 }), grading);
    expect(nullRows.map((r) => r.name)).not.toContain('Integrated Loudness');
    expect(nullRows.map((r) => r.name)).toContain('Loudness Range');
    expect(nullRows.map((r) => r.name)).toContain('True Peak');

    const undefinedRows = buildMetricRows(makeSrc({ lufsIntegrated: -14.2, loudnessRange: undefined, truePeakDbtp: -1.05 }), grading);
    expect(undefinedRows.map((r) => r.name)).not.toContain('Loudness Range');
    expect(undefinedRows.map((r) => r.name)).toContain('Integrated Loudness');
    expect(undefinedRows.map((r) => r.name)).toContain('True Peak');

    const nanRows = buildMetricRows(makeSrc({ lufsIntegrated: -14.2, loudnessRange: 6.3, truePeakDbtp: NaN }), grading);
    expect(nanRows.map((r) => r.name)).not.toContain('True Peak');
    expect(nanRows.map((r) => r.name)).toContain('Integrated Loudness');
    expect(nanRows.map((r) => r.name)).toContain('Loudness Range');
  });

  it('still shows the True Peak row as "-∞" for fully-silent audio, where ffmpeg genuinely reports -Infinity (#134)', () => {
    // parseEbur128Summary parses ffmpeg's "-inf dBFS" into -Infinity rather than
    // throwing (a muted channel or pre-service silence is a real, common case) —
    // buildMetricRows must not then treat that legitimate -Infinity measurement
    // as "not measured" and hide the row, which would defeat the point of that fix.
    const rows = buildMetricRows(makeSrc({ lufsIntegrated: -70, loudnessRange: 0, truePeakDbtp: -Infinity }), grading);
    const truePeak = rows.find((r) => r.name === 'True Peak')!;
    expect(truePeak).toBeDefined();
    expect(truePeak.value).toBe('-∞');
    expect(truePeak.tone).toBe('good'); // -Infinity ≤ ceiling
  });
});

describe('metricRowsHTML', () => {
  it('renders 5 rows', () => {
    const rows = buildMetricRows(makeSrc(), grading);
    const html = metricRowsHTML(rows);
    expect(html.match(/<tr>/g)?.length).toBe(5);
  });
  it('renders "—" for a null target', () => {
    const rows = buildMetricRows(makeSrc(), grading);
    rows[0].target = null;
    expect(metricRowsHTML([rows[0]])).toContain('<span class="mt-target">—</span>');
  });
  it('renders a note span only when a note is present', () => {
    const withNote = metricRowsHTML([{ name: 'X', note: 'a note', value: '1', unit: '', tone: 'good', target: null }]);
    expect(withNote).toContain('mt-note');
    const withoutNote = metricRowsHTML([{ name: 'X', note: null, value: '1', unit: '', tone: 'good', target: null }]);
    expect(withoutNote).not.toContain('mt-note');
  });
  it('renders a unit span only when the unit is non-empty', () => {
    const withUnit = metricRowsHTML([{ name: 'X', value: '1', unit: 'dB', tone: 'good', target: null }]);
    expect(withUnit).toContain('class="unit"');
    const withoutUnit = metricRowsHTML([{ name: 'X', value: '1', unit: '', tone: 'good', target: null }]);
    expect(withoutUnit).not.toContain('class="unit"');
  });
});

const RATE = 48000;
const briefClip = {
  threshold: 0.999, events: 2, longestRunSamples: 3, longestRunMs: (3 / RATE) * 1000,
  totalClippedSamples: 6, totalClippedMs: (6 / RATE) * 1000,
  worst: [{ t: 90, samples: 3 }, { t: 465, samples: 3 }], sampleRate: RATE, frames: 600 * RATE, durationSeconds: 600,
};
const repeatedClip = {
  ...briefClip, events: 200, totalClippedSamples: 600, totalClippedMs: (600 / RATE) * 1000,
  worst: [{ t: 3, samples: 3 }],
};
const withClip = (clip: typeof briefClip) => makeSrc({ peak: 0, truePeakDbtp: 0.1, clipping: true, clip });

describe('clipNote (#1868)', () => {
  it('reports brief overs with their count and times', () => {
    expect(clipNote(withClip(briefClip), grading)).toEqual({ kind: 'brief', events: 2, longestRunMs: briefClip.longestRunMs, times: [90, 465] });
  });

  it('reports repeated clipping with its count and longest run', () => {
    expect(clipNote(withClip(repeatedClip), grading)).toEqual({ kind: 'repeated', events: 200, longestRunMs: repeatedClip.longestRunMs, times: [3] });
  });

  it('has no note for a clean source, a legacy clipping flag, or sustained clipping', () => {
    expect(clipNote(makeSrc(), grading)).toBeNull();
    expect(clipNote(makeSrc({ clipping: true }), grading)).toBeNull();
    expect(clipNote(withClip({ ...briefClip, longestRunSamples: 20 * RATE, longestRunMs: 20000 }), grading)).toBeNull();
  });
});

describe('Clipping rows for clip events (#1868)', () => {
  it('shows brief overs as a warning that costs nothing', () => {
    const src = withClip(briefClip);
    const explain = grading.explainGrade(src);
    const row = buildScoreRows(src, grading, explain).find((r) => r.name === 'Clipping')!;
    expect(row.tone).toBe('check');
    expect(row.hardFail).toBe(false);
    expect(row.detail.impact).toBe('No impact');
    expect(row.extra).not.toBeNull();
    expect(row.value).not.toBe(buildScoreRows(makeSrc(), grading, grading.explainGrade(makeSrc())).find((r) => r.name === 'Clipping')!.value);
    expect(buildScoreRows(src, grading, explain).find((r) => r.name === 'True Peak')!.tone).toBe('good');
    expect(buildMetricRows(src, grading).find((r) => r.name === 'Clipping')!.tone).toBe('check');
  });

  it('shows a single brief over as a warning too', () => {
    const one = { ...briefClip, events: 1, totalClippedSamples: 3, worst: [{ t: 90, samples: 3 }] };
    const src = withClip(one);
    const row = buildScoreRows(src, grading, grading.explainGrade(src)).find((r) => r.name === 'Clipping')!;
    expect(clipNote(src, grading)?.events).toBe(1);
    expect(row.tone).toBe('check');
    expect(row.extra).not.toBeNull();
    expect(buildMetricRows(src, grading).find((r) => r.name === 'Clipping')!.tone).toBe('check');
  });

  it('shows a brief over count beyond ten as a warning', () => {
    const many = { ...briefClip, events: 12, durationSeconds: 3600, frames: 3600 * RATE };
    const src = withClip(many);
    expect(grading.clipSeverity(src)).toBe('brief');
    expect(buildScoreRows(src, grading, grading.explainGrade(src)).find((r) => r.name === 'Clipping')!.extra).not.toBeNull();
  });

  it('shows repeated clipping as an issue carrying the deduction', () => {
    const src = withClip(repeatedClip);
    const explain = grading.explainGrade(src);
    const row = buildScoreRows(src, grading, explain).find((r) => r.name === 'Clipping')!;
    const ded = explain.deductions[explain.ruleIds.indexOf('clipping_repeated')];
    expect(row.tone).toBe('issue');
    expect(row.hardFail).toBe(false);
    expect(row.detail).toEqual({ measured: ded.measured, target: ded.target, impact: ded.letterImpact });
    expect(row.value).toBe(ded.measured);
    expect(buildMetricRows(src, grading).find((r) => r.name === 'Clipping')!.tone).toBe('issue');
  });
});

describe('buildScoreRows', () => {
  it('returns 6 rows in order, every graded row "good"/"No impact" and Peak/Centroid "Not graded" for a clean fixture', () => {
    const src = makeSrc();
    const rows = buildScoreRows(src, grading, grading.explainGrade(src));
    expect(rows.map((r) => r.name)).toEqual([
      'RMS Level', 'Peak Level', 'Dynamic Range', 'Band Balance', 'Clipping', 'Spectral Centroid',
    ]);
    const gradedNames = ['RMS Level', 'Dynamic Range', 'Band Balance', 'Clipping'];
    expect(rows.filter((r) => gradedNames.includes(r.name)).every((r) => r.tone === 'good')).toBe(true);
    expect(rows.filter((r) => gradedNames.includes(r.name)).every((r) => r.detail.impact === 'No impact')).toBe(true);
    expect(rows.find((r) => r.name === 'Peak Level')!.detail.impact).toBe('Not graded');
    expect(rows.find((r) => r.name === 'Spectral Centroid')!.detail.impact).toBe('Not graded');
  });

  it('marks the Loudness row "issue" with the deduction\'s exact strings for an out-of-band RMS (golden case)', () => {
    const src = makeSrc({ rms: -22 });
    const explain = grading.explainGrade(src);
    const rows = buildScoreRows(src, grading, explain);
    const row = rows.find((r) => r.name === 'RMS Level')!;
    const ded = explain.deductions.find((d: { rule: string }) => d.rule === 'RMS out of band');
    expect(row.tone).toBe('issue');
    expect(row.detail).toEqual({ measured: ded.measured, target: ded.target, impact: ded.letterImpact });
  });

  it('shows the LUFS variant of the Loudness row with the LRA extra line when loudness is measured', () => {
    const src = makeSrc({ lufsIntegrated: -25, loudnessRange: 6 });
    const rows = buildScoreRows(src, grading, grading.explainGrade(src));
    const row = rows.find((r) => r.name === 'Integrated Loudness')!;
    expect(row).toBeDefined();
    expect(row.value).toBe('-25.0 LUFS');
    expect(row.tone).toBe('issue');
    expect(row.extra).toBe('Loudness range 6.0 LU');
  });

  it('carries the loudness guidance numbers and advice on a quiet Loudness row (#1870)', () => {
    const src = makeSrc({ contentType: 'speech', rms: -33, peak: -6.8, dynamicRange: 20, lufsIntegrated: -33.5, truePeakDbtp: -6.8 });
    const explain = grading.explainGrade(src);
    const row = buildScoreRows(src, grading, explain).find((r) => r.name === 'Integrated Loudness')!;
    const ded = explain.deductions[explain.ruleIds.indexOf('lufs')];
    expect(row.tone).toBe('issue');
    expect(row.detail).toEqual({ measured: ded.measured, target: ded.target, impact: ded.letterImpact });
    expect(row.guidance).toEqual(grading.loudnessGuidance(src));
    expect(row.guidance!.shortfallLu).toBeCloseTo(13.5, 6);
    expect(row.guidance!.suggestedGainDb).toBeCloseTo(5.8, 6);
    expect(row.guidance!.needsLimiter).toBe(true);
    const adviceTexts = grading.loudnessAdvice(grading.loudnessGuidance(src)).map((i: { text: string }) => i.text);
    expect(row.advice).toEqual(adviceTexts);
    const html = scoreRowsHTML([row]);
    for (const text of adviceTexts) expect(html).toContain(text);
  });

  it('carries no guidance on an in band or RMS Loudness row (#1870)', () => {
    const inBand = makeSrc({ lufsIntegrated: -16, truePeakDbtp: -5 });
    const inBandRow = buildScoreRows(inBand, grading, grading.explainGrade(inBand)).find((r) => r.name === 'Integrated Loudness')!;
    expect(inBandRow.guidance).toBeNull();
    expect(inBandRow.advice).toEqual([]);
    const rms = makeSrc({ rms: -22 });
    const rmsRow = buildScoreRows(rms, grading, grading.explainGrade(rms)).find((r) => r.name === 'RMS Level')!;
    expect(rmsRow.guidance).toBeNull();
    expect(rmsRow.advice).toEqual([]);
  });

  it.each([
    ['LUFS', { lufsIntegrated: -30, truePeakDbtp: -12 }, 'Integrated Loudness'],
    ['RMS', { rms: -24 }, 'RMS Level'],
  ])('shows a multichannel %s Loudness row as the skipped rule (#1870)', (_label, over, name) => {
    const src = makeSrc({ channelMode: 'multichannel', ...over });
    const explain = grading.explainGrade(src);
    const skip = explain.notMeasured[explain.notMeasuredIds.indexOf('loudness')];
    const row = buildScoreRows(src, grading, explain).find((r) => r.name === name)!;
    expect(row.tone).toBe('info');
    expect(row.detail.measured).toBe(skip.measured);
    expect(row.detail.impact).toBe(skip.letterImpact);
    expect(row.guidance).toBeNull();
    const metric = buildMetricRows(src, grading).find((r) => r.name === name)!;
    expect(metric.tone).toBe('info');
    expect(metric.target).toBeNull();
  });

  it('shows the True Peak variant of the Peak row when true peak is measured, good in-band and issue over ceiling', () => {
    const goodSrc = makeSrc({ truePeakDbtp: -1.05 });
    const goodRow = buildScoreRows(goodSrc, grading, grading.explainGrade(goodSrc)).find((r) => r.name === 'True Peak')!;
    expect(goodRow.tone).toBe('good');
    expect(goodRow.detail.impact).toBe('No impact');

    const issueSrc = makeSrc({ truePeakDbtp: -0.3 });
    const explain = grading.explainGrade(issueSrc);
    const issueRow = buildScoreRows(issueSrc, grading, explain).find((r) => r.name === 'True Peak')!;
    const ded = explain.deductions.find((d: { rule: string }) => d.rule === 'True peak over ceiling');
    expect(issueRow.tone).toBe('issue');
    expect(issueRow.detail).toEqual({ measured: ded.measured, target: ded.target, impact: ded.letterImpact });
  });

  it('marks Clipping hardFail with the forced-F sentence and "Automatic F" impact', () => {
    const src = makeSrc({ clipping: true });
    const rows = buildScoreRows(src, grading, grading.explainGrade(src));
    const row = rows.find((r) => r.name === 'Clipping')!;
    expect(row.hardFail).toBe(true);
    expect(row.detail.impact).toBe('Automatic F');
    expect(row.extra).toBe('Clipping forced an automatic F — the other grading rules were not evaluated.');

    const html = scoreRowsHTML(rows);
    expect(html).toContain('hard-fail');
    expect(html).toContain('Automatic F');
    expect(html).toContain('Clipping forced an automatic F');
  });

  it('marks Dynamic Range "info" with the skipped-rule detail for a live capture', () => {
    const src = makeSrc({ dynamicRange: null });
    const rows = buildScoreRows(src, grading, grading.explainGrade(src));
    const row = rows.find((r) => r.name === 'Dynamic Range')!;
    expect(row.tone).toBe('info');
    expect(row.value).toBe('—');
    expect(row.detail.impact).toBe('Rule skipped — graded on fewer metrics');
  });

  it('marks Band Balance "issue" over severeHotDiff and "check" between hotDiff and severeHotDiff', () => {
    const hotSrc = makeSrc({ bands: { ...flatBands(-30), mid: -8 } }); // diff +22, > severeHotDiff (15)
    const hotRow = buildScoreRows(hotSrc, grading, grading.explainGrade(hotSrc)).find((r) => r.name === 'Band Balance')!;
    expect(hotRow.tone).toBe('issue');
    expect(hotRow.detail.target).toBe('≤ +15 dB vs. other bands');

    const mildSrc = makeSrc({ bands: { ...flatBands(-30), mid: -17 } }); // diff +13, > hotDiff (12), <= severeHotDiff (15)
    const mildRow = buildScoreRows(mildSrc, grading, grading.explainGrade(mildSrc)).find((r) => r.name === 'Band Balance')!;
    expect(mildRow.tone).toBe('check');
  });
});

describe('scoreRowsHTML', () => {
  it('renders one collapsed <details> per row, reusing statusPillHTML for the pill', () => {
    const src = makeSrc();
    const rows = buildScoreRows(src, grading, grading.explainGrade(src));
    const html = scoreRowsHTML(rows);
    expect(html.match(/<details /g)?.length).toBe(6);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain('pill sm good');
    expect(html).toContain('status-dot good');
  });
});

describe('whyGradeHTML', () => {
  it('renders the clean "met every grading rule" state', () => {
    const explain = grading.explainGrade(makeSrc());
    expect(whyGradeHTML(explain)).toContain('No deductions — this recording met every grading rule.');
  });
  it('renders a single forced-f row for clipping', () => {
    const explain = grading.explainGrade(makeSrc({ clipping: true }));
    const html = whyGradeHTML(explain);
    expect(html).toContain('forced-f');
    expect(html).toContain(iconSvg('alert-triangle', 18));
    expect(html.match(/rc-why-row/g)?.length).toBe(1);
  });
  it('renders an RMS-out-of-band deduction row with escaped fields', () => {
    const explain = grading.explainGrade(makeSrc({ rms: -30 }));
    const html = whyGradeHTML(explain);
    expect(html).toContain('rc-why-rule');
    expect(html).toContain('measured');
  });
  it('renders the "measured but no deductions" lead plus a skip row when a rule is unmeasured', () => {
    const explain = grading.explainGrade(makeSrc({ dynamicRange: null }));
    const html = whyGradeHTML(explain);
    expect(html).toContain('No deductions among the metrics that were measured.');
    expect(html).toContain('rc-why-skip');
  });
});

describe('recListHTML', () => {
  it('strips the CRITICAL prefix into a badge with an alert-triangle icon', () => {
    const html = recListHTML(['CRITICAL: Clipping is destroying your mix'], false);
    expect(html).toContain('rc-rec critical');
    expect(html).toContain('rc-rec-badge');
    expect(html).not.toContain('CRITICAL:');
    expect(html).toContain(iconSvg('alert-triangle', 16));
  });
  it('renders a plain recommendation with a check icon and no badge', () => {
    const html = recListHTML(['Levels look great'], false);
    expect(html).not.toContain('rc-rec-badge');
    expect(html).toContain(iconSvg('check', 16));
  });
  it('escapes text when escapeText is true, passes it through when false', () => {
    const escaped = recListHTML(['<b>bold</b>'], true);
    expect(escaped).toContain('&lt;b&gt;bold&lt;/b&gt;');
    // Live recs come from grading.js output, not user input, so the runtime
    // passes escapeText=false for them (mirrors today's history/live split).
    const raw = recListHTML(['<b>bold</b>'], false);
    expect(raw).toContain('<b>bold</b>');
  });
});

describe('levelColor', () => {
  it('grades hot/good/idle bands by dB thresholds', () => {
    expect(levelColor(-10)).toBe('var(--meter-good)');
    expect(levelColor(-30)).toBe('var(--meter-hot)');
    expect(levelColor(-50)).toBe('var(--meter-idle)');
  });
});

describe('bandMeterHTML', () => {
  it('renders the label, range, and formatted dB value', () => {
    const html = bandMeterHTML('Bass', '60–250 Hz', -18.456);
    expect(html).toContain('Bass');
    expect(html).toContain('60–250 Hz');
    expect(html).toContain('-18.5');
  });

  it('colors by level when colorBy is "level", falls back to a fixed color otherwise', () => {
    const byLevel = bandMeterHTML('Bass', '', -10, { colorBy: 'level' });
    expect(byLevel).toContain('var(--meter-good)');
    const byBand = bandMeterHTML('Bass', '', -10, { color: 'var(--band-bass)' });
    expect(byBand).toContain('var(--band-bass)');
  });

  it('dims the fill at/below DIM_DB and marks the value hot above HOT_DB', () => {
    const dimmed = bandMeterHTML('Sub', '', -65);
    expect(dimmed).toContain('opacity:0.5');
    const hot = bandMeterHTML('Sub', '', -10);
    expect(hot).toContain('bm-val hot');
  });

  it('omits the grid/scale by default and includes them when requested', () => {
    const plain = bandMeterHTML('Bass', '', -18);
    expect(plain).not.toContain('bm-scale');
    expect(plain).not.toContain('bm-grid');
    const withScale = bandMeterHTML('Bass', '', -18, { showScale: true });
    expect(withScale).toContain('bm-scale');
    expect(withScale).toContain('bm-grid');
  });

  it('renders -∞ for a non-finite dB value', () => {
    expect(bandMeterHTML('Bass', '', -Infinity)).toContain('-∞');
  });

  it('marks the loudest band with the "loud" class', () => {
    const html = bandMeterHTML('Bass', '', -18, { loudest: true });
    expect(html).toContain('bm-name loud');
    expect(html).toContain('bm-fill loud');
  });
});

describe('reportCardSourceFromAnalysis', () => {
  const analysis = {
    filePath: '/fake/path/silence.wav',
    sox: {
      samplesRead: 441000,
      lengthSeconds: 10,
      scaledBy: 1,
      maximumAmplitude: 0.9,
      minimumAmplitude: -0.9,
      midlineAmplitude: 0,
      meanNorm: 0.2,
      meanAmplitude: 0.1,
      rmsAmplitude: 0.2,
      maximumDelta: 0.8,
      minimumDelta: 0,
      meanDelta: 0.1,
      rmsDelta: 0.15,
      roughFrequency: 440,
      volumeAdjustment: 0,
      rmsDbfs: -18,
      peakDbfs: -6,
      dynamicRangeDb: 12,
      clipping: false,
    },
    spectrum: {
      spectralCentroid: 1200,
      spectralRolloff85: 4800,
      dynamicRange: 12,
      bands: { subBass: -30, bass: -18, lowMid: -20, mid: -16, highMid: -19, presence: -21, brilliance: -23 },
      curve: { freqs: [100], db: [-10] },
      contentType: 'speech',
      segments: [{ start: 0, end: 1, class: 'speech' }],
      frames: [{ t: 0, db: [-10], rms: -18, class: 'speech' }],
    },
    ffprobe: {
      format: {
        filename: '/fake/path/silence.wav',
        formatName: 'wav',
        formatLongName: 'WAV / WAVE (Waveform Audio)',
        durationSeconds: 10,
        sizeBytes: 100,
        bitRate: 800,
        tags: {},
      },
      stream: {
        codecName: 'pcm_s16le',
        codecLongName: 'PCM signed 16-bit little-endian',
        channels: 1,
        channelLayout: 'mono',
        sampleRate: 44100,
        bitDepth: 16,
        bitRate: 705600,
        durationSeconds: 10,
      },
    },
    loudness: { integratedLufs: -20, loudnessRange: 5, truePeakDbtp: -1 },
  } satisfies AnalysisPayload;

  it('maps a well-formed analysis onto the report-card source shape', () => {
    const src = reportCardSourceFromAnalysis(analysis);
    expect(src).toEqual({
      filename: 'silence.wav',
      rms: -18,
      peak: -6,
      dynamicRange: 12,
      clipping: false,
      centroid: 1200,
      bands: { subBass: -30, bass: -18, lowMid: -20, mid: -16, highMid: -19, presence: -21, brilliance: -23 },
      curve: { freqs: [100], db: [-10] },
      symptoms: [],
      baseline: null,
      contentType: 'speech',
      segments: [{ start: 0, end: 1, class: 'speech' }],
      frames: [{ t: 0, db: [-10], rms: -18, class: 'speech' }],
      lufsIntegrated: -20,
      loudnessRange: 5,
      truePeakDbtp: -1,
    });
  });

  it('populates symptoms from a curve that fires a rules-engine rule (#1246)', () => {
    const muddyCurve = {
      freqs: [80, 200, 400, 800, 1600, 3000, 4200, 5000, 7000, 10000],
      db: [-21.3, -21.3, -30, -30, -30, -30, -30, -30, -30, -30],
    };
    const src = reportCardSourceFromAnalysis({
      ...analysis,
      spectrum: { ...analysis.spectrum, curve: muddyCurve },
    });
    expect(src?.symptoms).toEqual([
      expect.objectContaining({ ruleId: 'muddy', symptom: 'Muddy' }),
    ]);
  });

  it('carries the clip summary so brief overs on a full scale file do not grade F (#1868)', () => {
    const src = reportCardSourceFromAnalysis({
      ...analysis,
      sox: { ...analysis.sox, peakDbfs: 0, maximumAmplitude: 1, clipping: true },
      loudness: { integratedLufs: -16, loudnessRange: 5, truePeakDbtp: 0.1 },
      clip: briefClip,
    })!;
    expect(src.clip).toEqual(briefClip);
    expect(grading.clipSeverity(src)).toBe('brief');
    expect(grading.computeGrade(src)).not.toBe('F');
    expect(grading.explainGrade(src).grade).toBe(grading.computeGrade(src));
    expect(reportCardSourceFromAnalysis(analysis)).not.toHaveProperty('clip');
  });

  it('defaults loudness fields to null when the analysis has no loudness block', () => {
    const src = reportCardSourceFromAnalysis({ ...analysis, loudness: null });
    expect(src?.lufsIntegrated).toBeNull();
    expect(src?.loudnessRange).toBeNull();
    expect(src?.truePeakDbtp).toBeNull();
  });

  it('falls back to "Untitled" when ffprobe carries no filename', () => {
    // The malformed ffprobe literal is deliberately off-contract — the guard
    // it exercises is runtime-only defense (#748).
    const src = reportCardSourceFromAnalysis({ ...analysis, ffprobe: { format: {} } } as unknown as AnalysisPayload);
    expect(src?.filename).toBe('Untitled');
  });

  it('carries the active channel picture from analysis.channels and omits it for older payloads', () => {
    const withChannels = reportCardSourceFromAnalysis({
      ...analysis,
      channels: {
        count: 6,
        layout: '5.1',
        active: [2],
        mode: 'mono',
        perChannel: [1, 2, 3, 4, 5, 6].map((index) => ({ index, rmsDbfs: index === 2 ? -20 : -120, peakDbfs: index === 2 ? -8 : -110, active: index === 2 })),
      },
    });
    expect(withChannels?.channelActivity).toEqual({ count: 6, active: [2], mode: 'mono' });
    expect(withChannels?.channelMode).toBe('mono');
    expect(reportCardSourceFromAnalysis(analysis)).not.toHaveProperty('channelActivity');
    expect(reportCardSourceFromAnalysis(analysis)).not.toHaveProperty('channelMode');
  });

  it('maps a multichannel payload to a source whose loudness is not graded (#1870)', () => {
    const src = reportCardSourceFromAnalysis({
      ...analysis,
      loudness: { integratedLufs: -30, loudnessRange: 5, truePeakDbtp: -12 },
      channels: {
        count: 8,
        layout: '7.1',
        active: [1, 2, 3],
        mode: 'multichannel',
        perChannel: [1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({ index, rmsDbfs: index <= 3 ? -20 : -120, peakDbfs: index <= 3 ? -8 : -110, active: index <= 3 })),
      },
    })!;
    expect(src.channelMode).toBe('multichannel');
    expect(grading.explainGrade(src).notMeasuredIds).toContain('loudness');
    expect(grading.explainGrade(src).ruleIds).not.toContain('lufs');
  });

  it.each([null, undefined, 42, {}, { sox: analysis.sox }, { spectrum: analysis.spectrum }])(
    'returns null for a malformed analysis: %j',
    (bad) => {
      // The malformed cases are deliberately off-contract — they exercise the
      // unchanged runtime guard, which stays as defense-in-depth (#748).
      expect(reportCardSourceFromAnalysis(bad as unknown as AnalysisPayload)).toBeNull();
    }
  );
});

describe('contentTypeView', () => {
  it('resolves the pill label from a known content type', () => {
    expect(contentTypeView('speech', null).pillLabel).toBe('Speech');
    expect(contentTypeView('mixed', null).pillLabel).toBe('Mixed');
  });

  it('hides the pill for an absent or unknown content type', () => {
    expect(contentTypeView(null, null).pillLabel).toBeNull();
    expect(contentTypeView('bogus', null).pillLabel).toBeNull();
  });

  it('hides the ribbon when there are no usable segments', () => {
    expect(contentTypeView('speech', null)).toMatchObject({ ribbonSegmentsHTML: '', ribbonLegendHTML: '' });
    expect(contentTypeView('speech', []).ribbonSegmentsHTML).toBe('');
    expect(contentTypeView('speech', [{ start: 1, end: 1 }]).ribbonSegmentsHTML).toBe('');
  });

  it('renders proportional segments + a de-duplicated legend', () => {
    const segments = [
      { start: 0, end: 5, class: 'speech' },
      { start: 5, end: 10, class: 'music' },
      { start: 10, end: 20, class: 'speech' },
    ];
    const view = contentTypeView('mixed', segments);
    expect(view.ribbonSegmentsHTML).toContain('seg-speech');
    expect(view.ribbonSegmentsHTML).toContain('seg-music');
    expect(view.ribbonSegmentsHTML.match(/class="seg /g)).toHaveLength(3);
    expect(view.ribbonLegendHTML.match(/class="lg"/g)).toHaveLength(2); // deduped
  });

  it('falls back an unrecognized segment class to "unknown"', () => {
    const view = contentTypeView('speech', [{ start: 0, end: 1, class: 'bogus' }]);
    expect(view.ribbonSegmentsHTML).toContain('seg-unknown');
    expect(view.ribbonLegendHTML).toContain('Unknown');
  });
});

describe('bandBreakdownHTML', () => {
  const g: BandDiffApi = {
    bandDiffFromOthers: (bands, key) => bands[key] - -20,
    CONFIG: { bandBalance: { hotDiff: 5, quietDiff: -5, severeHotDiff: 15 } },
  };

  it('renders one row per BAND_META band with a balanced/hot/quiet verdict', () => {
    const bands = { subBass: -20, bass: -10, lowMid: -30, mid: -20, highMid: -20, presence: -20, brilliance: -20 };
    const html = bandBreakdownHTML(bands, g);
    expect(html).toContain('data-eq-style="live-analyzer"');
    expect(html).toContain('sb-analyzer-band-breakdown');
    expect(html.match(/rc-band-verdict /g)).toHaveLength(7);
    expect(html).toContain('rc-band-verdict hot');
    expect(html).toContain('Too Hot');
    expect(html).toContain('rc-band-verdict quiet');
    expect(html).toContain('Too Quiet');
    expect(html).toContain('rc-band-verdict ok');
    expect(html).toContain('Balanced');
  });
});

describe('reportCardFramesView', () => {
  it('is hidden when there are no frames', () => {
    expect(reportCardFramesView(undefined)).toEqual({ visible: false, heatmapHTML: '', curvesHTML: '' });
    expect(reportCardFramesView([])).toEqual({ visible: false, heatmapHTML: '', curvesHTML: '' });
  });

  it('renders a heatmap + start/middle/loudest frame curves when frames are present', () => {
    const frames = Array.from({ length: 5 }, (_, i) => ({ t: i, db: [-20, -10], rms: -30 + i, class: 'music' }));
    const view = reportCardFramesView(frames);
    expect(view.visible).toBe(true);
    expect(view.heatmapHTML).toContain('<svg');
    expect(view.curvesHTML.match(/rc-frame-tag/g)).toHaveLength(3);
    expect(view.curvesHTML).toContain('Start');
    expect(view.curvesHTML).toContain('Middle');
    expect(view.curvesHTML).toContain('Loudest');
  });
});

describe('fmtClock', () => {
  it('formats seconds as m:ss', () => {
    expect(fmtClock(65)).toBe('1:05');
    expect(fmtClock(5)).toBe('0:05');
  });
  it('falls back to 0:00 for non-finite or negative values', () => {
    expect(fmtClock(-1)).toBe('0:00');
    expect(fmtClock(NaN)).toBe('0:00');
    expect(fmtClock(Infinity)).toBe('0:00');
  });
});

describe('reportDeltaView', () => {
  it('reports an improved score with a letter change', () => {
    const view = reportDeltaView({ score: 92, gradeLetter: 'A' }, { score: 83, gradeLetter: 'B' });
    expect(view).toEqual({ points: 9, direction: 'improved', text: '+9 pts vs. last service (B → A)' });
  });

  it('reports a regressed score with a letter change', () => {
    const view = reportDeltaView({ score: 79, gradeLetter: 'B' }, { score: 83, gradeLetter: 'A' });
    expect(view).toMatchObject({ points: -4, direction: 'regressed' });
    expect(view?.text).toBe('-4 pts vs. last service (A → B)');
  });

  it('reports no change for an identical score and letter', () => {
    const view = reportDeltaView({ score: 83, gradeLetter: 'B' }, { score: 83, gradeLetter: 'B' });
    expect(view).toEqual({ points: 0, direction: 'unchanged', text: 'No change vs. last service (B)' });
  });

  it('shows the numeric change when the letter is the same (AC3)', () => {
    const view = reportDeltaView({ score: 86, gradeLetter: 'B' }, { score: 83, gradeLetter: 'B' });
    expect(view).toEqual({ points: 3, direction: 'improved', text: '+3 pts vs. last service (still B)' });
  });

  it('uses the singular "pt" unit for a one-point change', () => {
    const view = reportDeltaView({ score: 84, gradeLetter: 'B' }, { score: 83, gradeLetter: 'B' });
    expect(view).toEqual({ points: 1, direction: 'improved', text: '+1 pt vs. last service (still B)' });
  });

  it('returns null when there is no previous summary (first-ever analysis, AC2)', () => {
    expect(reportDeltaView({ score: 92, gradeLetter: 'A' }, null)).toBeNull();
    expect(reportDeltaView({ score: 92, gradeLetter: 'A' }, undefined)).toBeNull();
  });

  it('returns null when current is nullish', () => {
    expect(reportDeltaView(null, { score: 83, gradeLetter: 'B' })).toBeNull();
    expect(reportDeltaView(undefined, { score: 83, gradeLetter: 'B' })).toBeNull();
  });

  it('defends against a malformed previous summary read off disk', () => {
    expect(reportDeltaView({ score: 92, gradeLetter: 'A' }, { score: NaN, gradeLetter: 'B' })).toBeNull();
    expect(reportDeltaView({ score: 92, gradeLetter: 'A' }, { score: 83, gradeLetter: '' })).toBeNull();
    expect(reportDeltaView({ score: 92, gradeLetter: 'A' }, { score: 83, gradeLetter: undefined as unknown as string })).toBeNull();
  });

  it('defends against a malformed current value', () => {
    expect(reportDeltaView({ score: NaN, gradeLetter: 'A' }, { score: 83, gradeLetter: 'B' })).toBeNull();
    expect(reportDeltaView({ score: 92, gradeLetter: '' }, { score: 83, gradeLetter: 'B' })).toBeNull();
  });
});

/* ── Handoff note (#267) ── */
describe('noteSubmitPayload', () => {
  it('returns null (no IPC call) when there is no lastSavedSummaryFile', () => {
    expect(noteSubmitPayload(null, 'anything')).toBeNull();
  });

  it('trims whitespace before dispatch', () => {
    expect(noteSubmitPayload('x.json', '  used the new wireless pack  ')).toEqual({
      file: 'x.json',
      note: 'used the new wireless pack',
    });
  });

  it('clamps the note to MAX_NOTE_LENGTH before dispatch', () => {
    const result = noteSubmitPayload('x.json', 'x'.repeat(500));
    expect(result?.note).toHaveLength(200);
  });

  it('dispatches an empty payload for a whitespace-only note (clears the saved note)', () => {
    expect(noteSubmitPayload('x.json', '   ')).toEqual({ file: 'x.json', note: '' });
  });
});

describe('commitReportCardNote', () => {
  it('does not call setNote when there is no lastSavedSummaryFile', async () => {
    const setNote = vi.fn();
    await commitReportCardNote(setNote, null, 'anything');
    expect(setNote).not.toHaveBeenCalled();
  });

  it('calls setNote with the trimmed/clamped payload and resolves on success', async () => {
    const setNote = vi.fn().mockResolvedValue({ success: true });
    await commitReportCardNote(setNote, 'x.json', '  board tech was out  ');
    expect(setNote).toHaveBeenCalledWith({ file: 'x.json', note: 'board tech was out' });
  });

  it('warns without throwing when setNote resolves { success: false }', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setNote = vi.fn().mockResolvedValue({ success: false, error: 'disk full' });
    await commitReportCardNote(setNote, 'x.json', 'note text');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('warns without throwing when setNote rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setNote = vi.fn().mockRejectedValue(new Error('IPC down'));
    await commitReportCardNote(setNote, 'x.json', 'note text');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

/* ── "Save this mix as your target" CTA (#263) ── */
describe('isStrongGrade', () => {
  it('returns true for A and B', () => {
    expect(isStrongGrade('A')).toBe(true);
    expect(isStrongGrade('B')).toBe(true);
  });
  it('returns false for C, D, F, and an empty string', () => {
    expect(isStrongGrade('C')).toBe(false);
    expect(isStrongGrade('D')).toBe(false);
    expect(isStrongGrade('F')).toBe(false);
    expect(isStrongGrade('')).toBe(false);
  });
});

describe('strongMixTargetMeta', () => {
  it('derives an id/label from a simple filename', () => {
    expect(strongMixTargetMeta('silence.wav')).toEqual({
      id: 'strongmix-silence',
      label: 'Target from silence',
      description: 'Saved from a strong-grading mix',
    });
  });

  it('strips the extension and slugifies spaces/mixed case', () => {
    const meta = strongMixTargetMeta('My Sunday Mix.flac');
    expect(meta.id).toBe('strongmix-my-sunday-mix');
    expect(meta.label).toBe('Target from My Sunday Mix');
  });

  it('falls back to "Saved mix" for an empty or whitespace-only filename', () => {
    expect(strongMixTargetMeta('')).toEqual({
      id: 'strongmix-saved-mix',
      label: 'Target from Saved mix',
      description: 'Saved from a strong-grading mix',
    });
    expect(strongMixTargetMeta('   ')).toEqual({
      id: 'strongmix-saved-mix',
      label: 'Target from Saved mix',
      description: 'Saved from a strong-grading mix',
    });
  });

  it('caps the label at 60 characters for a very long base name', () => {
    const meta = strongMixTargetMeta('a'.repeat(100) + '.wav');
    expect(meta.label.length).toBe(60);
    expect(meta.label.startsWith('Target from ')).toBe(true);
  });
});

/* ── Summary-building (#261) ── */
describe('buildAnalysisSummaryInput', () => {
  function fakeGrading(overrides: Partial<SummaryGradingApi> = {}): SummaryGradingApi {
    return {
      computeGrade: vi.fn().mockReturnValue('B'),
      computeScore: vi.fn().mockReturnValue(83),
      analyzeRecordingType: vi.fn().mockReturnValue({ label: 'Live service mix' }),
      computeRecommendations: vi.fn().mockReturnValue(['fix one', 'fix two']),
      getGradingProfile: vi.fn().mockReturnValue({ label: 'Casual / volunteer' }),
      ...overrides,
    };
  }

  const src = makeSrc({ filename: 'service.wav' }) as ReportCardSource;

  it('maps grading output and the source filename into the summary shape', () => {
    const g = fakeGrading();
    const input = buildAnalysisSummaryInput(src, g, 'file');
    expect(input).toEqual({
      sourceFilename: 'service.wav',
      gradeLetter: 'B',
      score: 83,
      recordingType: 'Live service mix',
      topFixes: ['fix one', 'fix two'],
      source: 'file',
      gradingProfileLabel: 'Casual / volunteer',
    });
    expect(g.computeGrade).toHaveBeenCalledWith(src);
    expect(g.computeScore).toHaveBeenCalledWith(src);
    expect(g.analyzeRecordingType).toHaveBeenCalledWith(src);
    expect(g.computeRecommendations).toHaveBeenCalledWith(src);
  });

  it('#266 — tags the summary with the active grading profile label', () => {
    const g = fakeGrading({ getGradingProfile: vi.fn().mockReturnValue({ label: 'Broadcast-ready' }) });
    const input = buildAnalysisSummaryInput(src, g, 'file');
    expect(input.gradingProfileLabel).toBe('Broadcast-ready');
  });

  it(`truncates topFixes to MAX_TOP_FIXES (${MAX_TOP_FIXES})`, () => {
    expect(MAX_TOP_FIXES).toBe(3);
    const g = fakeGrading({ computeRecommendations: vi.fn().mockReturnValue(['a', 'b', 'c', 'd', 'e']) });
    const input = buildAnalysisSummaryInput(src, g, 'file');
    expect(input.topFixes).toEqual(['a', 'b', 'c']);
  });

  it('passes through source "live"', () => {
    const input = buildAnalysisSummaryInput(src, fakeGrading(), 'live');
    expect(input.source).toBe('live');
  });

  it('passes through source "file"', () => {
    const input = buildAnalysisSummaryInput(src, fakeGrading(), 'file');
    expect(input.source).toBe('file');
  });
});

/* ── Grading baseline (ideal EQ curve) ── */
import {
  gradeBaselineFor,
  symptomOptionsFor,
  gradeBaselineLabel,
  symptomThresholdOffsetFrom,
  targetMetaForSource,
  reportCardSourceFromAnalysis as sourceFromAnalysisWithCtx,
  bandTargetLevels,
  bandMeterHTML as bandMeterWithTarget,
  bandBreakdownHTML as bandBreakdownWithBaseline,
  buildScoreRows as buildScoreRowsWithBaseline,
  profileBaselineCurve,
  type GradeBaseline,
} from './report-card';
import { PROFILES, GRID_FREQS as GRID48, getProfile } from '@sound-buddy/audio-engine/dist/profiles/index.js';

describe('profileBaselineCurve', () => {
  it('is null for an absent/null profile or one with no dbOffsets', () => {
    expect(profileBaselineCurve(undefined)).toBeNull();
    expect(profileBaselineCurve(null)).toBeNull();
    expect(profileBaselineCurve({ id: 'x', label: 'X', freqs: [], dbOffsets: [] })).toBeNull();
  });

  it('reads a profile\'s own freqs when they match dbOffsets\' length', () => {
    const worship = getProfile('worship-service')!;
    expect(profileBaselineCurve(worship)).toEqual({ freqs: worship.freqs, dbOffsets: worship.dbOffsets });
  });

  it('falls back to the 48-point engine grid for a freqs-less 48-point shape, and rejects any other length', () => {
    const worship = getProfile('worship-service')!;
    expect(profileBaselineCurve({ label: 'Slim', dbOffsets: worship.dbOffsets })).toEqual({ freqs: GRID48, dbOffsets: worship.dbOffsets });
    expect(profileBaselineCurve({ label: 'Short', dbOffsets: [1, 2, 3] })).toBeNull();
  });
});

describe('gradeBaselineFor', () => {
  it('is null without a context or without a profile (flat reference)', () => {
    expect(gradeBaselineFor(undefined)).toBeNull();
    expect(gradeBaselineFor(null)).toBeNull();
    expect(gradeBaselineFor({})).toBeNull();
    expect(gradeBaselineFor({ idealProfile: null })).toBeNull();
    expect(gradeBaselineFor({ idealProfile: { id: 'x', label: 'X', freqs: [], dbOffsets: [] } })).toBeNull();
  });

  it('carries the profile label/id/auto flag and its 7-band targets', () => {
    const worship = getProfile('worship-service')!;
    const b = gradeBaselineFor({ idealProfile: worship, isAutoProfile: true })!;
    expect(b.label).toBe('Worship – Classic');
    expect(b.profileId).toBe('worship-service');
    expect(b.isAuto).toBe(true);
    expect(Object.keys(b.bandTargets).sort()).toEqual(['bass', 'brilliance', 'highMid', 'lowMid', 'mid', 'presence', 'subBass']);
    expect(b.bandTargets.subBass).toBeGreaterThan(b.bandTargets.brilliance);
  });

  it('reads a freqs-less 48-point shape on the engine grid, and rejects a freqs-less shape of any other length', () => {
    const worship = getProfile('worship-service')!;
    const slim = gradeBaselineFor({ idealProfile: { label: 'Slim', dbOffsets: worship.dbOffsets } })!;
    expect(slim.bandTargets).toEqual(gradeBaselineFor({ idealProfile: worship })!.bandTargets);
    expect(gradeBaselineFor({ idealProfile: { label: 'Short', dbOffsets: [1, 2, 3] } })).toBeNull();
    expect(symptomOptionsFor({ idealProfile: { label: 'Slim', dbOffsets: worship.dbOffsets } }).baseline).toEqual({ freqs: GRID48, dbOffsets: worship.dbOffsets });
    expect(symptomOptionsFor({ idealProfile: { label: 'Short', dbOffsets: [1, 2, 3] } }).baseline).toBeNull();
  });

  it('the flat profile yields all-zero targets — identical to the legacy flat reference', () => {
    const b = gradeBaselineFor({ idealProfile: getProfile('flat')! })!;
    expect(Object.values(b.bandTargets).every((v) => v === 0)).toBe(true);
    expect(b.isAuto).toBe(false);
  });
});

describe('symptomOptionsFor', () => {
  it('passes the profile as the rules-engine baseline and a finite offset, defaulting to flat/0', () => {
    expect(symptomOptionsFor(undefined)).toEqual({ baseline: null, thresholdOffsetDb: 0 });
    expect(symptomOptionsFor({ symptomThresholdOffsetDb: Number.NaN })).toEqual({ baseline: null, thresholdOffsetDb: 0 });
    const worship = getProfile('worship-service')!;
    expect(symptomOptionsFor({ idealProfile: worship, symptomThresholdOffsetDb: 2 })).toEqual({ baseline: { freqs: worship.freqs, dbOffsets: worship.dbOffsets }, thresholdOffsetDb: 2 });
  });
});

describe('gradeBaselineLabel', () => {
  it('renders "Target: <label>" with an (auto) suffix when auto-picked, else null', () => {
    expect(gradeBaselineLabel(null)).toBeNull();
    expect(gradeBaselineLabel({})).toBeNull();
    expect(gradeBaselineLabel({ baseline: { label: '', bandTargets: {} } })).toBeNull();
    expect(gradeBaselineLabel({ baseline: { label: 'Worship service', isAuto: true, bandTargets: {} } })).toBe('Target: Worship service (auto)');
    expect(gradeBaselineLabel({ baseline: { label: 'My room', bandTargets: {} } })).toBe('Target: My room');
  });
});

describe('reportCardSourceFromAnalysis with a GradeContext', () => {
  const worship = PROFILES.find((p) => p.id === 'worship-service')!;
  // A mix whose fine curve IS the worship shape (at -60 dB): against a flat
  // reference the bass region runs ~10 dB over the body and "Muddy" fires;
  // against the worship baseline it is exactly on target.
  const analysis = {
    sox: { rmsDbfs: -18, peakDbfs: -6, dynamicRangeDb: 10, clipping: false },
    spectrum: {
      bands: { subBass: -40, bass: -45, lowMid: -52, mid: -55, highMid: -66, presence: -70, brilliance: -74 },
      spectralCentroid: 1200,
      curve: { freqs: GRID48, db: worship.dbOffsets.map((v) => v - 60) },
      contentType: 'music',
    },
    ffprobe: { format: { filename: '/x/service.wav' } },
  } as unknown as AnalysisPayload;

  it('without a context: no baseline, symptoms against the flat reference (Muddy fires)', () => {
    const src = sourceFromAnalysisWithCtx(analysis)!;
    expect(src.baseline).toBeNull();
    expect(src.symptoms?.map((s) => s.ruleId)).toContain('muddy');
  });

  it('with the worship profile: baseline attached, symptoms measured over the ideal curve (nothing fires)', () => {
    const src = sourceFromAnalysisWithCtx(analysis, { idealProfile: worship, isAutoProfile: true })!;
    expect(src.baseline?.label).toBe('Worship – Classic');
    expect(src.baseline?.isAuto).toBe(true);
    expect(src.symptoms).toEqual([]);
  });

  it('honours the rubric symptom offset (a large positive offset silences every rule)', () => {
    const src = sourceFromAnalysisWithCtx(analysis, { symptomThresholdOffsetDb: 50 })!;
    expect(src.symptoms).toEqual([]);
    const lowered = sourceFromAnalysisWithCtx(analysis, { symptomThresholdOffsetDb: -2 })!;
    expect(lowered.symptoms?.[0]?.minExcessDb).toBe(4);
  });
});

describe('bandBreakdownHTML / buildScoreRows against a baseline', () => {
  const pink = { subBass: -60, bass: -64.9, lowMid: -69.7, mid: -74, highMid: -78.8, presence: -81, brilliance: -84.8 };
  const baseline: GradeBaseline = {
    label: 'Worship service',
    bandTargets: { subBass: 12, bass: 7.1, lowMid: 2.3, mid: -2, highMid: -6.8, presence: -9, brilliance: -12.8 },
  };

  it('flips the verdicts from hot/quiet to Balanced once the baseline is applied', () => {
    const flat = bandBreakdownWithBaseline(pink, grading);
    expect(flat).toContain('Too Hot');
    const relative = bandBreakdownWithBaseline(pink, grading, baseline);
    expect(relative).not.toContain('Too Hot');
    expect(relative).not.toContain('Too Quiet');
    expect(relative.match(/rc-band-verdict ok/g)).toHaveLength(7);
  });

  it('names the baseline in the Band Balance score row and reads "good"', () => {
    const src = makeSrc({ bands: pink, baseline });
    const row = buildScoreRowsWithBaseline(src, grading, grading.explainGrade(src)).find((r) => r.name === 'Band Balance')!;
    expect(row.tone).toBe('good');
    expect(row.note).toBe('vs. Worship service');
    expect(row.detail.measured).toBe('+0.0 dB');
    expect(row.detail.target).toBe('≤ +15 dB vs. Worship service');
  });

  it('keeps the flat wording and note for a source without a baseline', () => {
    const src = makeSrc({ bands: pink });
    const row = buildScoreRowsWithBaseline(src, grading, grading.explainGrade(src)).find((r) => r.name === 'Band Balance')!;
    expect(row.tone).toBe('issue');
    expect(row.note).toBeNull();
    expect(row.detail.target).toBe('≤ +15 dB vs. other bands');
  });
});

describe('symptomThresholdOffsetFrom', () => {
  it('reads the rubric offset and defaults to 0', () => {
    expect(symptomThresholdOffsetFrom(null)).toBe(0);
    expect(symptomThresholdOffsetFrom({})).toBe(0);
    expect(symptomThresholdOffsetFrom({ gradingRubric: null })).toBe(0);
    expect(symptomThresholdOffsetFrom({ gradingRubric: { 'symptoms.thresholdOffsetDb': Number.NaN } })).toBe(0);
    expect(symptomThresholdOffsetFrom({ gradingRubric: { 'symptoms.thresholdOffsetDb': -1.5 } })).toBe(-1.5);
  });
});

describe('targetMetaForSource', () => {
  it('strips the live window / session suffix so one channel maps to one target id', () => {
    expect(targetMetaForSource({ filename: 'Live capture — Crowd Mic (window #135)' }).id)
      .toBe(targetMetaForSource({ filename: 'Live capture — Crowd Mic (window #136)' }).id);
    expect(targetMetaForSource({ filename: 'Live capture — Crowd Mic (12 windows)' }).label).toBe('Target from Live capture — Crowd Mic');
    expect(targetMetaForSource({ filename: 'service.wav' })).toEqual(strongMixTargetMeta('service.wav'));
  });
});

describe('bandTargetLevels', () => {
  const cfg = { hotDiff: 12, quietDiff: -15 };

  it('with no targets, the ideal level is the mean of the other bands and the edges sit hotDiff/quietDiff away', () => {
    const bands = { ...flatBands(-30), mid: -18 };
    const t = bandTargetLevels(bands, null, cfg);
    expect(t.mid?.db).toBeCloseTo(-30, 6);
    expect(t.mid?.hotAbove).toBeCloseTo(-18, 6);
    expect(t.mid?.quietBelow).toBeCloseTo(-45, 6);
    expect(t.bass?.db).toBeCloseTo(-28, 6); // the others average -28 because mid is hot
  });

  it('agrees exactly with bandDiffFromOthers: a band placed at its ideal level reads 0 dB, at hotAbove reads hotDiff', () => {
    const pink = { subBass: -60, bass: -64.9, lowMid: -69.7, mid: -74, highMid: -78.8, presence: -81, brilliance: -84.8 };
    const targets = { subBass: 12, bass: 7.1, lowMid: 2.3, mid: -2, highMid: -6.8, presence: -9, brilliance: -12.8 };
    const shifted = { ...pink, lowMid: pink.lowMid + 9 };
    const t = bandTargetLevels(shifted, targets, cfg);
    expect(grading.bandDiffFromOthers({ ...shifted, lowMid: t.lowMid!.db }, 'lowMid', targets)).toBeCloseTo(0, 6);
    expect(grading.bandDiffFromOthers({ ...shifted, lowMid: t.lowMid!.hotAbove }, 'lowMid', targets)).toBeCloseTo(12, 6);
    expect(grading.bandDiffFromOthers({ ...shifted, lowMid: t.lowMid!.quietBelow }, 'lowMid', targets)).toBeCloseTo(-15, 6);
  });

  it('is level-invariant', () => {
    const t = bandTargetLevels({ subBass: -60, bass: -50 }, null, cfg);
    const louder = bandTargetLevels({ subBass: -40, bass: -30 }, null, cfg);
    expect(t.subBass?.db).toBeCloseTo(-50, 6);
    expect(louder.subBass!.db - t.subBass!.db).toBeCloseTo(20, 6);
  });

  it('uses the verdict\'s key set: a -Infinity band makes the other levels unknown (null), exactly as their verdicts read', () => {
    const bands = { subBass: -60, bass: -50, mid: Number.NEGATIVE_INFINITY };
    const t = bandTargetLevels(bands, null, cfg);
    // The silent band's own balance level is still real (the mean of the others)…
    expect(t.mid?.db).toBeCloseTo(-55, 6);
    // …while every other band's level, like its verdict, is undefined.
    expect(t.subBass).toBeNull();
    expect(t.bass).toBeNull();
    expect(Number.isFinite(grading.bandDiffFromOthers(bands, 'subBass'))).toBe(false);
  });

  it('is null when there are no other bands to compare against', () => {
    expect(bandTargetLevels({ mid: -20 }, null, cfg).mid).toBeNull();
  });
});

describe('band meter ideal-level overlay', () => {
  it('draws the balanced zone and the ideal tick when a target is given, nothing otherwise', () => {
    const plain = bandMeterWithTarget('Mid', '500 Hz–2 kHz', -20);
    expect(plain).not.toContain('bm-zone');
    expect(plain).not.toContain('bm-target');
    const html = bandMeterWithTarget('Mid', '500 Hz–2 kHz', -20, { target: { db: -30, hotAbove: -18, quietBelow: -45 } });
    expect(html).toContain('class="bm-zone"');
    expect(html).toContain('class="bm-target"');
    expect(html).toContain('title="Balanced level -30.0 dB (moves with the other bands)"');
  });

  it('the breakdown shows a legend naming the baseline, a target overlay, and a ±dB deviation per band', () => {
    const pink = { subBass: -60, bass: -64.9, lowMid: -69.7, mid: -74, highMid: -78.8, presence: -81, brilliance: -84.8 };
    const baseline: GradeBaseline = { label: 'Worship service', bandTargets: { subBass: 12, bass: 7.1, lowMid: 2.3, mid: -2, highMid: -6.8, presence: -9, brilliance: -12.8 } };
    const html = bandBreakdownWithBaseline(pink, grading, baseline);
    expect(html).toContain('balanced level vs. Worship service, given the other bands');
    expect(html).toContain('class="sb-target-line"');
    expect(html.match(/class="rc-band-verdict [^"]+" data-band=/g)).toHaveLength(7);
    expect(html).toContain('+0.0 dB');
    const flat = bandBreakdownWithBaseline(pink, grading);
    expect(flat).toContain('balanced level vs. the other bands');
  });
});

/* ── Channel note (#1867) ── */
import { channelNote, channelNoteText, type ChannelNote } from './report-card';

describe('channelNote', () => {
  const numbersIn = (text: string | null): number[] => (text ?? '').match(/\d+/g)?.map(Number) ?? [];

  it('one live channel of many is one_of_many with its 1 based index', () => {
    expect(channelNote({ channelActivity: { count: 6, active: [2], mode: 'mono' } })).toEqual({ kind: 'one_of_many', active: [2], count: 6 });
  });

  it('a live pair of many is pair_of_many', () => {
    expect(channelNote({ channelActivity: { count: 8, active: [1, 2], mode: 'stereo' } })).toEqual({ kind: 'pair_of_many', active: [1, 2], count: 8 });
  });

  it('more than two live channels is multichannel', () => {
    expect(channelNote({ channelActivity: { count: 8, active: [1, 2, 3, 5, 6, 7], mode: 'multichannel' } })).toEqual({
      kind: 'multichannel',
      active: [1, 2, 3, 5, 6, 7],
      count: 8,
    });
    expect(channelNote({ channelActivity: { count: 3, active: [1, 2, 3], mode: 'multichannel' } })?.kind).toBe('multichannel');
  });

  it('plain mono and stereo files, missing data and unknown modes have no note', () => {
    expect(channelNote({ channelActivity: { count: 1, active: [1], mode: 'mono' } })).toBeNull();
    expect(channelNote({ channelActivity: { count: 2, active: [1, 2], mode: 'stereo' } })).toBeNull();
    expect(channelNote({ channelActivity: null })).toBeNull();
    expect(channelNote({})).toBeNull();
    expect(channelNote(null)).toBeNull();
    expect(channelNote({ channelActivity: { count: 4, active: [], mode: 'none' } })).toBeNull();
  });

  it('renders one line carrying the measured channel numbers, counted from 1', () => {
    const one: ChannelNote = { kind: 'one_of_many', active: [2], count: 6 };
    const pair: ChannelNote = { kind: 'pair_of_many', active: [1, 2], count: 8 };
    const many: ChannelNote = { kind: 'multichannel', active: [1, 2, 3, 4, 5, 6], count: 8 };
    expect(numbersIn(channelNoteText(one))).toEqual([2, 6]);
    expect(numbersIn(channelNoteText(pair))).toEqual([1, 2, 8]);
    expect(numbersIn(channelNoteText(many))).toEqual([6]);
    for (const note of [one, pair, many]) {
      const text = channelNoteText(note) ?? '';
      expect(text.split('\n')).toHaveLength(1);
      expect(text).not.toMatch(/[\u002d\u2010-\u2015\u2212]/);
    }
    expect(channelNoteText(null)).toBeNull();
  });
});
