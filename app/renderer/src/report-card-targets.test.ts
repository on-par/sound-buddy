// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import type { AnalysisPayload } from '@sound-buddy/shared';
import {
  GRID_FREQS,
  LTASS_DENSITY_OFFSETS,
  PINK_DENSITY_OFFSETS,
  bandTargetsFromProfile,
  compareToProfile,
  getProfile,
} from '@sound-buddy/audio-engine/dist/profiles/index.js';
import { reportCardSourceFromAnalysis } from './report-card';

const grading = createRequire(import.meta.url)('../grading.js');

const LEVEL_DB = -40;
const HPF_ORDER = 8;
const HPF_CORNER_HZ = 300;
const TILT_DB_PER_OCTAVE = 1.5;
const TILT_PIVOT_HZ = 1000;
const MID_BUMP_DB = 4;
const MID_BUMP_HZ = 1000;
const MUD_BOOST_DB = 8;
const MUD_LOW_HZ = 125;
const MUD_HIGH_HZ = 500;
const BODY_HEAVY_DB = 6;
const BODY_HEAVY_LOW_HZ = 40;
const BODY_HEAVY_HIGH_HZ = 80;
const BODY_HOLE_DB = -8;
const BODY_HOLE_LOW_HZ = 100;
const BODY_HOLE_HIGH_HZ = 250;
const DIP_CENTER_HZ = 250;
const DIP_SIGMAS_OCTAVES = [1.0, 0.5, 0.33];
const FIRING_DIP_DB = -6;
const QUIET_DIP_DB = -3;
const CUT_IDS = ['band_cut', 'symptom', 'sub_bass_hpf'];

type Item = { id: string; band?: string; hz?: number };

function buildAnalysis(db: number[]): AnalysisPayload {
  const bands = bandTargetsFromProfile({ freqs: GRID_FREQS, dbOffsets: db });
  return {
    filePath: '/fake/path/synthetic.wav',
    sox: {
      samplesRead: 480000,
      lengthSeconds: 10,
      scaledBy: 1,
      maximumAmplitude: 0.5,
      minimumAmplitude: -0.5,
      midlineAmplitude: 0,
      meanNorm: 0.1,
      meanAmplitude: 0,
      rmsAmplitude: 0.14,
      maximumDelta: 0.5,
      minimumDelta: 0,
      meanDelta: 0.1,
      rmsDelta: 0.1,
      roughFrequency: 400,
      volumeAdjustment: 1,
      rmsDbfs: -17,
      peakDbfs: -6,
      dynamicRangeDb: 10,
      clipping: false,
    },
    spectrum: {
      spectralCentroid: 1200,
      spectralRolloff85: 4000,
      dynamicRange: 10,
      bands: { ...bands },
      curve: { freqs: GRID_FREQS, db },
      segments: [],
      frames: [],
    },
    ffprobe: {
      format: {
        filename: '/fake/path/synthetic.wav',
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
        sampleRate: 48000,
        bitDepth: 16,
        bitRate: 768000,
        durationSeconds: 10,
      },
    },
    loudness: null,
  } satisfies AnalysisPayload;
}

function sourceFor(db: number[], profileId: string) {
  const idealProfile = getProfile(profileId)!;
  return reportCardSourceFromAnalysis(buildAnalysis(db), { idealProfile, isAutoProfile: true })!;
}

function items(src: unknown): Item[] {
  return grading.computeRecommendationItems(src);
}

function maxBandDiff(src: { bands: Record<string, number>; baseline?: { bandTargets: Record<string, number> } | null }): number {
  return Math.max(...Object.keys(src.bands).map((k) => grading.bandDiffFromOthers(src.bands, k, src.baseline?.bandTargets)));
}

const shift = (offsets: number[], by: (f: number, i: number) => number) => offsets.map((v, i) => v + LEVEL_DB + by(GRID_FREQS[i], i));
const between = (f: number, lo: number, hi: number) => f >= lo && f < hi;
const highPass = (f: number) => -10 * Math.log10(1 + Math.pow(HPF_CORNER_HZ / f, HPF_ORDER));

describe('average speech against the speech targets (#1869)', () => {
  for (const id of ['speech-podcast', 'broadcast']) {
    it(`${id}: LTASS shaped speech has no band over hotDiff, no symptom, no cut and grades A`, () => {
      const src = sourceFor(shift(LTASS_DENSITY_OFFSETS, () => 0), id);
      expect(maxBandDiff(src)).toBeLessThanOrEqual(grading.CONFIG.bandBalance.hotDiff);
      expect(src.symptoms).toEqual([]);
      const ids = items(src).map((i) => i.id);
      for (const cut of CUT_IDS) expect(ids).not.toContain(cut);
      expect(ids).not.toContain('band_deficit');
      expect(grading.computeGrade(src)).toBe('A');
      expect(grading.explainGrade(src).deductions).toEqual([]);
    });
  }

  it('muddy speech with +8 dB across the two octaves around 250 Hz reads a low mid excess of at least 6 dB', () => {
    const db = shift(LTASS_DENSITY_OFFSETS, (f) => (between(f, MUD_LOW_HZ, MUD_HIGH_HZ) ? MUD_BOOST_DB : 0));
    const cmp = compareToProfile({ freqs: GRID_FREQS, db }, getProfile('speech-podcast')!)!;
    const lowMid = cmp.bands.find((b) => b.band === 'lowMid')!;
    expect(lowMid.deviation).toBeGreaterThanOrEqual(6);
  });

  it('thin speech through a 24 dB per octave high pass at 300 Hz gets a band_deficit item in the bass or low mids', () => {
    const src = sourceFor(shift(LTASS_DENSITY_OFFSETS, highPass), 'speech-podcast');
    const deficit = items(src).filter((i) => i.id === 'band_deficit');
    expect(deficit).toHaveLength(1);
    expect(['bass', 'lowMid']).toContain(deficit[0].band);
  });
});

describe('a normal vocal high pass is not a deficit (#1869)', () => {
  const NORMAL_HPFS = [
    { order: 8, cornerHz: 120 },
    { order: 4, cornerHz: 150 },
  ];
  for (const id of ['speech-podcast', 'broadcast']) {
    for (const { order, cornerHz } of NORMAL_HPFS) {
      it(`${id}: LTASS speech through a ${order * 3} dB per octave high pass at ${cornerHz} Hz gets no band_deficit`, () => {
        const hpf = (f: number) => -10 * Math.log10(1 + Math.pow(cornerHz / f, order));
        const src = sourceFor(shift(LTASS_DENSITY_OFFSETS, hpf), id);
        expect(items(src).map((i) => i.id)).not.toContain('band_deficit');
      });
    }
  }
});

describe('pink music against the balanced music target (#1869)', () => {
  it('a pink curve has no band over hotDiff and no band_deficit', () => {
    const src = sourceFor(shift(PINK_DENSITY_OFFSETS, () => 0), 'music-fullrange');
    expect(maxBandDiff(src)).toBeLessThanOrEqual(grading.CONFIG.bandBalance.hotDiff);
    expect(items(src).map((i) => i.id)).not.toContain('band_deficit');
  });
});

describe('taste is not graded (#1869 addendum invariants)', () => {
  const TARGETS = ['speech-podcast', 'broadcast', 'music-fullrange', 'worship-service', 'worship-room'];

  for (const id of TARGETS) {
    for (const sign of [1, -1]) {
      it(`${id}: a ${sign > 0 ? 'bright' : 'dark'} tilt of ${TILT_DB_PER_OCTAVE} dB per octave grades A with no cut`, () => {
        const target = getProfile(id)!.dbOffsets;
        const src = sourceFor(shift(target, (f) => sign * TILT_DB_PER_OCTAVE * Math.log2(f / TILT_PIVOT_HZ)), id);
        expect(grading.computeGrade(src)).toBe('A');
        const ids = items(src).map((i) => i.id);
        for (const cut of CUT_IDS) expect(ids).not.toContain(cut);
        expect(ids).not.toContain('band_deficit');
      });
    }

    it(`${id}: a +4 dB bump in the mids grades A with no cut`, () => {
      const target = getProfile(id)!.dbOffsets;
      const src = sourceFor(shift(target, (f) => MID_BUMP_DB * Math.exp(-0.5 * Math.pow(Math.log2(f / MID_BUMP_HZ), 2))), id);
      expect(grading.computeGrade(src)).toBe('A');
      const ids = items(src).map((i) => i.id);
      for (const cut of CUT_IDS) expect(ids).not.toContain(cut);
    });
  }

  it('heavy at 40 to 80 Hz and 8 dB under from 100 to 250 Hz gets bass body advice near 150 Hz without a letter change', () => {
    const target = getProfile('speech-podcast')!.dbOffsets;
    const onTarget = sourceFor(shift(target, () => 0), 'speech-podcast');
    const src = sourceFor(
      shift(target, (f) => (between(f, BODY_HEAVY_LOW_HZ, BODY_HEAVY_HIGH_HZ) ? BODY_HEAVY_DB : 0) + (between(f, BODY_HOLE_LOW_HZ, BODY_HOLE_HIGH_HZ) ? BODY_HOLE_DB : 0)),
      'speech-podcast',
    );
    const deficit = items(src).filter((i) => i.id === 'band_deficit');
    expect(deficit).toHaveLength(1);
    expect(deficit[0].band).toBe('bass');
    expect(deficit[0].hz).toBeGreaterThanOrEqual(120);
    expect(deficit[0].hz).toBeLessThanOrEqual(200);
    expect(grading.computeGrade(src)).toBe(grading.computeGrade(onTarget));
    expect(grading.computeScore(src)).toBe(grading.computeScore(onTarget));
    expect(grading.explainGrade(src).deductions).toEqual(grading.explainGrade(onTarget).deductions);
  });
});

describe('a smooth dip at 250 Hz on the speech target (#1869)', () => {
  const target = getProfile('speech-podcast')!.dbOffsets;
  const dip = (depthDb: number, sigma: number) => (f: number) => depthDb * Math.exp(-0.5 * Math.pow(Math.log2(f / DIP_CENTER_HZ) / sigma, 2));
  const threshold = grading.CONFIG.bandBalance.bodyDeficitDb;

  it('the firing dip is deeper than the threshold and the quiet dip is shallower', () => {
    expect(FIRING_DIP_DB).toBeLessThan(threshold);
    expect(QUIET_DIP_DB).toBeGreaterThan(threshold);
  });

  for (const sigma of DIP_SIGMAS_OCTAVES) {
    it(`a ${FIRING_DIP_DB} dB dip of sigma ${sigma} octaves gets one low end band_deficit item`, () => {
      const src = sourceFor(shift(target, dip(FIRING_DIP_DB, sigma)), 'speech-podcast');
      const deficit = items(src).filter((i) => i.id === 'band_deficit');
      expect(deficit).toHaveLength(1);
      expect(['bass', 'lowMid']).toContain(deficit[0].band);
    });

    it(`a ${QUIET_DIP_DB} dB dip of sigma ${sigma} octaves stays all clear`, () => {
      const src = sourceFor(shift(target, dip(QUIET_DIP_DB, sigma)), 'speech-podcast');
      expect(items(src).map((i) => i.id)).toEqual(['all_clear']);
    });
  }
});
