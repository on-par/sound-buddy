import { describe, it, expect, afterEach } from 'vitest';

const grading = require('../grading.js');
const { makeSrc } = require('./fixtures.js');

const RATE = 48000;
const TEN_MINUTES = 600;
const LETTERS = ['A', 'B', 'C', 'D', 'F'];

const clipSummary = (events, runSamples, { durationSeconds = TEN_MINUTES, times, rate = RATE } = {}) => {
  const ms = (n) => (n / rate) * 1000;
  const t = times || Array.from({ length: Math.min(events, 20) }, (_, i) => ((i + 1) * durationSeconds) / (events + 1));
  return {
    threshold: 0.999,
    events,
    longestRunSamples: runSamples,
    longestRunMs: ms(runSamples),
    totalClippedSamples: events * runSamples,
    totalClippedMs: ms(events * runSamples),
    worst: t.map((x) => ({ t: x, samples: runSamples })),
    sampleRate: rate,
    frames: durationSeconds * rate,
    durationSeconds,
  };
};

const good = (over = {}) => makeSrc({ peak: -3, truePeakDbtp: -2, lufsIntegrated: -16, ...over });
const overs = (clip, over = {}) => good({ peak: 0, truePeakDbtp: 0.1, clipping: true, clip, ...over });
const lettersBelow = (a, b) => LETTERS.indexOf(b) - LETTERS.indexOf(a);
const lockstep = (src) => expect(grading.explainGrade(src).grade).toBe(grading.computeGrade(src));

afterEach(() => grading.setRubricOverrides(null));

describe('brief over budget on short files and short runs (#1865)', () => {
  const RATE_44K = 44100;
  const expectBriefLikeClean = (src) => {
    expect(grading.clipSeverity(src)).toBe('brief');
    expect(grading.computeGrade(src)).toBe(grading.computeGrade(good()));
    expect(grading.computeScore(src)).toBe(grading.computeScore(good()));
    expect(grading.explainGrade(src).ruleIds).toEqual([]);
    expect(grading.computeRecommendationItems(src).some((i) => i.id === 'clipping')).toBe(false);
    lockstep(src);
  };

  it('grades one 3 sample over on a 30 s file as brief with no letter change', () => {
    expectBriefLikeClean(overs(clipSummary(1, 3, { durationSeconds: 30, times: [12] })));
  });

  it('grades one 3 sample over on a 90 s file as brief with no letter change', () => {
    expectBriefLikeClean(overs(clipSummary(1, 3, { durationSeconds: 90, times: [41] })));
  });

  it('grades two 5 sample overs at 48 kHz on a 10 minute file as brief', () => {
    expectBriefLikeClean(overs(clipSummary(2, 5)));
  });

  it('grades two 5 sample overs at 44.1 kHz on a 10 minute file as brief', () => {
    expectBriefLikeClean(overs(clipSummary(2, 5, { rate: RATE_44K })));
  });

  it('reads the short file rate floor from the clipping config', () => {
    const src = overs(clipSummary(1, 3, { durationSeconds: 30 }));
    grading.setRubricOverrides({ 'clipping.rateFloorSeconds': 60 });
    expect(grading.clipSeverity(src)).toBe('repeated');
    lockstep(src);
  });

  it('keeps many events repeated on long and short files', () => {
    const many = overs(clipSummary(20, 3, { durationSeconds: 2 * TEN_MINUTES }));
    expect(grading.clipSeverity(many)).toBe('repeated');
    lockstep(many);
    const shortMany = overs(clipSummary(grading.CONFIG.clipping.briefMaxPer10Min + 1, 3, { durationSeconds: 30 }));
    expect(grading.clipSeverity(shortMany)).toBe('repeated');
    lockstep(shortMany);
  });

  it('keeps a run at the sustained limit sustained on a short file', () => {
    const runSamples = Math.ceil((grading.CONFIG.clipping.sustainedRunMs * RATE) / 1000);
    const src = overs(clipSummary(1, runSamples, { durationSeconds: 30 }));
    expect(grading.clipSeverity(src)).toBe('sustained');
    expect(grading.computeGrade(src)).toBe('F');
    lockstep(src);
  });

  it('keeps total clipped time at the sustained limit sustained', () => {
    const src = overs(clipSummary(100, 24, { durationSeconds: 30 * TEN_MINUTES }));
    expect(grading.clipSeverity(src)).toBe('sustained');
    lockstep(src);
  });

  it('keeps a run well over the brief run limit with few events repeated', () => {
    const runSamples = Math.ceil((2 * grading.CONFIG.clipping.briefMaxRunMs * RATE) / 1000);
    const src = overs(clipSummary(1, runSamples));
    expect(grading.clipSeverity(src)).toBe('repeated');
    expect(lettersBelow(grading.computeGrade(good()), grading.computeGrade(src))).toBeGreaterThanOrEqual(2);
    lockstep(src);
  });
});

describe('clipSeverity (#1868)', () => {
  it('reads none, brief, repeated and sustained from the clip summary', () => {
    expect(grading.clipSeverity(good({ clip: clipSummary(0, 0) }))).toBe('none');
    expect(grading.clipSeverity(overs(clipSummary(2, 3)))).toBe('brief');
    expect(grading.clipSeverity(overs(clipSummary(200, 3)))).toBe('repeated');
    expect(grading.clipSeverity(overs(clipSummary(1, 20 * RATE)))).toBe('sustained');
  });

  it('treats total clipped time at the sustained limit as sustained', () => {
    expect(grading.clipSeverity(overs(clipSummary(100, 24)))).toBe('sustained');
  });

  it('scales the brief event budget by the file length', () => {
    expect(grading.clipSeverity(overs(clipSummary(6, 3)))).toBe('repeated');
    expect(grading.clipSeverity(overs(clipSummary(6, 3, { durationSeconds: 2 * TEN_MINUTES })))).toBe('brief');
  });

  it('treats a run longer than the brief limit but shorter than sustained as repeated', () => {
    expect(grading.clipSeverity(overs(clipSummary(1, 24)))).toBe('repeated');
  });

  it('treats events with no measured duration as repeated', () => {
    expect(grading.clipSeverity(overs(clipSummary(1, 3, { durationSeconds: 0 })))).toBe('repeated');
  });

  it('falls back to the clipping flag when there is no clip summary', () => {
    expect(grading.clipSeverity(makeSrc({ clipping: true }))).toBe('sustained');
    expect(grading.clipSeverity(makeSrc())).toBe('none');
  });

  it('lets the clip summary win over the clipping flag', () => {
    expect(grading.clipSeverity(makeSrc({ clipping: true, clip: clipSummary(0, 0) }))).toBe('none');
  });
});

describe('two brief overs do not fail a good mix (#1868)', () => {
  const src = overs(clipSummary(2, 3, { times: [90, 465] }));

  it('grades the same letter and score as the mix without the overs', () => {
    expect(grading.computeGrade(good())).toBe('A');
    expect(grading.computeGrade(src)).toBe('A');
    expect(lettersBelow(grading.computeGrade(good()), grading.computeGrade(src))).toBeLessThanOrEqual(1);
    expect(grading.computeScore(src)).toBe(grading.computeScore(good()));
    lockstep(src);
  });

  it('takes neither a clipping nor a true peak deduction', () => {
    const ex = grading.explainGrade(src);
    expect(ex.clipping).toBe(false);
    expect(ex.ruleIds).toEqual([]);
    expect(ex.deductions).toEqual([]);
  });

  it('is not labeled a clipping recording', () => {
    expect(grading.analyzeRecordingType(src).type).not.toBe('clipping');
  });

  it('adds a brief overs recommendation carrying the event times', () => {
    const items = grading.computeRecommendationItems(src);
    const item = items.find((i) => i.id === 'brief_overs');
    expect(item.times).toEqual([90, 465]);
    expect(items.some((i) => i.id === 'clipping')).toBe(false);
    expect(grading.computeRecommendations(src)).toEqual(items.map((i) => i.text));
  });

  it('costs exactly one letter through the true peak rule when the brief letter setting is 1', () => {
    grading.setRubricOverrides({ 'clipping.briefTruePeakLetters': 1 });
    expect(grading.computeGrade(src)).toBe('B');
    expect(grading.explainGrade(src).ruleIds).toEqual(['true_peak']);
    lockstep(src);
  });
});

describe('brief over times (#1868)', () => {
  it('formats one, two and three event times as clock times', () => {
    expect(grading.clipTimesText([90])).toBe('1:30');
    expect(grading.clipTimesText([90, 465])).toBe('1:30 and 7:45');
    expect(grading.clipTimesText([90, 240, 465])).toBe('1:30, 4:00 and 7:45');
  });

  it('carries a single brief over time on its recommendation', () => {
    const item = grading.computeRecommendationItems(overs(clipSummary(1, 3, { times: [90] }))).find((i) => i.id === 'brief_overs');
    expect(item.times).toEqual([90]);
  });
});

describe('sustained clipping still fails (#1868)', () => {
  const src = overs(clipSummary(1, 20 * RATE));

  it('is an F with clipping as the only deduction', () => {
    expect(grading.computeGrade(src)).toBe('F');
    const ex = grading.explainGrade(src);
    expect(ex.clipping).toBe(true);
    expect(ex.ruleIds).toEqual(['clipping_sustained']);
    expect(ex.notMeasuredIds).toEqual([]);
    expect(grading.analyzeRecordingType(src).type).toBe('clipping');
    expect(grading.computeScore(src)).toBeLessThanOrEqual(55);
    lockstep(src);
  });

  it('leads the recommendations with the clipping item', () => {
    expect(grading.computeRecommendationItems(src)[0].id).toBe('clipping');
  });

  it('keeps a legacy source with the clipping flag and no summary at F', () => {
    const legacy = makeSrc({ clipping: true });
    expect(grading.computeGrade(legacy)).toBe('F');
    expect(grading.explainGrade(legacy).ruleIds).toEqual(['clipping_sustained']);
  });

  it('grades a live source by its clip summary instead of the flag', () => {
    const liveWindow = (runSamples) => makeSrc({ peak: 0, clipping: true, clip: clipSummary(1, runSamples, { durationSeconds: 5, times: [2] }) });
    expect(grading.clipSeverity(liveWindow(1))).toBe('brief');
    expect(grading.computeGrade(liveWindow(1))).not.toBe('F');
    expect(grading.clipSeverity(liveWindow(RATE / 1000))).toBe('sustained');
    expect(grading.computeGrade(liveWindow(RATE / 1000))).toBe('F');
  });
});

describe('repeated clipping is penalized hard (#1868)', () => {
  const src = overs(clipSummary(200, 3), { truePeakDbtp: -2 });

  it('drops two letters with clipping first', () => {
    expect(grading.computeGrade(src)).toBe('C');
    expect(lettersBelow(grading.computeGrade(good()), grading.computeGrade(src))).toBeGreaterThanOrEqual(2);
    const ex = grading.explainGrade(src);
    expect(ex.clipping).toBe(false);
    expect(ex.ruleIds).toEqual(['clipping_repeated']);
    expect(grading.analyzeRecordingType(src).type).toBe('clipping');
    lockstep(src);
  });

  it('runs the other rules after the clipping deduction', () => {
    const hot = overs(clipSummary(200, 3), { lufsIntegrated: -30 });
    expect(grading.computeGrade(hot)).toBe('F');
    expect(grading.explainGrade(hot).ruleIds).toEqual(['clipping_repeated', 'true_peak', 'lufs']);
    lockstep(hot);
  });

  it('costs 22 points of score', () => {
    expect(grading.computeScore(src)).toBe(78);
  });

  it('leads the recommendations with the clipping item', () => {
    expect(grading.computeRecommendationItems(src)[0].id).toBe('clipping');
  });
});

describe('near full scale peaks without overs are not clipping (#1868)', () => {
  const src = good({ peak: -0.3, truePeakDbtp: -0.2, clip: clipSummary(0, 0) });

  it('applies only the true peak rule', () => {
    expect(grading.clipSeverity(src)).toBe('none');
    expect(grading.analyzeRecordingType(src).type).not.toBe('clipping');
    expect(grading.computeGrade(src)).toBe('B');
    expect(grading.explainGrade(src).ruleIds).toEqual(['true_peak']);
    lockstep(src);
  });
});

describe('explainGrade rule ids (#1868)', () => {
  it('lists one id per deduction in order', () => {
    const src = makeSrc({ rms: -22, dynamicRange: 4, truePeakDbtp: 0, bands: { ...makeSrc().bands, mid: -8 } });
    const ex = grading.explainGrade(src);
    expect(ex.ruleIds).toEqual(['true_peak', 'rms', 'dynamic_range', 'band_imbalance']);
    expect(ex.ruleIds).toHaveLength(ex.deductions.length);
  });

  it('names the LUFS and symptom rules', () => {
    const src = makeSrc({ lufsIntegrated: -30, symptoms: [{ symptom: 'Muddy', excessDb: 8, minExcessDb: 6 }] });
    expect(grading.explainGrade(src).ruleIds).toEqual(['symptom', 'lufs']);
  });

  it('names the low gain rules', () => {
    const src = makeSrc({ peak: -20, rms: -40, dynamicRange: 2, bands: { ...makeSrc().bands, mid: -8 } });
    expect(grading.analyzeRecordingType(src).type).toBe('low_gain');
    expect(grading.explainGrade(src).ruleIds).toEqual(['dynamic_range', 'band_imbalance']);
  });

  it('lists a skipped dynamic range rule by id', () => {
    expect(grading.explainGrade(makeSrc({ dynamicRange: null })).notMeasuredIds).toEqual(['dynamic_range']);
    expect(grading.explainGrade(makeSrc()).notMeasuredIds).toEqual([]);
  });
});

describe('clipping config (#1868)', () => {
  it('repairs a brief run limit set above the sustained run limit', () => {
    const cfg = grading.configForProfile('casual', { 'clipping.briefMaxRunMs': 5 });
    expect(cfg.clipping.briefMaxRunMs).toBe(1);
    expect(cfg.clipping.sustainedRunMs).toBe(5);
  });

  it('is not shifted by the broadcast profile', () => {
    expect(grading.configForProfile('broadcast').clipping).toEqual(grading.configForProfile('casual').clipping);
  });
});

describe('recommendation items (#1868)', () => {
  it('keeps the existing text for each recommendation and gives each an id', () => {
    const src = makeSrc({ rms: -30, peak: -10, dynamicRange: 2, bands: { ...makeSrc().bands, subBass: -5 } });
    const items = grading.computeRecommendationItems(src);
    expect(items.map((i) => i.id)).toEqual(['too_quiet', 'compressed', 'sub_bass_hpf', 'band_cut']);
    expect(grading.computeRecommendations(src)).toEqual(items.map((i) => i.text));
  });

  it('ids the clean state', () => {
    expect(grading.computeRecommendationItems(makeSrc()).map((i) => i.id)).toEqual(['all_clear']);
  });
});
