// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import {
  extractTickListenFeatures,
  integratedLoudnessDb,
  loudnessRangeDb,
} from '@sound-buddy/audio-engine/dist/analyze/listen-features.js';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import type { SoundcheckPassMeasurement } from '@sound-buddy/audio-engine/dist/soundcheck/index.js';
import {
  ambientFrom,
  createPassCollector,
  passesAgree,
  passTickFrom,
  usablePoints,
  type PassEngine,
  type PassMeasurement,
  type PassTick,
} from './measurement-pass';

const engine: PassEngine = {
  gridFreqs: GRID_FREQS,
  extractTickListenFeatures,
  integratedLoudnessDb,
  loudnessRangeDb,
};

const START = 1_800_000_000; // epoch seconds, as stream.py's time.time() reports
const INTERVAL = 0.1;
const POINTS = GRID_FREQS.length;
const flat = (db: number) => Array.from({ length: POINTS }, () => db);
const tilted = (db: number) => Array.from({ length: POINTS }, (_, i) => db - i * 0.5);

function tick(offsetSec: number, over: Partial<PassTick> = {}): PassTick {
  return { ts: START + offsetSec, rms: -30, peak: -18, clipping: false, curve: flat(-50), ...over };
}

/** Ticks every 100 ms at offsets 0.1 .. seconds, each shaped by `shape`. */
function ticksFor(seconds: number, shape: (i: number) => Partial<PassTick> = () => ({})): PassTick[] {
  const count = Math.round(seconds / INTERVAL);
  return Array.from({ length: count }, (_, i) => tick((i + 1) * INTERVAL, shape(i)));
}

function measure(ticks: readonly PassTick[], endSec: number, ambient = ambientFrom([])): PassMeasurement {
  const collector = createPassCollector({ guardMs: 400, minTicks: 20 }, engine);
  collector.startPass({ channel: 7, ts: START, ambient });
  ticks.forEach((t) => collector.addTick(t));
  return collector.endPass(START + endSec);
}

function expectCurve(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((db, i) => expect(Math.abs(db - expected[i])).toBeLessThan(0.1));
}

describe('createPassCollector', () => {
  it('reproduces a steady tilted curve and level', () => {
    const pass = measure(ticksFor(5, () => ({ curve: tilted(-40) })), 5);

    expectCurve(pass.room.curveDb, tilted(-40));
    expect(pass.room.rmsDbfs).toBeCloseTo(-30, 6);
    expect(pass.room.peakDbfs).toBe(-18);
    expect(pass).toMatchObject({ valid: true, invalidReason: null, clipping: false, clockDomain: 'independent' });
  });

  it('averages curve and rms as power, not as dB', () => {
    // Equal counts of 0 dB and -20 dB relative: 10*log10((1 + 0.01) / 2) = -2.967 dB.
    const kept = ticksFor(5, (i) => (i % 2 ? { rms: -20, curve: tilted(-40) } : { rms: -40, curve: tilted(-60) }))
      .filter((t) => t.ts > START + 0.45);
    const even = kept.length % 2 ? kept.slice(1) : kept;
    const pass = measure(even, 5);

    expectCurve(pass.room.curveDb, tilted(-42.967));
    expect(pass.room.rmsDbfs).toBeCloseTo(-22.967, 2);
  });

  it('is assignable to the T0-CON pass type and fills its fields', () => {
    const pass: SoundcheckPassMeasurement = measure(ticksFor(5), 5);

    expect(pass.channel).toBe(7);
    expect(pass.freqs).toEqual(GRID_FREQS);
    expect(pass.durationSec).toBeCloseTo(4.6, 5);
    expect(pass.dry).toBeNull();
    expect(pass.noiseCurveDb).toBeNull();
  });

  it('carries the ambient curve on the pass', () => {
    expect(measure(ticksFor(5), 5, ambientFrom([tick(0, { curve: flat(-80) })])).noiseCurveDb?.[0]).toBeCloseTo(-80, 6);
  });

  it('drops ticks before the guard ends, including their peak and clipping', () => {
    const loud = { rms: 0, peak: 0, clipping: true, curve: flat(0) };
    const pass = measure(ticksFor(5, (i) => ((i + 1) * INTERVAL < 0.35 ? loud : {})), 5);

    expect(pass.clipping).toBe(false);
    expect(pass.room.peakDbfs).toBe(-18);
    expectCurve(pass.room.curveDb, flat(-50));
  });

  it('keeps a tick that lands exactly on the guard and drops one just before it', () => {
    const body = ticksFor(5).filter((t) => t.ts > START + 0.45);
    const base = measure(body, 5).tickCount;

    expect(measure([tick(0.4), ...body], 5).tickCount).toBe(base + 1);
    expect(measure([tick(0.39), ...body], 5).tickCount).toBe(base);
  });

  it('ignores ticks after the pass end and outside any pass', () => {
    const collector = createPassCollector({ guardMs: 400, minTicks: 20 }, engine);
    collector.addTick(tick(1, { clipping: true }));
    collector.startPass({ channel: 1, ts: START, ambient: null });
    ticksFor(6, (i) => ({ clipping: (i + 1) * INTERVAL > 5.05 })).forEach((t) => collector.addTick(t));

    expect(collector.endPass(START + 5).clipping).toBe(false);
  });

  it('flags clipping and takes the highest peak when one kept tick clips', () => {
    const pass = measure(ticksFor(5, (i) => (i === 20 ? { clipping: true, peak: -0.1 } : {})), 5);

    expect(pass.clipping).toBe(true);
    expect(pass.room.peakDbfs).toBe(-0.1);
  });

  it('marks a pass with a gap over 1 s between ticks invalid', () => {
    const pass = measure(ticksFor(6).filter((t) => t.ts < START + 2.05 || t.ts > START + 3.15), 6);

    expect(pass).toMatchObject({ valid: false, invalidReason: 'tick-gap' });
  });

  it('accepts a gap of exactly 1 s', () => {
    const pass = measure(ticksFor(6).filter((t) => t.ts < START + 2.05 || t.ts > START + 2.95), 6);

    expect(pass.valid).toBe(true);
  });

  it.each([
    ['starts late', (t: PassTick) => t.ts > START + 2],
    ['stops early', (t: PassTick) => t.ts < START + 4],
  ])('marks a pass invalid when the stream %s', (_name, keep) => {
    expect(measure(ticksFor(6).filter(keep), 6)).toMatchObject({ valid: false, invalidReason: 'tick-gap' });
  });

  it('needs minTicks kept ticks', () => {
    const body = Array.from({ length: 20 }, (_, i) => tick(0.5 + i * INTERVAL));

    expect(measure(body, 2.5)).toMatchObject({ valid: true, tickCount: 20 });
    expect(measure(body.slice(0, 19), 2.5)).toMatchObject({
      valid: false,
      invalidReason: 'too-few-ticks',
      tickCount: 19,
    });
  });

  it('returns an invalid silent pass when no tick arrived', () => {
    const pass = measure([], 0.2);

    expect(pass).toMatchObject({ valid: false, invalidReason: 'too-few-ticks', tickCount: 0, durationSec: 0 });
    expect(pass.room.rmsDbfs).toBe(-Infinity);
    expect(pass.room.loudnessDb).toBeNull();
  });

  it('never calls a pass without ticks valid, even with minTicks 0', () => {
    const collector = createPassCollector({ guardMs: 400, minTicks: 0 }, engine);
    collector.startPass({ channel: 1, ts: START, ambient: null });

    expect(collector.endPass(START + 1)).toMatchObject({ valid: false, invalidReason: 'too-few-ticks' });
  });

  it('starts each pass empty', () => {
    const collector = createPassCollector({ guardMs: 400, minTicks: 20 }, engine);
    collector.startPass({ channel: 1, ts: START, ambient: null });
    ticksFor(3, () => ({ clipping: true })).forEach((t) => collector.addTick(t));
    collector.startPass({ channel: 2, ts: START, ambient: null });
    ticksFor(3).forEach((t) => collector.addTick(t));

    expect(collector.endPass(START + 3)).toMatchObject({ channel: 2, clipping: false });
  });

  it('refuses to end a pass that was never started, or was already ended', () => {
    const collector = createPassCollector({ guardMs: 400, minTicks: 20 }, engine);
    expect(() => collector.endPass(START)).toThrow(/startPass/);
    collector.startPass({ channel: 1, ts: START, ambient: null });
    collector.endPass(START + 1);
    expect(() => collector.endPass(START + 1)).toThrow(/startPass/);
  });

  it('measures loudness, level percentiles and listen features over the pass', () => {
    // Alternating whole seconds of -20 and -30 dBFS.
    const pass = measure(ticksFor(8.4, (i) => (Math.floor(((i + 1) * INTERVAL - 0.4 + 1e-6)) % 2 ? { rms: -30 } : { rms: -20 })), 8.4);

    expect(pass.room.loudnessDb).toBeCloseTo(-22.6, 0);
    expect(pass.room.levels.p10Dbfs).toBeCloseTo(-30, 6);
    expect(pass.room.levels.p90Dbfs).toBeCloseTo(-20, 6);
    expect(pass.room.levels.p99Dbfs).toBeCloseTo(-20, 6);
    expect(pass.room.features.crestDb).toBeCloseTo(-18 - pass.room.rmsDbfs, 6);
    expect(pass.room.features.plrDb).toBeCloseTo(-18 - (pass.room.loudnessDb as number), 6);
    expect(pass.room.features.lraDb).toBeGreaterThan(0.5);
    expect(pass.room.features.spectralFlatness).toBeCloseTo(1, 6);
  });

  it('does not let a partial last second weigh as much as a full one', () => {
    // Four full seconds at -30 dBFS, then one -20 dBFS tick on the pass end.
    const pass = measure(ticksFor(4.4, (i) => (i === 43 ? { rms: -20 } : {})), 4.4);

    expect(pass.room.loudnessDb).toBeCloseTo(-29.2, 1);
  });

  it('measures loudness when the kept span is shorter than one block', () => {
    const body = Array.from({ length: 20 }, (_, i) => tick(0.42 + i * 0.02));

    expect(measure(body, 0.9).room.loudnessDb).toBeCloseTo(-30, 6);
  });

  it('interpolates the median level', () => {
    const body = Array.from({ length: 20 }, (_, i) => tick(0.5 + i * INTERVAL, { rms: -40 + i }));
    expect(measure(body, 2.5).room.levels.p50Dbfs).toBeCloseTo(-30.5, 6);
  });

  it('reports no loudness when the pass is below the gate', () => {
    const pass = measure(ticksFor(5, () => ({ rms: -90, peak: -80 })), 5);

    expect(pass.valid).toBe(true);
    expect(pass.room.loudnessDb).toBeNull();
    expect(pass.room.features.plrDb).toBeNull();
  });
});

describe('ambientFrom', () => {
  it('power-averages the ticks', () => {
    const ambient = ambientFrom([tick(0, { rms: -60, curve: flat(-70) }), tick(0.1, { rms: -80, curve: flat(-90) })]);

    expectCurve(ambient?.curveDb ?? [], flat(-72.967));
    expect(ambient?.rmsDbfs).toBeCloseTo(-62.967, 2);
    expect(ambient?.tickCount).toBe(2);
  });

  it('returns null without ticks', () => {
    expect(ambientFrom([])).toBeNull();
  });
});

describe('usablePoints', () => {
  it('keeps only points at least the margin above ambient', () => {
    const curve = flat(-50);
    curve[0] = -60; // exactly 10 dB above
    curve[1] = -60.5; // 9.5 dB above
    const pass = measure(ticksFor(5, () => ({ curve })), 5);
    const usable = usablePoints(pass, { curveDb: flat(-70), rmsDbfs: -60, tickCount: 30 }, 10);

    expect(usable.slice(0, 3)).toEqual([true, false, true]);
    expect(usable).toHaveLength(POINTS);
  });
});

describe('passesAgree', () => {
  const passAt = (over: Partial<PassTick>) => measure(ticksFor(5, () => over), 5);
  const base = passAt({});

  it.each([
    ['rms 1.0 dB apart', { rms: -29 }, true],
    ['rms 1.1 dB apart', { rms: -28.9 }, false],
    ['rms 1.1 dB apart the other way', { rms: -31.1 }, false],
    ['curves 1.5 dB apart', { curve: flat(-48.5) }, true],
    ['curves 1.6 dB apart', { curve: flat(-51.6) }, false],
  ])('%s', (_name, over, expected) => {
    expect(passesAgree(base, passAt(over))).toBe(expected);
  });

  it('uses the RMS of the curve difference, so one far point can still agree', () => {
    const curve = flat(-50);
    curve[10] = -44; // 6 / sqrt(48) = 0.87 dB
    expect(passesAgree(base, passAt({ curve }))).toBe(true);
  });

  it('never agrees with an invalid pass', () => {
    const invalid = measure(ticksFor(1), 1);
    expect(passesAgree(base, invalid)).toBe(false);
    expect(passesAgree(invalid, base)).toBe(false);
  });
});

describe('passTickFrom', () => {
  const channel = { index: 0, name: 'Ch 1', rms: -30, peak: -18, clipping: true, curve: flat(-50) };
  const line = { type: 'meter', ts: START, channels: [channel] };

  it('reads the mic strip from a meter line', () => {
    const warn = vi.fn();

    expect(passTickFrom(line, warn)).toEqual({ ts: START, rms: -30, peak: -18, clipping: true, curve: flat(-50) });
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips lines that are not meter ticks without a warning', () => {
    const warn = vi.fn();

    expect(passTickFrom({ ...line, type: 'window' }, warn)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['no channels', { type: 'meter', ts: START }, 'channels'],
    ['an empty channel list', { ...line, channels: [] }, 'channels'],
    ['no time', { ...line, ts: undefined }, 'ts'],
    ['no level', { ...line, channels: [{ ...channel, rms: null }] }, 'rms'],
    ['a bad peak', { ...line, channels: [{ ...channel, peak: 'loud' }] }, 'peak'],
    ['no curve', { ...line, channels: [{ ...channel, curve: undefined }] }, 'curve'],
    ['a short curve', { ...line, channels: [{ ...channel, curve: [-50] }] }, 'curve'],
    ['a curve with a hole', { ...line, channels: [{ ...channel, curve: [null, ...flat(-50).slice(1)] }] }, 'curve'],
  ])('drops a meter tick with %s and warns once, naming only the field', (_name, bad, field) => {
    const warn = vi.fn();

    expect(passTickFrom(bad, warn)).toBeNull();
    expect(warn.mock.calls).toEqual([[`measurement tick dropped: missing or invalid "${field}"`]]);
  });
});
