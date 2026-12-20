// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import * as meter from './record-meter';
import {
  cssPercent,
  dbLabel,
  dbToPercent,
  meterFillStyle,
  meterFrame,
  meterGradientStops,
  peakReadout,
  scaleTicks,
  CLIP_READOUT,
  METER_AMBER_DB,
  METER_HOT_READOUT_DB,
  METER_MAX_DB,
  METER_MIN_DB,
  METER_RED_DB,
  METER_SILENT_DB,
  METER_TICKS_DB,
  PEAK_HOLD_MS,
  SILENT_READOUT,
} from './record-meter';

const EPS = 1e-9;
const HALF_SCALE_DB = (METER_MIN_DB + METER_MAX_DB) / 2;

describe('dbToPercent', () => {
  it('is linear in dB from the bottom of the scale to 0 dB', () => {
    expect(dbToPercent(METER_MIN_DB)).toBeCloseTo(0);
    expect(dbToPercent(HALF_SCALE_DB)).toBeCloseTo(50);
    expect(dbToPercent(METER_MAX_DB)).toBeCloseTo(100);
    expect(dbToPercent(-12)).toBeCloseTo(75);
    expect(dbToPercent(-3)).toBeCloseTo(93.75);
  });

  it('pins levels under the scale to 0 and over 0 dB to 100', () => {
    expect(dbToPercent(METER_MIN_DB - 30)).toBe(0);
    expect(dbToPercent(6)).toBe(100);
  });

  it('reads silence (not a finite dB) as the bottom of the scale', () => {
    expect(dbToPercent(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(dbToPercent(Number.NaN)).toBe(0);
  });
});

describe('dbLabel', () => {
  it('writes negative values with a minus sign, never a hyphen or dash', () => {
    expect(dbLabel(-48)).toBe('−48');
    expect(dbLabel(-6.8)).toBe('−6.8');
    expect(dbLabel(-48)).not.toMatch(/[-–—]/);
  });

  it('writes zero and positive values without a sign', () => {
    expect(dbLabel(0)).toBe('0');
    expect(dbLabel(3)).toBe('3');
  });
});

describe('scaleTicks', () => {
  it('has one tick per ruler value at the same position the meter uses', () => {
    const ticks = scaleTicks();
    expect(ticks.map((t) => t.db)).toEqual([...METER_TICKS_DB]);
    for (const t of ticks) expect(Math.abs(t.percent - dbToPercent(t.db))).toBeLessThan(EPS);
  });

  it('runs from the bottom of the scale to 0 dB, which carries the unit', () => {
    const ticks = scaleTicks();
    expect(ticks[0].db).toBe(METER_MIN_DB);
    expect(ticks.at(-1)?.db).toBe(METER_MAX_DB);
    expect(ticks.at(-1)?.label).toBe(`${dbLabel(METER_MAX_DB)} dB`);
    expect(ticks[0].label).toBe(dbLabel(METER_MIN_DB));
  });

  it('aligns the first label to its line, the last to its line, the rest centered', () => {
    const ticks = scaleTicks();
    expect(ticks[0].align).toBe('start');
    expect(ticks.at(-1)?.align).toBe('end');
    expect(ticks.slice(1, -1).every((t) => t.align === 'center')).toBe(true);
  });

  it('marks the major gridlines at -24, -12 and 0 dB', () => {
    expect(scaleTicks().filter((t) => t.major).map((t) => t.db)).toEqual([-24, -12, 0]);
  });

  it('marks the ticks whose label gives way in a compact window (crowded near 0 dB)', () => {
    expect(scaleTicks().filter((t) => t.compactHidden).map((t) => t.db)).toEqual([-3]);
  });

  it('has no tick labels with a hyphen or dash', () => {
    for (const t of scaleTicks()) expect(t.label).not.toMatch(/[-–—]/);
  });
});

describe('meterGradientStops', () => {
  it('pins the colour changes to their dB positions', () => {
    expect(meterGradientStops()).toEqual({ amber: `${dbToPercent(METER_AMBER_DB)}%`, red: `${dbToPercent(METER_RED_DB)}%` });
    expect(meterGradientStops()).toEqual({ amber: '75%', red: '93.75%' });
  });
});

describe('meterFillStyle', () => {
  it('sizes the gradient to the full meter so colours stay on their dB', () => {
    expect(meterFillStyle(50)).toEqual({ width: '50%', backgroundSize: '200% 100%' });
    expect(meterFillStyle(100)).toEqual({ width: '100%', backgroundSize: '100% 100%' });
  });

  it('an empty meter has no fill and a full size gradient (no division by zero)', () => {
    expect(meterFillStyle(0)).toEqual({ width: '0%', backgroundSize: '100% 100%' });
  });

  it('rounds to two decimals so the style string reads back the same and an unchanged level skips its write', () => {
    expect(meterFillStyle(dbToPercent(-2))).toEqual({ width: '95.83%', backgroundSize: '104.35% 100%' });
  });
});

describe('cssPercent', () => {
  it('writes a meter position as a CSS percentage with at most two decimals', () => {
    expect(cssPercent(dbToPercent(-2))).toBe('95.83%');
    expect(cssPercent(12.5)).toBe('12.5%');
    expect(cssPercent(0)).toBe('0%');
  });
});

describe('peakReadout', () => {
  it('shows the peak with one decimal and a minus sign', () => {
    expect(peakReadout(-14.94, false)).toEqual({ text: '−14.9', state: 'normal' });
  });

  it('is hot above the hot readout threshold', () => {
    expect(peakReadout(METER_HOT_READOUT_DB + 0.4, false).state).toBe('hot');
    expect(peakReadout(METER_HOT_READOUT_DB - 0.1, false).state).toBe('normal');
  });

  it('reads CLIP at 0 dB or above, or when the input clips', () => {
    expect(peakReadout(0, false)).toEqual({ text: CLIP_READOUT, state: 'clip' });
    expect(peakReadout(2.5, false)).toEqual({ text: CLIP_READOUT, state: 'clip' });
    expect(peakReadout(-20, true)).toEqual({ text: CLIP_READOUT, state: 'clip' });
  });

  it('reads minus infinity for silence', () => {
    expect(peakReadout(null, false)).toEqual({ text: SILENT_READOUT, state: 'inf' });
    expect(peakReadout(Number.NEGATIVE_INFINITY, false)).toEqual({ text: SILENT_READOUT, state: 'inf' });
    expect(peakReadout(METER_SILENT_DB - 1, false)).toEqual({ text: SILENT_READOUT, state: 'inf' });
  });

  it('never shows a negative zero', () => {
    expect(peakReadout(-0.04, false)).toEqual({ text: '0.0', state: 'hot' });
  });
});

describe('meterFrame', () => {
  const NOW = 10_000;

  it('no level: an empty meter, no peak tick, no clip, minus infinity', () => {
    const f = meterFrame(undefined, null, NOW);
    expect(f).toEqual({ fill: 0, peak: null, clip: false, readout: { text: SILENT_READOUT, state: 'inf' }, hold: null });
  });

  it('fills to the RMS and puts the peak tick at the peak', () => {
    const f = meterFrame({ rms: -24, peak: -12, clipping: false }, null, NOW);
    expect(f.fill).toBeCloseTo(dbToPercent(-24));
    expect(f.peak).toBeCloseTo(dbToPercent(-12));
    expect(f.readout).toEqual(peakReadout(-12, false));
    expect(f.hold).toEqual({ db: -12, at: NOW, clipAt: null });
  });

  it('holds a higher peak while the hold lasts, then follows the new peak', () => {
    const held = meterFrame({ rms: -20, peak: -6, clipping: false }, null, NOW).hold;
    const during = meterFrame({ rms: -30, peak: -18, clipping: false }, held, NOW + PEAK_HOLD_MS - 1);
    expect(during.peak).toBeCloseTo(dbToPercent(-6));
    expect(during.readout).toEqual(peakReadout(-6, false));
    const after = meterFrame({ rms: -30, peak: -18, clipping: false }, during.hold, NOW + PEAK_HOLD_MS + 1);
    expect(after.peak).toBeCloseTo(dbToPercent(-18));
    expect(after.hold).toEqual({ db: -18, at: NOW + PEAK_HOLD_MS + 1, clipAt: null });
  });

  it('a new higher peak replaces the hold at once', () => {
    const held = meterFrame({ rms: -20, peak: -18, clipping: false }, null, NOW).hold;
    const f = meterFrame({ rms: -10, peak: -4, clipping: false }, held, NOW + 1);
    expect(f.hold).toEqual({ db: -4, at: NOW + 1, clipAt: null });
  });

  it('latches the clip flag and CLIP for the hold after the input clips', () => {
    const clipped = meterFrame({ rms: -2, peak: 1, clipping: true }, null, NOW);
    expect(clipped.clip).toBe(true);
    expect(clipped.readout.state).toBe('clip');
    const later = meterFrame({ rms: -30, peak: -20, clipping: false }, clipped.hold, NOW + PEAK_HOLD_MS - 1);
    expect(later.clip).toBe(true);
    expect(later.readout.state).toBe('clip');
    const cleared = meterFrame({ rms: -30, peak: -20, clipping: false }, later.hold, NOW + PEAK_HOLD_MS + 1);
    expect(cleared.clip).toBe(false);
    expect(cleared.readout).toEqual(peakReadout(-20, false));
  });

  it('a peak at 0 dB flags a clip even when the input does not report one', () => {
    expect(meterFrame({ rms: -3, peak: 0, clipping: false }, null, NOW).clip).toBe(true);
  });

  it('a clip reported without a finite peak still latches the flag and CLIP, with no peak tick', () => {
    const f = meterFrame({ rms: Number.NEGATIVE_INFINITY, peak: Number.NEGATIVE_INFINITY, clipping: true }, null, NOW);
    expect(f.clip).toBe(true);
    expect(f.peak).toBeNull();
    expect(f.readout).toEqual({ text: CLIP_READOUT, state: 'clip' });
    expect(f.hold?.clipAt).toBe(NOW);
    const later = meterFrame({ rms: -30, peak: -40, clipping: false }, f.hold, NOW + 1);
    expect(later.clip).toBe(true);
    expect(later.peak).toBeCloseTo(dbToPercent(-40));
  });

  it('keeps the clip flag for the full hold after the clip even when the older peak hold runs out first', () => {
    const held = meterFrame({ rms: -20, peak: -6, clipping: false }, null, NOW).hold;
    const clipAt = NOW + 1000;
    const clipped = meterFrame({ rms: -30, peak: Number.NEGATIVE_INFINITY, clipping: true }, held, clipAt);
    expect(clipped.clip).toBe(true);
    const quiet = { rms: Number.NEGATIVE_INFINITY, peak: Number.NEGATIVE_INFINITY, clipping: false };
    // The -6 dB hold from NOW has run out; the clip from clipAt has not.
    const peakGone = meterFrame(quiet, clipped.hold, NOW + PEAK_HOLD_MS + 100);
    expect(peakGone.peak).toBeNull();
    expect(peakGone.clip).toBe(true);
    const stillLatched = meterFrame(quiet, peakGone.hold, clipAt + PEAK_HOLD_MS - 1);
    expect(stillLatched.clip).toBe(true);
    expect(stillLatched.readout.state).toBe('clip');
    const cleared = meterFrame(quiet, stillLatched.hold, clipAt + PEAK_HOLD_MS + 1);
    expect(cleared.clip).toBe(false);
    expect(cleared.readout.state).toBe('inf');
    expect(cleared.hold).toBeNull();
  });

  it('a silent input keeps no peak tick', () => {
    const f = meterFrame({ rms: Number.NEGATIVE_INFINITY, peak: Number.NEGATIVE_INFINITY, clipping: false }, null, NOW);
    expect(f.peak).toBeNull();
    expect(f.readout.state).toBe('inf');
    expect(f.hold).toBeNull();
  });
});

describe('copy rules', () => {
  it('no exported string in record-meter.ts has a hyphen or dash', () => {
    const strings = (Object.values(meter) as unknown[]).filter((v): v is string => typeof v === 'string');
    expect(strings.length).toBeGreaterThan(1);
    for (const s of strings) expect(s).not.toMatch(/[-–—]/);
  });
});
