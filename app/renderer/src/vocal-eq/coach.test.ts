// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import { vocalTarget, bandResponseDb } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { ConsoleStripDetailDto, VocalProfileRecord } from '../../../electron/ipc/api';
import {
  analyzeVocal,
  consoleEqToChannelEq,
  coachConsoleEq,
  formatHz,
  moveLines,
  profileFromOutcome,
  MIN_VOICED_FRAMES,
  NOT_ENOUGH_VOICE_COPY,
  type CoachOutcomeOk,
} from './coach';

const target = vocalTarget();
const bell = (hz: number, db: number) => (f: number) => db * Math.exp(-0.5 * Math.pow(Math.log2(f / hz) / 0.15, 2));
const frame = (extra: (f: number) => number = () => 0, level = -30) =>
  GRID_FREQS.map((f: number, i: number) => level + target.dbOffsets[i] + extra(f));
const frames = (n: number, extra?: (f: number) => number) => Array.from({ length: n }, () => frame(extra));

const NO_INPUTS = { profile: null, currentEq: null, captureIsPostEq: false };

function ok(outcome: ReturnType<typeof analyzeVocal>): CoachOutcomeOk {
  if (outcome.kind !== 'ok') throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome;
}

describe('analyzeVocal', () => {
  it('asks for more singing when too few frames were voiced', () => {
    const out = analyzeVocal([...frames(MIN_VOICED_FRAMES - 1), frame(() => 0, -120)], NO_INPUTS);
    expect(out).toEqual({ kind: 'not-enough-voice', voicedFrames: MIN_VOICED_FRAMES - 1, totalFrames: MIN_VOICED_FRAMES });
  });

  it('suggests a cut for a resonance and labels it from the persistent-peak scan', () => {
    const out = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, bell(3000, 7)), NO_INPUTS));
    const cut = out.suggestion.bands.find((b) => b.gainDb < 0)!;
    expect(Math.abs(Math.log2(cut.freqHz / 3000))).toBeLessThan(1 / 3);
    expect(cut.reason).toBe('resonance');
    expect(out.voicedShare).toBe(1);
    expect(out.drift).toBeNull();
    // rounded for the console: 0.5 dB gain steps
    expect(Number.isInteger(cut.gainDb * 2)).toBe(true);
  });

  it('backs a known post-EQ curve out before saving the raw spectrum', () => {
    const currentEq = { hpf: null, bands: [{ type: 'peq' as const, freqHz: 1000, gainDb: 5, q: 2 }] };
    const out = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, (f) => bandResponseDb(currentEq.bands[0], f)), {
      profile: null, currentEq, captureIsPostEq: true,
    }));
    expect(out.suggestion.mode).toBe('absolute');
    const clean = ok(analyzeVocal(frames(MIN_VOICED_FRAMES), NO_INPUTS));
    out.rawDb.forEach((v, i) => expect(Math.abs(v - clean.rawDb[i])).toBeLessThan(1e-6));
  });

  it('with a saved profile, keeps its approved EQ and flags only the drift', () => {
    const base = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, bell(3000, 7)), NO_INPUTS));
    const profile = profileFromOutcome(base, { id: 'p1', name: 'Sarah', mic: 'SM58', now: '2026-12-20T10:00:00.000Z' });

    const same = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, bell(3000, 7)), { profile, currentEq: null, captureIsPostEq: false }));
    expect(same.drift!.changed).toBe(false);
    expect(same.suggestion.bands.every((b) => b.reason === 'saved')).toBe(true);
    expect(same.suggestion.lowFundamentalHz).toBe(profile.lowFundamentalHz);

    const changed = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, (f) => bell(3000, 7)(f) + (f > 150 && f < 700 ? 8 : 0)), { profile, currentEq: null, captureIsPostEq: false }));
    expect(changed.drift!.changed).toBe(true);
    expect(changed.suggestion.bands.some((b) => b.reason !== 'saved')).toBe(true);
  });
});

describe('profileFromOutcome', () => {
  it('stores the raw sound, the suggested EQ without reasons, and the singer labels', () => {
    const out = ok(analyzeVocal(frames(MIN_VOICED_FRAMES, bell(3000, 7)), NO_INPUTS));
    const p: VocalProfileRecord = profileFromOutcome(out, { id: 'p1', name: ' Sarah ', mic: 'SM58', now: '2026-12-20T10:00:00.000Z' });
    expect(p).toMatchObject({ version: 1, id: 'p1', name: 'Sarah', mic: 'SM58', createdAt: '2026-12-20T10:00:00.000Z' });
    expect(p.freqs).toHaveLength(GRID_FREQS.length);
    expect(p.approvedEq!.hpf).toEqual(out.suggestion.hpf);
    expect(p.approvedEq!.bands[0]).not.toHaveProperty('reason');
    expect(p.approvedEq!.bands).toHaveLength(out.suggestion.bands.length);
  });
});

describe('consoleEqToChannelEq', () => {
  const detail = (over: Partial<ConsoleStripDetailDto> = {}): ConsoleStripDetailDto => ({
    index: 0,
    preamp: { value: { trim: 0, invert: false, hpf: { on: true, slope: 24, freq: 101 } }, readAt: 1 },
    gate: null,
    eq: {
      value: {
        on: true,
        bands: [
          { type: 'LCut', freq: '80', gain: 0, q: 0.7 },
          { type: 'PEQ', freq: '1k09', gain: -3, q: 2 },
          { type: 'VEQ', freq: '3k5', gain: 2, q: 1.4 },
          { type: 'HShv', freq: '12k5', gain: 1, q: 0.7 },
        ],
      },
      readAt: 1,
    },
    sends: null,
    ...over,
  });

  it('maps console tokens, frequency labels and the preamp HPF', () => {
    expect(consoleEqToChannelEq(detail())).toEqual({
      hpf: { freqHz: 101, slope: 24 },
      bands: [
        { type: 'lowCut', freqHz: 80, gainDb: 0, q: 0.7 },
        { type: 'peq', freqHz: 1090, gainDb: -3, q: 2 },
        { type: 'veq', freqHz: 3500, gainDb: 2, q: 1.4 },
        { type: 'highShelf', freqHz: 12500, gainDb: 1, q: 0.7 },
      ],
    });
  });

  it('maps the low shelf and high cut tokens', () => {
    const d = detail({ eq: { value: { on: true, bands: [{ type: 'LShv', freq: '200', gain: 2, q: 1 }, { type: 'HCut', freq: '10k', gain: 0, q: 0.7 }] }, readAt: 1 } });
    expect(consoleEqToChannelEq(d)!.bands.map((b) => b.type)).toEqual(['lowShelf', 'highCut']);
  });

  it('returns no bands when the EQ is switched off, and no HPF when it is off or an unknown slope', () => {
    const off = detail({
      eq: { value: { on: false, bands: [{ type: 'PEQ', freq: '1k', gain: -3, q: 2 }] }, readAt: 1 },
      preamp: { value: { trim: 0, invert: false, hpf: { on: false, slope: 24, freq: 101 } }, readAt: 1 },
    });
    expect(consoleEqToChannelEq(off)).toEqual({ hpf: null, bands: [] });
    const sixDb = detail({ preamp: { value: { trim: 0, invert: false, hpf: { on: true, slope: 6, freq: 101 } }, readAt: 1 } });
    expect(consoleEqToChannelEq(sixDb)!.hpf).toBeNull();
    expect(consoleEqToChannelEq(detail({ preamp: null }))!.hpf).toBeNull();
  });

  it('skips bands with an unknown type or unreadable frequency', () => {
    const d = detail({ eq: { value: { on: true, bands: [{ type: 'Notch', freq: '1k', gain: -3, q: 2 }, { type: 'PEQ', freq: '??', gain: -3, q: 2 }] }, readAt: 1 } });
    expect(consoleEqToChannelEq(d)!.bands).toEqual([]);
  });

  it('returns null without detail or EQ data', () => {
    expect(consoleEqToChannelEq(undefined)).toBeNull();
    expect(consoleEqToChannelEq(detail({ eq: null }))).toBeNull();
  });
});

describe('formatting', () => {
  it('formats frequencies like a console label', () => {
    expect(formatHz(95.4)).toBe('95 Hz');
    expect(formatHz(3140)).toBe('3.14 kHz');
    expect(formatHz(12500)).toBe('12.5 kHz');
  });

  it('lists the HPF first, then each band with its reason', () => {
    const lines = moveLines({
      hpf: { freqHz: 95, slope: 18 },
      bands: [
        { type: 'peq', freqHz: 3140, gainDb: -3.5, q: 2, reason: 'resonance' },
        { type: 'peq', freqHz: 5000, gainDb: 2, q: 1.4, reason: 'under-target' },
        { type: 'peq', freqHz: 400, gainDb: -2, q: 1, reason: 'over-target' },
        { type: 'peq', freqHz: 200, gainDb: -1, q: 1, reason: 'saved' },
      ],
    });
    expect(lines).toEqual([
      { label: 'High-pass', value: '95 Hz · 18 dB/oct', why: 'Clears rumble and handling noise below the lowest sung note.' },
      { label: 'Band 1', value: '3.14 kHz · −3.5 dB · Q 2.0', why: 'Resonance that stays put from phrase to phrase (mic, proximity, or room).' },
      { label: 'Band 2', value: '5.00 kHz · +2.0 dB · Q 1.4', why: 'Below the target here.' },
      { label: 'Band 3', value: '400 Hz · −2.0 dB · Q 1.0', why: 'Above the target here.' },
      { label: 'Band 4', value: '200 Hz · −1.0 dB · Q 1.0', why: 'From the saved singer profile.' },
    ]);
  });

  it('has actionable copy for too little singing', () => {
    expect(NOT_ENOUGH_VOICE_COPY).toMatch(/sing/i);
  });
});

describe('coachConsoleEq', () => {
  const detail = (index: number): ConsoleStripDetailDto => ({
    index, preamp: null, gate: null, sends: null,
    eq: { value: { on: true, bands: [{ type: 'PEQ', freq: '1k', gain: -2, q: 2 }] }, readAt: 0 },
  });

  it('finds the console strip with the listened channel index', () => {
    expect(coachConsoleEq([detail(0), detail(3)], 3)!.bands[0].freqHz).toBe(1000);
    expect(coachConsoleEq([detail(0)], 3)).toBeNull();
  });
});
