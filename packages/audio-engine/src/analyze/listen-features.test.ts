import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { GRID_FREQS, GRID_POINTS } from "../profiles/index.js";
import type { ChannelWindowData } from "../stream/types.js";
import {
  EMPTY_LISTEN_HISTORY,
  LISTEN_BODY_BAND_HZ,
  LISTEN_HISTORY_BLOCKS,
  LISTEN_LOW_BAND_HZ,
  LISTEN_MUD_BAND_HZ,
  LISTEN_PRESENCE_BAND_HZ,
  bandRatioDb,
  countOnsets,
  crestFactorDb,
  dbToPower,
  extractListenFeatures,
  extractPcmListenFeatures,
  extractTickListenFeatures,
  integratedLoudnessDb,
  levelDistribution,
  loudnessRangeDb,
  pcmGridCurve,
  powerToDb,
  shortTermLoudnessDb,
  spectralFlatness,
  tickBlockInput,
  transientDensity,
  type ListenBlockSummary,
  type ListenFeatures,
  type ListenHistory,
} from "./listen-features.js";

const SR = 48000;
const EPS = 0.05;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sine(freq: number, amp: number, seconds = 1, sr = SR): Float64Array {
  const out = new Float64Array(Math.round(seconds * sr));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return out;
}

function whiteNoise(sigma: number, seconds = 1, seed = 1825): Float64Array {
  const rand = mulberry32(seed);
  const out = new Float64Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) {
    const u = Math.max(rand(), 1e-12);
    const v = rand();
    out[i] = sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  return out;
}

function hardLimit(signal: Float64Array, ceiling: number): Float64Array {
  return signal.map((s) => Math.max(-ceiling, Math.min(ceiling, s)));
}

function clickTrain(perSecond: number, amp: number, seconds = 1): Float64Array {
  const out = new Float64Array(Math.round(seconds * SR));
  const spacing = Math.round(SR / perSecond);
  for (let i = spacing / 2; i < out.length; i += spacing) out[i] = amp;
  return out;
}

function gatedBursts(onSeconds: number, offSeconds: number, seconds = 1): Float64Array {
  const noise = whiteNoise(0.2, seconds, 7);
  const period = Math.round((onSeconds + offSeconds) * SR);
  const on = Math.round(onSeconds * SR);
  return noise.map((s, i) => ((i + period - on) % period < on ? s : 0));
}

function decodeWavS16(path: string): { samples: Float64Array; sampleRate: number } {
  const buf = readFileSync(path);
  let offset = 12;
  let sampleRate = 0;
  let channels = 1;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
    }
    if (id === "data") {
      const frames = Math.floor(size / 2 / channels);
      const samples = new Float64Array(frames);
      for (let i = 0; i < frames; i++) samples[i] = buf.readInt16LE(body + i * 2 * channels) / 32768;
      return { samples, sampleRate };
    }
    offset = body + size + (size % 2);
  }
  throw new Error(`no data chunk in ${path}`);
}

const TONE = fileURLToPath(new URL("../../test-fixtures/tone.wav", import.meta.url));

function finite(features: ListenFeatures): void {
  for (const value of Object.values(features)) expect(Number.isFinite(value)).toBe(true);
}

function block(levelDb: number, peakDbfs = levelDb + 3): ListenBlockSummary {
  return { meanSquare: dbToPower(levelDb), peakDbfs };
}

describe("listen features: sox meaning reuse", () => {
  it("crestFactorDb reuses peak-minus-RMS and is null when undefined", () => {
    expect(crestFactorDb(-6, -9)).toBeCloseTo(3, 10);
    expect(crestFactorDb(-Infinity, -Infinity)).toBeNull();
  });
});

describe("listen features: power and dB helpers", () => {
  it("powerToDb and dbToPower invert each other and floor silence", () => {
    expect(powerToDb(0.125)).toBeCloseTo(-9.0309, 3);
    expect(powerToDb(0)).toBe(-Infinity);
    expect(dbToPower(-10)).toBeCloseTo(0.1, 10);
    expect(dbToPower(-Infinity)).toBe(0);
    expect(dbToPower(Number.NaN)).toBe(0);
  });
});

describe("listen features: spectral flatness and band ratios on the grid curve", () => {
  it("a flat curve has flatness 1 and 0 dB band ratios", () => {
    const flat = GRID_FREQS.map(() => -40);
    expect(spectralFlatness(flat)).toBeCloseTo(1, 10);
    expect(bandRatioDb(flat, LISTEN_PRESENCE_BAND_HZ, LISTEN_BODY_BAND_HZ)).toBeCloseTo(0, 10);
  });

  it("a single-point curve is nearly zero flatness", () => {
    const spike = GRID_FREQS.map((_, i) => (i === 24 ? 0 : -Infinity));
    expect(spectralFlatness(spike)!).toBeLessThan(1e-6);
  });

  it("returns null for a missing, empty or malformed curve", () => {
    expect(spectralFlatness(null)).toBeNull();
    expect(spectralFlatness([])).toBeNull();
    expect(bandRatioDb(null, LISTEN_PRESENCE_BAND_HZ, LISTEN_BODY_BAND_HZ)).toBeNull();
    expect(bandRatioDb([1, 2, 3], LISTEN_PRESENCE_BAND_HZ, LISTEN_BODY_BAND_HZ)).toBeNull();
  });

  it("names the documented live-sound bands", () => {
    expect(LISTEN_BODY_BAND_HZ).toEqual({ low: 500, high: 2000 });
    expect(LISTEN_PRESENCE_BAND_HZ).toEqual({ low: 2000, high: 5000 });
    expect(LISTEN_LOW_BAND_HZ).toEqual({ low: 60, high: 250 });
    expect(LISTEN_MUD_BAND_HZ).toEqual({ low: 250, high: 500 });
  });
});

describe("listen features: transient density", () => {
  it("counts rises of at least the onset step above the onset floor", () => {
    expect(countOnsets([-30, -30, -20, -21, -10])).toBe(2);
    expect(countOnsets([-Infinity, -12, -Infinity, -12])).toBe(2);
    expect(countOnsets([-90, -70, -90, -70])).toBe(0);
    expect(countOnsets([-Infinity, -Infinity])).toBe(0);
    expect(countOnsets([])).toBe(0);
  });

  it("is onsets per second and zero for a zero-length block", () => {
    expect(transientDensity([-40, -20, -40, -20], 0.5)).toBeCloseTo(4, 10);
    expect(transientDensity([-40, -20], 0)).toBe(0);
  });
});

describe("listen features: loudness history (PSR/PLR/LRA)", () => {
  it("short-term loudness is the power mean of the last three blocks", () => {
    const blocks = [block(-40), block(-20), block(-20), block(-20)];
    expect(shortTermLoudnessDb(blocks)).toBeCloseTo(-20, 10);
    expect(shortTermLoudnessDb([])).toBe(-Infinity);
  });

  it("integrated loudness gates out silence and blocks far below the mean", () => {
    expect(integratedLoudnessDb([block(-20), block(-20), block(-80)])).toBeCloseTo(-20, 10);
    expect(integratedLoudnessDb([block(-20), block(-50)])).toBeCloseTo(-20, 10);
    expect(integratedLoudnessDb([])).toBe(-Infinity);
  });

  it("loudness range is zero for steady level and grows with level variation", () => {
    const steady = Array.from({ length: 10 }, () => block(-20));
    expect(loudnessRangeDb(steady)).toBeCloseTo(0, 10);
    const varied = Array.from({ length: 20 }, (_, i) => block(i % 2 === 0 ? -30 : -18));
    expect(loudnessRangeDb(varied)).toBeGreaterThan(0.5);
    const swings = Array.from({ length: 30 }, (_, i) => block(i < 15 ? -30 : -14));
    expect(loudnessRangeDb(swings)).toBeGreaterThan(10);
    expect(loudnessRangeDb([])).toBe(0);
    expect(loudnessRangeDb([block(-90), block(-90), block(-90)])).toBe(0);
  });
});

describe("listen features: extractListenFeatures core", () => {
  it("caps history and carries the envelope tail into the next block", () => {
    let history: ListenHistory = EMPTY_LISTEN_HISTORY;
    for (let i = 0; i < LISTEN_HISTORY_BLOCKS + 5; i++) {
      history = extractListenFeatures(
        { peakDbfs: -10, meanSquare: dbToPower(-20), curve: null, envelopeDbfs: [-30, -30], durationSec: 1 },
        history,
      ).history;
    }
    expect(history.blocks.length).toBe(LISTEN_HISTORY_BLOCKS);
    expect(history.lastEnvelopeDbfs).toBe(-30);
    const next = extractListenFeatures(
      { peakDbfs: -10, meanSquare: dbToPower(-20), curve: null, envelopeDbfs: [-10], durationSec: 1 },
      history,
    );
    expect(next.features.transientDensityPerSec).toBeCloseTo(1, 10);
  });

  it("keeps the previous envelope tail when a block has no envelope", () => {
    const first = extractListenFeatures({ peakDbfs: -10, meanSquare: dbToPower(-20), curve: null, envelopeDbfs: [-25], durationSec: 1 });
    const second = extractListenFeatures({ peakDbfs: -10, meanSquare: dbToPower(-20), curve: null, envelopeDbfs: [], durationSec: 1 }, first.history);
    expect(second.history.lastEnvelopeDbfs).toBe(-25);
  });

  it("reports null dynamics and no spectral numbers for a silent block without a curve", () => {
    const { features } = extractListenFeatures({ peakDbfs: -Infinity, meanSquare: 0, curve: null, envelopeDbfs: [], durationSec: 1 });
    expect(features).toEqual({
      crestDb: null,
      psrDb: null,
      plrDb: null,
      lraDb: 0,
      spectralFlatness: null,
      presenceToBodyDb: null,
      lowToBodyDb: null,
      mudToBodyDb: null,
      transientDensityPerSec: 0,
    });
  });
});

describe("listen features: PCM grid curve", () => {
  it("returns null when the buffer is too short for an FFT", () => {
    expect(pcmGridCurve(new Float64Array(16), SR)).toBeNull();
    expect(pcmGridCurve([], SR)).toBeNull();
  });

  it("an empty PCM buffer yields silence: null dynamics, no curve, zero duration", () => {
    const { features, history } = extractPcmListenFeatures([], SR);
    expect(features.crestDb).toBeNull();
    expect(features.spectralFlatness).toBeNull();
    expect(features.transientDensityPerSec).toBe(0);
    expect(history.blocks).toEqual([{ meanSquare: 0, peakDbfs: -Infinity }]);
  });

  it("puts a 1 kHz sine's energy at the 1 kHz grid point", () => {
    const curve = pcmGridCurve(sine(1000, 0.5), SR)!;
    expect(curve.length).toBe(GRID_POINTS);
    const loudest = curve.indexOf(Math.max(...curve));
    expect(Math.abs(GRID_FREQS[loudest] - 1000)).toBeLessThan(100);
  });

  it("floors digital silence and fills sub-resolution grid points from the nearest bin", () => {
    const curve = pcmGridCurve(new Float64Array(64), SR)!;
    expect(curve.every((db) => db === -120)).toBe(true);
  });
});

describe("listen features: golden synthetic signals", () => {
  const sineFeatures = extractPcmListenFeatures(sine(1000, 0.5), SR).features;
  const noiseFeatures = extractPcmListenFeatures(whiteNoise(0.1), SR).features;
  const limitedFeatures = extractPcmListenFeatures(hardLimit(whiteNoise(0.25), 0.1), SR).features;

  it("every number is finite for sine, noise and hard-limited noise", () => {
    finite(sineFeatures);
    finite(noiseFeatures);
    finite(limitedFeatures);
  });

  it("sine: crest ≈ 3.01 dB, very low flatness, body dominates presence", () => {
    expect(Math.abs(sineFeatures.crestDb! - 3.0103)).toBeLessThan(EPS);
    expect(Math.abs(sineFeatures.psrDb! - 3.0103)).toBeLessThan(EPS);
    expect(Math.abs(sineFeatures.plrDb! - 3.0103)).toBeLessThan(EPS);
    expect(sineFeatures.lraDb).toBeCloseTo(0, 10);
    expect(sineFeatures.spectralFlatness!).toBeLessThan(0.01);
    expect(sineFeatures.presenceToBodyDb!).toBeLessThan(-20);
    expect(sineFeatures.transientDensityPerSec).toBe(0);
  });

  it("white noise: crest clearly above the sine, flatness near 1, band ratios near flat", () => {
    expect(noiseFeatures.crestDb!).toBeGreaterThan(9);
    expect(noiseFeatures.crestDb!).toBeLessThan(14);
    expect(noiseFeatures.spectralFlatness!).toBeGreaterThan(0.8);
    expect(Math.abs(noiseFeatures.presenceToBodyDb!)).toBeLessThan(1.5);
    expect(Math.abs(noiseFeatures.lowToBodyDb!)).toBeLessThan(1.5);
    expect(Math.abs(noiseFeatures.mudToBodyDb!)).toBeLessThan(1.5);
  });

  it("hard-limited noise: crest collapses (dynamics axis) while flatness and presence stay high (harsh axis)", () => {
    expect(limitedFeatures.crestDb!).toBeLessThan(noiseFeatures.crestDb! - 6);
    expect(limitedFeatures.crestDb!).toBeLessThan(sineFeatures.crestDb!);
    expect(limitedFeatures.spectralFlatness!).toBeGreaterThan(0.8);
    expect(limitedFeatures.presenceToBodyDb!).toBeGreaterThan(sineFeatures.presenceToBodyDb! + 20);
  });

  it("the two axes are independent: low crest with high flatness, and high crest with low flatness", () => {
    expect(limitedFeatures.crestDb!).toBeLessThan(sineFeatures.crestDb!);
    expect(limitedFeatures.spectralFlatness!).toBeGreaterThan(sineFeatures.spectralFlatness! * 50);
    const spikyTone = extractPcmListenFeatures(
      sine(1000, 0.5).map((s, i) => (i % 4800 === 100 ? 0.99 : s)),
      SR,
    ).features;
    expect(spikyTone.crestDb!).toBeGreaterThan(sineFeatures.crestDb! + 2);
    expect(spikyTone.spectralFlatness!).toBeLessThan(noiseFeatures.spectralFlatness!);
    expect(Object.keys(sineFeatures).sort()).toEqual([
      "crestDb",
      "lowToBodyDb",
      "lraDb",
      "mudToBodyDb",
      "plrDb",
      "presenceToBodyDb",
      "psrDb",
      "spectralFlatness",
      "transientDensityPerSec",
    ]);
  });

  it("transient density: zero on a steady sine, high on a click train and gated bursts", () => {
    const clicks = extractPcmListenFeatures(clickTrain(10, 0.8), SR).features;
    const bursts = extractPcmListenFeatures(gatedBursts(0.05, 0.2, 2), SR).features;
    expect(sineFeatures.transientDensityPerSec).toBe(0);
    expect(noiseFeatures.transientDensityPerSec).toBeLessThanOrEqual(1);
    expect(Math.abs(clicks.transientDensityPerSec - 10)).toBeLessThan(EPS);
    expect(Math.abs(bursts.transientDensityPerSec - 4)).toBeLessThan(1);
    expect(clicks.transientDensityPerSec).toBeGreaterThan(noiseFeatures.transientDensityPerSec);
  });

  it("LRA and PLR follow level changes across a short history", () => {
    let history: ListenHistory = EMPTY_LISTEN_HISTORY;
    let last: ListenFeatures | null = null;
    for (let i = 0; i < 12; i++) {
      const result = extractPcmListenFeatures(sine(1000, i < 6 ? 0.05 : 0.5, 0.25), SR, history);
      history = result.history;
      last = result.features;
    }
    expect(last!.lraDb).toBeGreaterThan(10);
    expect(Math.abs(last!.plrDb! - 3.0103)).toBeLessThan(EPS);
  });

  it("PLR uses the loudest peak in history against gated integrated loudness, PSR the current peak", () => {
    let history: ListenHistory = EMPTY_LISTEN_HISTORY;
    const peaks = [-1, -12, -12];
    let last: ListenFeatures | null = null;
    for (const peakDbfs of peaks) {
      const result = extractListenFeatures({ peakDbfs, meanSquare: dbToPower(-20), curve: null, envelopeDbfs: [], durationSec: 1 }, history);
      history = result.history;
      last = result.features;
    }
    expect(last!.plrDb).toBeCloseTo(19, 10);
    expect(last!.psrDb).toBeCloseTo(8, 10);
  });
});

describe("listen features: committed tone.wav fixture", () => {
  const { samples, sampleRate } = decodeWavS16(TONE);
  const { features } = extractPcmListenFeatures(samples, sampleRate);

  it("decodes 1.0 s of 44.1 kHz mono PCM", () => {
    expect(sampleRate).toBe(44100);
    expect(samples.length).toBe(44100);
  });

  it("matches the sox dynamicRangeDb crest (≈ 3.01 dB) with finite numbers", () => {
    finite(features);
    expect(Math.abs(features.crestDb! - 3.0103)).toBeLessThan(EPS);
    expect(Math.abs(features.psrDb! - 3.0103)).toBeLessThan(EPS);
    expect(features.lraDb).toBeCloseTo(0, 10);
  });

  it("is tonal and body-heavy", () => {
    const noise = extractPcmListenFeatures(whiteNoise(0.1), SR).features;
    expect(features.spectralFlatness!).toBeLessThan(noise.spectralFlatness! / 50);
    expect(features.presenceToBodyDb!).toBeLessThan(-20);
    expect(features.transientDensityPerSec).toBe(0);
  });
});

describe("listen features: live tick adapter", () => {
  function tick(peak: number, rms: number, curve?: number[]): ChannelWindowData {
    return { index: 0, name: "Main", bands: {}, curve, rms, peak, clipping: false, centroid: 0, rolloff: 0 };
  }

  it("folds ticks into one block: max peak, power-mean RMS, power-mean curve", () => {
    const input = tickBlockInput(
      [tick(-6, -20, GRID_FREQS.map(() => -40)), tick(-3, -20, GRID_FREQS.map(() => -40)), tick(-12, -20, [1, 2])],
      1,
    );
    expect(input.peakDbfs).toBe(-3);
    expect(powerToDb(input.meanSquare)).toBeCloseTo(-20, 10);
    expect(input.curve!.every((db) => Math.abs(db + 40) < 1e-9)).toBe(true);
    expect(input.envelopeDbfs).toEqual([-6, -3, -12]);
  });

  it("has no curve when no tick carries a full grid curve, and no peak for no ticks", () => {
    expect(tickBlockInput([tick(-6, -20)], 1).curve).toBeNull();
    const empty = tickBlockInput([], 1);
    expect(empty.peakDbfs).toBe(-Infinity);
    expect(empty.meanSquare).toBe(0);
  });

  it("extracts finite features from a tick block and separates crest from flatness", () => {
    const flat = GRID_FREQS.map(() => -50);
    const { features, history } = extractTickListenFeatures(
      Array.from({ length: 10 }, (_, i) => tick(i === 5 ? -4 : -14, -18, flat)),
      1,
    );
    finite(features);
    expect(features.crestDb).toBeCloseTo(14, 10);
    expect(features.spectralFlatness).toBeCloseTo(1, 10);
    expect(features.transientDensityPerSec).toBeCloseTo(1, 10);
    expect(history.blocks.length).toBe(1);
    const next = extractTickListenFeatures([tick(-20, -18, flat)], 1, history);
    expect(next.history.blocks.length).toBe(2);
    expect(next.features.psrDb).toBeCloseTo(-2, 10);
  });
});

describe("listen features: level distribution", () => {
  const tick = (rms: number, peak = rms + 10) => ({ peak, rms, curve: undefined });

  it("reads a steady signal as one level with its crest", () => {
    const d = levelDistribution(Array.from({ length: 10 }, () => tick(-20, -8)))!;
    for (const level of [d.p10Dbfs, d.p50Dbfs, d.p90Dbfs, d.p99Dbfs]) expect(level).toBeCloseTo(-20, 9);
    expect(d.crestDb).toBeCloseTo(12, 9);
  });

  it("matches hand-computed percentiles of the short-term level", () => {
    // Three-tick windows over -40 x3 then -20 x3: -40, -24.70, -21.74, -20 (power means).
    const d = levelDistribution([-40, -40, -40, -20, -20, -20].map((v) => tick(v)))!;
    const second = 10 * Math.log10((2e-4 + 1e-2) / 3);
    const third = 10 * Math.log10((1e-4 + 2e-2) / 3);
    expect(d.p10Dbfs).toBeCloseTo(-40 + 0.3 * (second + 40), 9);
    expect(d.p50Dbfs).toBeCloseTo((second + third) / 2, 9);
    expect(d.p90Dbfs).toBeCloseTo(third + 0.7 * (-20 - third), 9);
    expect(d.p99Dbfs).toBeCloseTo(third + 0.97 * (-20 - third), 9);
  });

  it("does not let silence pull the levels or the crest down", () => {
    const active = Array.from({ length: 30 }, () => tick(-20, -8));
    const silent = Array.from({ length: 60 }, () => tick(-Infinity, -Infinity));
    const d = levelDistribution([...active, ...silent])!;
    expect(d.p50Dbfs).toBeCloseTo(-20, 9);
    expect(d.crestDb).toBeCloseTo(12, 9);
  });

  it("keeps bleed far under the hits, so a gate can see the spread", () => {
    const d = levelDistribution([...Array.from({ length: 40 }, () => tick(-60)), ...Array.from({ length: 20 }, () => tick(-15))])!;
    expect(d.p90Dbfs - d.p10Dbfs).toBeCloseTo(45, 6);
  });

  it("has no crest when no active tick carries a readable peak", () => {
    expect(levelDistribution([{ peak: -Infinity, rms: -20 }])!.crestDb).toBeNull();
  });

  it("returns null with no ticks or no activity", () => {
    expect(levelDistribution([])).toBeNull();
    expect(levelDistribution([tick(-90), tick(-Infinity)])).toBeNull();
  });
});

describe("listen features: renderer-safe import graph", () => {
  function importGraph(entry: string, seen = new Set<string>()): Set<string> {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    const source = readFileSync(entry, "utf8");
    for (const match of source.matchAll(/from\s+"(\.{1,2}\/[^"]+)\.js"/g)) {
      importGraph(resolve(dirname(entry), `${match[1]}.ts`), seen);
    }
    return seen;
  }

  it("never reaches a node: builtin, so the Electron renderer can bundle it", () => {
    const entry = fileURLToPath(new URL("./listen-features.ts", import.meta.url));
    const files = [...importGraph(entry)];
    expect(files.some((f) => f.endsWith("levels.ts"))).toBe(true);
    for (const file of files) expect(readFileSync(file, "utf8")).not.toMatch(/from\s+"node:/);
  });
});
