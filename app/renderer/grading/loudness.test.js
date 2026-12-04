import { describe, it, expect, afterEach } from 'vitest';

const grading = require('../grading.js');
const { makeSrc } = require('./fixtures.js');

const EPSILON = 1e-9;
const LETTERS = ['A', 'B', 'C', 'D', 'F'];
const lettersDropped = (src) => LETTERS.indexOf(grading.computeGrade(src));
const recIds = (src) => grading.computeRecommendationItems(src).map((r) => r.id);
const recItem = (src, id) => grading.computeRecommendationItems(src).find((r) => r.id === id);

const quietSpeech = (over = {}) => makeSrc({
  contentType: 'speech',
  rms: -33,
  peak: -6.8,
  dynamicRange: 20,
  lufsIntegrated: -33.5,
  truePeakDbtp: -6.8,
  ...over,
});

afterEach(() => {
  grading.setRubricOverrides(null);
  grading.setGradingProfile('casual');
});

describe('loudness on a quiet clean low_gain recording (#1870)', () => {
  it('runs the loudness rule before the low_gain branch returns', () => {
    const src = quietSpeech();
    expect(grading.analyzeRecordingType(src).type).toBe('low_gain');
    const ex = grading.explainGrade(src);
    expect(ex.ruleIds).toContain('lufs');
    expect(ex.grade).toBe(grading.computeGrade(src));
  });

  it('grades lower than the same source at -18 LUFS', () => {
    const quiet = quietSpeech();
    const inBand = quietSpeech({ lufsIntegrated: -18 });
    expect(grading.analyzeRecordingType(inBand).type).toBe('low_gain');
    expect(LETTERS.indexOf(grading.computeGrade(quiet))).toBeGreaterThan(LETTERS.indexOf(grading.computeGrade(inBand)));
    expect(grading.computeScore(quiet)).toBeLessThan(grading.computeScore(inBand));
  });

  it('drops two letters at 13.5 LU under the band and scores within the C band', () => {
    const src = quietSpeech();
    expect(grading.computeGrade(src)).toBe('C');
    expect(grading.computeScore(src)).toBe(79);
  });

  it('reports the shortfall, a headroom bounded gain and the limiter flag', () => {
    const g = grading.loudnessGuidance(quietSpeech());
    expect(Math.abs(g.shortfallLu - 13.5)).toBeLessThanOrEqual(0.5);
    expect(g.suggestedGainDb).toBeLessThanOrEqual(5.8 + EPSILON);
    expect(g.suggestedGainDb).toBeCloseTo(5.8, 6);
    expect(g.headroomDb).toBeCloseTo(5.8, 6);
    expect(g.needsLimiter).toBe(true);
  });

  it('keeps the letters identical between computeGrade and explainGrade across low_gain sources', () => {
    const cases = [
      quietSpeech(),
      quietSpeech({ lufsIntegrated: -22 }),
      quietSpeech({ lufsIntegrated: -18 }),
      quietSpeech({ lufsIntegrated: null }),
      quietSpeech({ peak: -20, rms: -40, lufsIntegrated: -41, truePeakDbtp: -20 }),
      quietSpeech({ peak: -20, rms: -40, dynamicRange: 2, lufsIntegrated: -30, truePeakDbtp: -20 }),
    ];
    for (const src of cases) {
      expect(grading.analyzeRecordingType(src).type).toBe('low_gain');
      expect(grading.explainGrade(src).grade).toBe(grading.computeGrade(src));
    }
  });
});

describe('the low_gain note (#1870)', () => {
  it('is replaced when LUFS is measured under the band', () => {
    const ids = recIds(quietSpeech());
    expect(ids).not.toContain('low_gain');
    expect(ids).toContain('low_level');
  });

  it('stays when LUFS is not measured', () => {
    const ids = recIds(quietSpeech({ lufsIntegrated: null, truePeakDbtp: null }));
    expect(ids).toContain('low_gain');
    expect(ids).not.toContain('low_level');
  });

  it('stays when LUFS is measured inside the band', () => {
    expect(recIds(quietSpeech({ lufsIntegrated: -18 }))).toContain('low_gain');
  });

  it('changes the recording type note shown beside the label', () => {
    const replaced = grading.analyzeRecordingType(quietSpeech());
    const original = grading.analyzeRecordingType(quietSpeech({ lufsIntegrated: null }));
    expect(replaced.type).toBe('low_gain');
    expect(replaced.note).not.toBe(original.note);
    expect(recItem(quietSpeech(), 'low_level').text).toBe(replaced.note);
  });
});

describe('loudness tiers (#1870)', () => {
  it.each([
    [-22, 1],
    [-26, 2],
    [-12, 1],
    [-8, 2],
    [-25, 1],
    [-10, 1],
    [-18, 0],
  ])('LUFS %d drops %d letters', (lufs, drops) => {
    const src = makeSrc({ lufsIntegrated: lufs, truePeakDbtp: -12 });
    expect(lettersDropped(src)).toBe(drops);
    expect(grading.explainGrade(src).grade).toBe(grading.computeGrade(src));
  });

  it('marks the second tier with a different letter impact on the same lufs rule', () => {
    const one = grading.explainGrade(makeSrc({ lufsIntegrated: -22, truePeakDbtp: -12 }));
    const two = grading.explainGrade(makeSrc({ lufsIntegrated: -26, truePeakDbtp: -12 }));
    const d1 = one.deductions[one.ruleIds.indexOf('lufs')];
    const d2 = two.deductions[two.ruleIds.indexOf('lufs')];
    expect(d2.rule).toBe(d1.rule);
    expect(d2.target).toBe(d1.target);
    expect(d2.letterImpact).not.toBe(d1.letterImpact);
  });

  it('reads the tier edges from CONFIG', () => {
    const src = makeSrc({ lufsIntegrated: -26, truePeakDbtp: -12 });
    grading.setRubricOverrides({ 'lufs.quietEdge': -30 });
    expect(lettersDropped(src)).toBe(1);
  });
});

describe('dynamic_service loudness (#1870)', () => {
  const service = (over = {}) => makeSrc({ contentType: 'music', peak: -8, dynamicRange: 20, rms: -30, ...over });

  it('deducts one letter on integrated LUFS -22', () => {
    const src = service({ lufsIntegrated: -22, truePeakDbtp: -8 });
    expect(grading.analyzeRecordingType(src).type).toBe('dynamic_service');
    expect(grading.computeGrade(src)).toBe('B');
    expect(grading.computeScore(src)).toBe(89);
    expect(grading.explainGrade(src).ruleIds).toContain('lufs');
  });

  it('stays exempt without LUFS', () => {
    const src = service();
    expect(grading.analyzeRecordingType(src).type).toBe('dynamic_service');
    expect(grading.computeGrade(src)).toBe('A');
    expect(grading.computeScore(src)).toBe(99);
    expect(grading.explainGrade(src).ruleIds).toEqual([]);
  });
});

describe('multichannel files skip the level rules (#1870)', () => {
  it('takes no loudness deduction at -30 LUFS and discloses the skipped rule', () => {
    const src = makeSrc({ channelMode: 'multichannel', lufsIntegrated: -30, truePeakDbtp: -12 });
    const ex = grading.explainGrade(src);
    expect(grading.computeGrade(src)).toBe('A');
    expect(grading.computeScore(src)).toBe(99);
    expect(ex.grade).toBe('A');
    expect(ex.ruleIds).toEqual([]);
    expect(ex.notMeasuredIds).toContain('loudness');
    expect(ex.notMeasured).toHaveLength(ex.notMeasuredIds.length);
  });

  it('skips the RMS level rule when LUFS is not measured', () => {
    const src = makeSrc({ channelMode: 'multichannel', rms: -24 });
    expect(grading.computeGrade(src)).toBe('A');
    expect(grading.computeScore(src)).toBe(99);
    expect(grading.explainGrade(src).notMeasuredIds).toContain('loudness');
  });

  it('gives no loudness guidance', () => {
    const src = makeSrc({ channelMode: 'multichannel', lufsIntegrated: -30, truePeakDbtp: -12 });
    expect(grading.loudnessGuidance(src)).toBeNull();
    expect(recIds(src)).not.toContain('raise_level');
  });

  it('does not disclose the loudness skip for mono or stereo files', () => {
    for (const channelMode of ['mono', 'stereo', undefined]) {
      expect(grading.explainGrade(makeSrc({ channelMode })).notMeasuredIds).not.toContain('loudness');
    }
  });

  it('keeps the other rules running', () => {
    const src = makeSrc({ channelMode: 'multichannel', lufsIntegrated: -30, truePeakDbtp: -0.3, dynamicRange: 4 });
    const ex = grading.explainGrade(src);
    expect(ex.ruleIds).toEqual(['true_peak', 'dynamic_range']);
    expect(ex.grade).toBe('C');
    expect(grading.computeGrade(src)).toBe('C');
  });
});

describe('loudnessGuidance (#1870)', () => {
  it('suggests the full shortfall when headroom allows it', () => {
    const g = grading.loudnessGuidance(makeSrc({ lufsIntegrated: -24, truePeakDbtp: -12 }));
    expect(g.shortfallLu).toBeCloseTo(4, 6);
    expect(g.headroomDb).toBeCloseTo(11, 6);
    expect(g.suggestedGainDb).toBeCloseTo(4, 6);
    expect(g.needsLimiter).toBe(false);
  });

  it('never suggests a negative gain when true peak is already over the ceiling', () => {
    const g = grading.loudnessGuidance(makeSrc({ lufsIntegrated: -26, truePeakDbtp: -0.5 }));
    expect(g.headroomDb).toBeCloseTo(-0.5, 6);
    expect(g.suggestedGainDb).toBe(0);
    expect(g.needsLimiter).toBe(true);
  });

  it.each([
    ['in band', { lufsIntegrated: -18, truePeakDbtp: -12 }],
    ['above the band', { lufsIntegrated: -12, truePeakDbtp: -3 }],
    ['LUFS not measured', { lufsIntegrated: null, truePeakDbtp: -12 }],
    ['LUFS NaN', { lufsIntegrated: NaN, truePeakDbtp: -12 }],
    ['true peak not measured', { lufsIntegrated: -30, truePeakDbtp: null }],
    ['true peak missing', { lufsIntegrated: -30 }],
    ['silent file', { lufsIntegrated: -Infinity, truePeakDbtp: -Infinity }],
  ])('is null when %s', (_label, over) => {
    expect(grading.loudnessGuidance(makeSrc(over))).toBeNull();
  });

  it('follows the band floor and the true peak ceiling from CONFIG', () => {
    const src = makeSrc({ lufsIntegrated: -30, truePeakDbtp: -10 });
    grading.setRubricOverrides({ 'lufs.acceptableMin': -24, 'truePeak.ceiling': -2 });
    const g = grading.loudnessGuidance(src);
    expect(g.shortfallLu).toBeCloseTo(6, 6);
    expect(g.headroomDb).toBeCloseTo(8, 6);
    expect(g.suggestedGainDb).toBeCloseTo(6, 6);
    expect(g.needsLimiter).toBe(false);
  });

  it('follows the broadcast profile', () => {
    const src = makeSrc({ lufsIntegrated: -19, truePeakDbtp: -10 });
    expect(grading.loudnessGuidance(src)).toBeNull();
    grading.setGradingProfile('broadcast');
    const g = grading.loudnessGuidance(src);
    expect(g.shortfallLu).toBeCloseTo(1, 6);
    expect(g.headroomDb).toBeCloseTo(7, 6);
  });
});

describe('loudness recommendations (#1870)', () => {
  it('advises raising the level and adding a limiter when headroom is short', () => {
    const src = quietSpeech();
    const raise = recItem(src, 'raise_level');
    expect(raise.shortfallLu).toBeCloseTo(13.5, 6);
    expect(raise.suggestedGainDb).toBeCloseTo(5.8, 6);
    expect(recIds(src)).toContain('needs_limiter');
  });

  it('advises raising the level without a limiter when headroom is enough', () => {
    const src = makeSrc({ lufsIntegrated: -24, truePeakDbtp: -12 });
    const raise = recItem(src, 'raise_level');
    expect(raise.shortfallLu).toBeCloseTo(4, 6);
    expect(raise.suggestedGainDb).toBeCloseTo(4, 6);
    expect(recIds(src)).not.toContain('needs_limiter');
  });

  it('gives only the limiter advice when the suggested gain rounds to nothing', () => {
    const src = makeSrc({ lufsIntegrated: -26, truePeakDbtp: -1.2 });
    const ids = recIds(src);
    expect(ids).not.toContain('raise_level');
    expect(ids).toContain('needs_limiter');
  });

  it('gives no loudness advice in band, above the band, or without LUFS', () => {
    for (const over of [
      { lufsIntegrated: -18, truePeakDbtp: -12 },
      { lufsIntegrated: -12, truePeakDbtp: -3 },
      { lufsIntegrated: null, rms: -24 },
    ]) {
      const ids = recIds(makeSrc(over));
      expect(ids).not.toContain('raise_level');
      expect(ids).not.toContain('needs_limiter');
    }
  });

  it('exposes the advice items for a guidance object', () => {
    expect(grading.loudnessAdvice(null)).toEqual([]);
    const items = grading.loudnessAdvice(grading.loudnessGuidance(quietSpeech()));
    expect(items.map((i) => i.id)).toEqual(['raise_level', 'needs_limiter']);
  });
});

describe('level advice beside the loudness guidance (#1870 review)', () => {
  it('drops too_quiet when the raise level advice shows', () => {
    const ids = recIds(makeSrc({ rms: -28, lufsIntegrated: -26, truePeakDbtp: -12 }));
    expect(ids).toContain('raise_level');
    expect(ids).not.toContain('too_quiet');
  });

  it('drops too_quiet when only the limiter advice shows', () => {
    const ids = recIds(makeSrc({ rms: -28, lufsIntegrated: -26, truePeakDbtp: -1.2 }));
    expect(ids).toContain('needs_limiter');
    expect(ids).not.toContain('raise_level');
    expect(ids).not.toContain('too_quiet');
  });

  it('keeps too_quiet when LUFS is not measured', () => {
    expect(recIds(makeSrc({ rms: -28 }))).toContain('too_quiet');
  });

  it('keeps too_quiet when LUFS is measured but true peak is not', () => {
    expect(recIds(makeSrc({ rms: -28, lufsIntegrated: -26 }))).toContain('too_quiet');
  });

  it('keeps too_quiet when the guidance yields no advice items', () => {
    const src = makeSrc({ rms: -26, lufsIntegrated: -20.3, truePeakDbtp: -5 });
    expect(grading.loudnessGuidance(src)).not.toBeNull();
    expect(grading.loudnessAdvice(grading.loudnessGuidance(src))).toEqual([]);
    expect(lettersDropped(src)).toBeGreaterThan(0);
    expect(recIds(src)).toContain('too_quiet');
  });

  it('shows exactly one level advice item for quiet files', () => {
    const levelIds = ['raise_level', 'needs_limiter', 'too_quiet'];
    for (const over of [
      { rms: -26, lufsIntegrated: -20.3, truePeakDbtp: -5 },
      { rms: -28, lufsIntegrated: -26, truePeakDbtp: -1.2 },
      { rms: -28 },
    ]) {
      expect(recIds(makeSrc(over)).filter((id) => levelIds.includes(id))).toHaveLength(1);
    }
  });
});

describe('the dynamic_service note beside a loudness deduction (#1870 review)', () => {
  const service = (over = {}) => makeSrc({ contentType: 'music', peak: -8, dynamicRange: 20, rms: -30, ...over });

  it('is left out when LUFS is measured outside the band', () => {
    const src = service({ lufsIntegrated: -22, truePeakDbtp: -8 });
    expect(grading.analyzeRecordingType(src).type).toBe('dynamic_service');
    expect(recIds(src)).not.toContain('dynamic_service');
  });

  it('stays when LUFS is measured inside the band', () => {
    expect(recIds(service({ lufsIntegrated: -18, truePeakDbtp: -8 }))).toContain('dynamic_service');
  });

  it('stays when LUFS is not measured', () => {
    expect(recIds(service())).toContain('dynamic_service');
  });
});

describe('multichannel files get no level advice (#1870 review)', () => {
  it.each([
    ['too_quiet', { rms: -28 }],
    ['too_hot', { rms: -8, peak: -2 }],
    ['low_gain', { contentType: 'speech', rms: -33, peak: -6.8, dynamicRange: 20 }],
  ])('leaves out %s', (id, over) => {
    expect(recIds(makeSrc(over))).toContain(id);
    expect(recIds(makeSrc({ channelMode: 'multichannel', ...over }))).not.toContain(id);
  });

  it('leaves out the dynamic_service note', () => {
    const over = { contentType: 'music', peak: -8, dynamicRange: 20, rms: -30 };
    expect(recIds(makeSrc(over))).toContain('dynamic_service');
    const src = makeSrc({ channelMode: 'multichannel', ...over });
    expect(grading.analyzeRecordingType(src).type).toBe('dynamic_service');
    expect(recIds(src)).not.toContain('dynamic_service');
  });

  it('leaves out the low level note when LUFS is measured', () => {
    const ids = recIds(quietSpeech({ channelMode: 'multichannel' }));
    expect(ids).not.toContain('low_gain');
    expect(ids).not.toContain('low_level');
  });

  it('shares the level skipped check with the grade', () => {
    for (const channelMode of ['multichannel', 'stereo', 'mono', undefined]) {
      const src = makeSrc({ channelMode });
      expect(grading.levelGraded(src)).toBe(!grading.explainGrade(src).notMeasuredIds.includes('loudness'));
    }
  });
});

describe('the smallest raise level suggestion (#1870 review)', () => {
  it('reads the minimum suggested gain from CONFIG', () => {
    expect(grading.CONFIG.raiseLevel.minSuggestedGainDb).toBe(1);
    expect(recIds(quietSpeech())).toContain('raise_level');
    grading.setRubricOverrides({ 'raiseLevel.minSuggestedGainDb': 7 });
    expect(recIds(quietSpeech())).not.toContain('raise_level');
    expect(recIds(quietSpeech())).toContain('needs_limiter');
  });
});
