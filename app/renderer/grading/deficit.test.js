import { describe, it, expect, afterEach, vi } from 'vitest';

const grading = require('../grading.js');
const { makeSrc, flatBands } = require('./fixtures.js');

afterEach(() => {
  vi.restoreAllMocks();
  grading.setRubricOverrides({});
  grading.setGradingProfile('casual');
});

const GRID = Array.from({ length: 48 }, (_, i) => 20 * Math.pow(1000, i / 47));
const FLAT = GRID.map(() => 0);
const LEVEL = -40;

const near = (hz) => GRID.reduce((best, f, i) => (Math.abs(Math.log2(f / hz)) < Math.abs(Math.log2(GRID[best] / hz)) ? i : best), 0);

function srcWith(curveDb, opts = {}) {
  return makeSrc({
    curve: { freqs: GRID, db: curveDb },
    baseline: {
      label: 'Target',
      bandTargets: { subBass: 0, bass: 0, lowMid: 0, mid: 0, highMid: 0, presence: 0, brilliance: 0 },
      freqs: GRID,
      dbOffsets: opts.dbOffsets || FLAT,
    },
    ...opts.over,
  });
}

function hole(centerHz, depthDb = -24, halfWidthPoints = 0) {
  const c = near(centerHz);
  return GRID.map((_, i) => LEVEL + (Math.abs(i - c) <= halfWidthPoints ? depthDb : 0));
}

const deficits = (src) => grading.computeRecommendationItems(src).filter((i) => i.id === 'band_deficit');

describe('CONFIG.bandBalance.bodyDeficitDb (#1869)', () => {
  it('defaults to -6 dB and is not shifted by the broadcast strictness profile', () => {
    expect(grading.CONFIG.bandBalance.bodyDeficitDb).toBe(-6);
    expect(grading.configForProfile('broadcast').bandBalance.bodyDeficitDb).toBe(-6);
    expect(grading.rubricDefaults('casual')['bandBalance.bodyDeficitDb']).toBe(-6);
  });
});

describe('band_deficit advice (#1869)', () => {
  it('is absent without a curve, without baseline offsets, or on a grid mismatch', () => {
    const deep = hole(150);
    expect(deficits(makeSrc({ baseline: { label: 'T', bandTargets: {}, freqs: GRID, dbOffsets: FLAT } }))).toEqual([]);
    expect(deficits(makeSrc({ curve: { freqs: GRID, db: deep }, baseline: { label: 'T', bandTargets: {} } }))).toEqual([]);
    expect(deficits(makeSrc({ curve: { freqs: GRID, db: deep }, baseline: null }))).toEqual([]);
    expect(deficits(srcWith(deep, { dbOffsets: FLAT.slice(1) }))).toEqual([]);
    expect(deficits(makeSrc({ curve: { freqs: GRID.slice(1), db: deep.slice(1) }, baseline: { label: 'T', bandTargets: {}, freqs: GRID, dbOffsets: FLAT } }))).toEqual([]);
  });

  it('logs one debug line naming #1869 and the lengths when the grids do not match', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    deficits(srcWith(hole(150), { dbOffsets: FLAT.slice(1) }));
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0].join(' ')).toMatch(/#1869.*48.*47/);
    debug.mockClear();
    deficits(srcWith(hole(150)));
    expect(debug).not.toHaveBeenCalled();
  });

  it('is absent when the curve matches the target', () => {
    expect(deficits(srcWith(GRID.map(() => LEVEL)))).toEqual([]);
  });

  it('reports one item with band and a friendly frequency for a deep hole', () => {
    const d = deficits(srcWith(hole(150)));
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('bass');
    expect(d[0].hz).toBe(150);
  });

  it('names the low mids for a hole around 300 Hz', () => {
    const d = deficits(srcWith(hole(330)));
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('lowMid');
    expect(d[0].hz).toBe(300);
  });

  it('reads the deviation from the target shape, not from flat', () => {
    const offsets = GRID.map((f) => -10 * Math.log10(f));
    const onShape = offsets.map((v) => v + LEVEL);
    expect(deficits(srcWith(onShape, { dbOffsets: offsets }))).toEqual([]);
    expect(deficits(srcWith(GRID.map(() => LEVEL), { dbOffsets: offsets }))).toHaveLength(1);
  });

  it('fires at the threshold and not just above it, after smoothing over three points', () => {
    // One point at depth d reads d - d/48 after mean removal and each neighbour -d/48,
    // so the three point mean is d * 15/48.
    const SMOOTHED_PER_DEPTH = 15 / GRID.length;
    const atThreshold = grading.CONFIG.bandBalance.bodyDeficitDb / SMOOTHED_PER_DEPTH;
    const fires = hole(1000, atThreshold, 0);
    const misses = hole(1000, atThreshold + 0.3, 0);
    expect(deficits(srcWith(fires))).toHaveLength(1);
    expect(deficits(srcWith(misses))).toEqual([]);
  });

  it('ignores holes below 100 Hz and above 8 kHz', () => {
    expect(deficits(srcWith(hole(30, -20, 1)))).toEqual([]);
    expect(deficits(srcWith(hole(60, -20, 1)))).toEqual([]);
    expect(deficits(srcWith(hole(14000, -20, 1)))).toEqual([]);
  });

  it('does not smooth in points outside the window', () => {
    const db = GRID.map((f) => LEVEL + (f < 100 ? -40 : 0));
    expect(deficits(srcWith(db))).toEqual([]);
  });

  it('takes the band from the friendly frequency it shows', () => {
    const d = deficits(srcWith(hole(243)));
    expect(d).toHaveLength(1);
    expect(d[0].hz).toBe(250);
    expect(d[0].band).toBe('lowMid');
  });

  it('skips non finite curve points', () => {
    const db = hole(200);
    db[0] = -Infinity;
    db[47] = Number.NaN;
    const d = deficits(srcWith(db));
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('bass');
  });

  it('is absent when no curve point is finite', () => {
    expect(deficits(srcWith(GRID.map(() => -Infinity)))).toEqual([]);
  });

  it('smooths with the neighbours that exist at the edge of a short grid', () => {
    const freqs = [100, 1000, 5000];
    const src = makeSrc({
      curve: { freqs, db: [-80, -30, -30] },
      baseline: { label: 'T', bandTargets: {}, freqs, dbOffsets: [0, 0, 0] },
    });
    const d = deficits(src);
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('bass');
    expect(d[0].hz).toBe(100);
  });

  it('rounds to the friendly frequency set in the kHz range', () => {
    const d = deficits(srcWith(hole(2500)));
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('highMid');
    expect(d[0].hz).toBe(2500);
  });

  it('follows a rubric override of the threshold', () => {
    grading.setRubricOverrides({ 'bandBalance.bodyDeficitDb': -20 });
    expect(deficits(srcWith(hole(150)))).toEqual([]);
  });

  it('never changes the grade, the score or the deductions', () => {
    const withHole = srcWith(hole(150, -20));
    const without = srcWith(GRID.map(() => LEVEL));
    expect(deficits(withHole)).toHaveLength(1);
    expect(grading.computeGrade(withHole)).toBe(grading.computeGrade(without));
    expect(grading.computeScore(withHole)).toBe(grading.computeScore(without));
    expect(grading.explainGrade(withHole)).toEqual(grading.explainGrade(without));
  });
});

describe('band_deficit beside other recommendations (#1869)', () => {
  const muddy = { symptom: 'Muddy', excessDb: 8, minExcessDb: 6, instruction: 'Cut 250 Hz' };
  const ids = (src) => grading.computeRecommendationItems(src).map((i) => i.id);

  it('comes after lacks_air and the symptom', () => {
    const src = srcWith(hole(150), { over: { bands: { ...flatBands(), brilliance: -60 }, symptoms: [muddy] } });
    const order = ids(src);
    expect(order).toContain('band_deficit');
    expect(order.indexOf('band_deficit')).toBeGreaterThan(order.indexOf('lacks_air'));
    expect(order.indexOf('band_deficit')).toBeGreaterThan(order.indexOf('symptom'));
  });

  it('never pushes the symptom off a full list', () => {
    const src = srcWith(hole(150), {
      over: { rms: -5, dynamicRange: 2, bands: { ...flatBands(), subBass: 0 }, symptoms: [muddy] },
    });
    const order = ids(src);
    expect(order).toContain('symptom');
    expect(order).not.toContain('band_deficit');
  });

  it('gives way to lacks_air when the deepest point is in the highs', () => {
    const lowPassed = GRID.map((f) => LEVEL - 10 * Math.log10(f) - 10 * Math.log10(1 + Math.pow(f / 10000, 8)));
    const quietHighs = srcWith(lowPassed, { over: { bands: { ...flatBands(), brilliance: -60 } } });
    const order = ids(quietHighs);
    expect(order).toContain('lacks_air');
    expect(order).not.toContain('band_deficit');
    const d = deficits(srcWith(lowPassed));
    expect(d).toHaveLength(1);
    expect(d[0].band).toBe('brilliance');
  });
});
