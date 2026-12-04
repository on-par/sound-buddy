import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnalysisPayload } from "@sound-buddy/shared";
import { analyzeAudio, type AnalyzeAudioOptions } from "./orchestrate.js";
import { runEbur128 } from "./ebur128.js";
import { isAnalysisError } from "./errors.js";
import type { AudioAnalysis } from "../types.js";
import {
  pinkNoise,
  whiteNoise,
  scaleToRmsDbfs,
  silence,
  sine,
  writeWav,
  insertFullScaleRun,
  toolAvailable,
  ffmpegHasEncoder,
  skipWithoutTool,
  spectrumPython,
  CHANNEL_MASK_7_1,
} from "./test-audio.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SPECTRUM_SCRIPT = fileURLToPath(new URL("../../scripts/spectrum.py", import.meta.url));
const LEVELS_SCRIPT = fileURLToPath(new URL("../../scripts/levels.py", import.meta.url));
const fixture = (name: string): string => fileURLToPath(new URL(`../../test-fixtures/${name}`, import.meta.url));

const PYTHON = spectrumPython(REPO_ROOT);
const HAS_TOOLS =
  toolAvailable("ffmpeg", ["-version"]) && toolAvailable("ffprobe", ["-version"]) && toolAvailable("sox", ["--version"]) && PYTHON !== null;
const HAS_AAC = HAS_TOOLS && ffmpegHasEncoder("aac");
const MEDIA_TIMEOUT = 120_000;
const RATE = 48000;
const SECONDS = 10;
const FRAMES = RATE * SECONDS;
const BAND_KEYS = ["subBass", "bass", "lowMid", "mid", "highMid", "presence", "brilliance"] as const;

function codeOf(err: unknown): string | null {
  return isAnalysisError(err) ? err.code : null;
}

function eightChannels(live: Record<number, Float32Array>, rest: (i: number) => Float32Array = () => silence(FRAMES)): Float32Array[] {
  return [1, 2, 3, 4, 5, 6, 7, 8].map((ch) => live[ch] ?? rest(ch));
}

describe.skipIf(skipWithoutTool(HAS_TOOLS))("analyzeAudio decode first, active channels only (real tools)", () => {
  let dir = "";
  let scratchDir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-orch-src-"));
    scratchDir = await mkdtemp(join(tmpdir(), "sb-orch-scratch-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(scratchDir, { recursive: true, force: true });
  });

  function opts(extra: Partial<AnalyzeAudioOptions> = {}): AnalyzeAudioOptions {
    return {
      spectrum: { scriptPath: SPECTRUM_SCRIPT, python: PYTHON ?? "python3" },
      levels: { scriptPath: LEVELS_SCRIPT, python: PYTHON ?? "python3" },
      scratchDir,
      ...extra,
    };
  }

  async function rejection(p: Promise<unknown>): Promise<unknown> {
    return p.then(
      () => null,
      (err: unknown) => err,
    );
  }

  it.skipIf(skipWithoutTool(HAS_AAC))("AAC in M4A saved as .mp3 decodes by content and every analyzer reads the same scratch audio", { timeout: MEDIA_TIMEOUT }, async () => {
    const wav = await writeWav(join(dir, "tone-src.wav"), [sine(60 * RATE, 1000, RATE, 0.1)], RATE);
    const mislabeled = join(dir, "tone.mp3");
    const made = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-i", wav, "-c:a", "aac", "-b:a", "128k", "-f", "mp4", mislabeled]);
    expect(made.status).toBe(0);

    const a = await analyzeAudio(mislabeled, opts());

    expect(a.sox.lengthSeconds).toBeGreaterThan(59.5);
    expect(a.sox.lengthSeconds).toBeLessThan(60.5);
    expect(Math.abs(a.sox.peakDbfs - -20)).toBeLessThan(0.5);
    expect(a.sox.clipping).toBe(false);
    expect(a.decode?.codec).toBe("aac");
    expect(a.decode?.container.split(",")).toContain("mp4");
    expect(Math.abs((a.decode?.decodedDurationSeconds ?? 0) - a.sox.lengthSeconds)).toBeLessThan(0.5);
    const frames = a.spectrum.frames ?? [];
    expect(frames.length).toBeGreaterThan(2);
    const last = frames[frames.length - 1].t;
    const spectrumSpan = last + (last - frames[frames.length - 2].t);
    expect(Math.abs(spectrumSpan - a.sox.lengthSeconds)).toBeLessThan(0.5);
    expect(a.spectrum.bands.mid).toBeGreaterThan(a.spectrum.bands.bass + 20);
    expect(a.loudness).not.toBeNull();
    expect(Math.abs((a.loudness?.integratedLufs ?? 0) - a.sox.rmsDbfs)).toBeLessThan(1);
    expect(a.loudness?.basis).toBe("program");
    expect(a.channels).toMatchObject({ count: 1, active: [1], mode: "mono" });
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it.each([
    [3, "third channel"],
    [4, "fourth channel, the LFE slot of a 7.1 layout"],
  ])("8 channel WAV with live pink noise only on channel %i (%s) grades that channel alone", { timeout: MEDIA_TIMEOUT }, async (ch) => {
    const live = scaleToRmsDbfs(pinkNoise(FRAMES, 11), -20);
    const multi = await writeWav(join(dir, "eight.wav"), eightChannels({ [ch]: live }), RATE, "f32", CHANNEL_MASK_7_1);
    const mono = await writeWav(join(dir, "mono.wav"), [live], RATE);

    const a = await analyzeAudio(multi, opts({ noSpectrum: true }));
    const m = await analyzeAudio(mono, opts({ noSpectrum: true }));

    expect(a.channels?.active).toEqual([ch]);
    expect(a.channels?.mode).toBe("mono");
    expect(a.channels?.count).toBe(8);
    expect(a.channels?.layout).toBe("7.1");
    expect(a.channels?.perChannel.map((c) => c.active)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((i) => i === ch));
    expect(Math.abs(a.sox.rmsDbfs - -20)).toBeLessThan(0.5);
    expect(Math.abs((a.loudness?.integratedLufs ?? 0) - (m.loudness?.integratedLufs ?? 99))).toBeLessThan(1);
    expect(a.loudness?.basis).toBe("program");
  });

  it("8 channels with a live pair on 1 and 2 and near silence elsewhere grades the pair as stereo", { timeout: MEDIA_TIMEOUT }, async () => {
    const left = scaleToRmsDbfs(pinkNoise(FRAMES, 21), -20);
    const right = scaleToRmsDbfs(pinkNoise(FRAMES, 22), -20);
    const multi = await writeWav(
      join(dir, "eight.wav"),
      eightChannels({ 1: left, 2: right }, (i) => scaleToRmsDbfs(whiteNoise(FRAMES, 100 + i), -95)),
      RATE,
    );
    const pair = await writeWav(join(dir, "pair.wav"), [left, right], RATE);

    const a = await analyzeAudio(multi, opts());
    const p = await analyzeAudio(pair, opts());

    expect(a.channels?.mode).toBe("stereo");
    expect(a.channels?.active).toEqual([1, 2]);
    expect(a.channels?.perChannel.filter((c) => c.index >= 3).every((c) => !c.active)).toBe(true);
    for (const k of BAND_KEYS) expect(Math.abs(a.spectrum.bands[k] - p.spectrum.bands[k])).toBeLessThan(1);
  });

  it("8 channels all below -90 dBFS reject with no_active_channels and leave no scratch", { timeout: MEDIA_TIMEOUT }, async () => {
    const multi = await writeWav(join(dir, "quiet.wav"), eightChannels({}, (i) => scaleToRmsDbfs(whiteNoise(FRAMES, 200 + i), -95)), RATE);
    const err = await rejection(analyzeAudio(multi, opts()));
    expect(codeOf(err)).toBe("no_active_channels");
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it("a noise only channel 45 dB under the live channel is marked silent", { timeout: MEDIA_TIMEOUT }, async () => {
    const live = scaleToRmsDbfs(pinkNoise(FRAMES, 31), -20);
    const hiss = scaleToRmsDbfs(whiteNoise(FRAMES, 32), -65);
    const src = await writeWav(join(dir, "hiss.wav"), [live, hiss], RATE);

    const a = await analyzeAudio(src, opts({ noSpectrum: true }));

    expect(a.channels?.active).toEqual([1]);
    expect(a.channels?.mode).toBe("mono");
    expect(a.channels?.perChannel[1].active).toBe(false);
  });

  it("three live channels are multichannel: true peak tracks the hottest channel and loudness is the channel mean", { timeout: MEDIA_TIMEOUT }, async () => {
    const hot = scaleToRmsDbfs(pinkNoise(FRAMES, 41), -14);
    const mid = scaleToRmsDbfs(pinkNoise(FRAMES, 42), -24);
    const low = scaleToRmsDbfs(pinkNoise(FRAMES, 43), -26);
    const src = await writeWav(join(dir, "three.wav"), [mid, low, hot, silence(FRAMES)], RATE);
    const hotOnly = await writeWav(join(dir, "hot.wav"), [hot], RATE);

    const a = await analyzeAudio(src, opts({ noSpectrum: true }));
    const reference = await runEbur128(hotOnly);

    expect(a.channels?.mode).toBe("multichannel");
    expect(a.channels?.active).toEqual([1, 2, 3]);
    expect(a.loudness?.basis).toBe("channel_mean");
    expect(Math.abs((a.loudness?.truePeakDbtp ?? 99) - reference.truePeakDbtp)).toBeLessThan(0.3);
    expect(a.loudness?.integratedLufs).toBeLessThan(reference.integratedLufs);
  });

  it("scratch is empty after success, after a thrown failure, and after an abort", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "tone.wav"), [sine(5 * RATE, 1000, RATE, 0.5)], RATE);

    await analyzeAudio(src, opts({ noSpectrum: true }));
    expect(await readdir(scratchDir)).toEqual([]);

    const failure = await rejection(analyzeAudio(src, opts({ noSpectrum: true, sox: { bin: "/nonexistent/sox-bin" } })));
    expect(failure).toBeInstanceOf(Error);
    expect(await readdir(scratchDir)).toEqual([]);

    const controller = new AbortController();
    const aborted = await rejection(
      analyzeAudio(src, opts({ signal: controller.signal, onProgress: (s) => s === "decode" && controller.abort() })),
    );
    expect((aborted as { name?: string } | null)?.name).toBe("AbortError");
    expect(await readdir(scratchDir)).toEqual([]);
  });

  it("fires each stage once, decode included, and returns the original file probe", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "pair.wav"), [sine(3 * RATE, 500, RATE, 0.3), sine(3 * RATE, 700, RATE, 0.3)], RATE, "s16");
    const seen: string[] = [];

    const a = await analyzeAudio(src, opts({ onProgress: (s) => seen.push(s) }));

    expect([...seen].sort()).toEqual(["decode", "ebur128", "ffprobe", "levels", "sox", "spectrum"]);
    expect(seen.indexOf("ffprobe")).toBeLessThan(seen.indexOf("decode"));
    expect(a.filePath).toBe(src);
    expect(a.ffprobe.stream.codecName).toBe("pcm_s16le");
    expect(a.ffprobe.stream.channels).toBe(2);
    expect(a.decode).toMatchObject({ container: "wav", codec: "pcm_s16le", sampleRate: RATE, durationSource: "stream", audioStreamCount: 1 });
    expect(a.channels?.mode).toBe("stereo");
    expect(a.loudness?.basis).toBe("program");
  });

  it("clip events are counted per active channel on the decoded audio", { timeout: MEDIA_TIMEOUT }, async () => {
    const live = insertFullScaleRun(insertFullScaleRun(scaleToRmsDbfs(pinkNoise(FRAMES, 11), -20), 2 * RATE, 3), 7 * RATE, 3);
    const src = await writeWav(join(dir, "overs.wav"), eightChannels({ 3: live }), RATE, "f32", CHANNEL_MASK_7_1);

    const a = await analyzeAudio(src, opts());

    expect(a.channels?.active).toEqual([3]);
    expect(a.clip?.events).toBe(2);
    expect(a.clip?.longestRunSamples).toBe(3);
    expect(a.clip?.durationSeconds).toBeCloseTo(SECONDS, 1);
    expect(a.clip?.worst.map((w) => Math.round(w.t))).toEqual([2, 7]);
  });

  it("without levels options the clip summary is absent", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "tone.wav"), [sine(RATE, 1000, RATE, 0.5)], RATE);
    const a = await analyzeAudio(src, opts({ levels: undefined }));
    expect(a.clip).toBeUndefined();
  });

  it("noSpectrum resolves the silent placeholder and still reports the spectrum stage", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "tone.wav"), [sine(2 * RATE, 1000, RATE, 0.5)], RATE);
    const seen: string[] = [];
    const a = await analyzeAudio(src, { noSpectrum: true, scratchDir, onProgress: (s) => seen.push(s) });
    expect(a.spectrum).toEqual({
      bands: { subBass: -120, bass: -120, lowMid: -120, mid: -120, highMid: -120, presence: -120, brilliance: -120 },
      spectralCentroid: 0,
      spectralRolloff85: 0,
      dynamicRange: 0,
    });
    expect(seen).toContain("spectrum");
  });

  it("an ebur128 failure resolves loudness null and reports the error once", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "tone.wav"), [sine(2 * RATE, 1000, RATE, 0.5)], RATE);
    const errors: unknown[] = [];
    const a = await analyzeAudio(src, opts({ noSpectrum: true, ebur128: { bin: "/nonexistent/ffmpeg-bin" }, onEbur128Error: (e) => errors.push(e) }));
    expect(a.loudness).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
  });

  it("an ebur128 failure on a multichannel file also resolves loudness null", { timeout: MEDIA_TIMEOUT }, async () => {
    const live = (seed: number) => scaleToRmsDbfs(pinkNoise(2 * RATE, seed), -20);
    const src = await writeWav(join(dir, "three.wav"), [live(1), live(2), live(3)], RATE);
    const errors: unknown[] = [];
    const a = await analyzeAudio(src, opts({ noSpectrum: true, ebur128: { bin: "/nonexistent/ffmpeg-bin" }, onEbur128Error: (e) => errors.push(e) }));
    expect(a.loudness).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("missing spectrum options reject before any decoding", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "tone.wav"), [sine(RATE, 1000, RATE, 0.5)], RATE);
    const seen: string[] = [];
    const err = await rejection(analyzeAudio(src, { scratchDir, onProgress: (s) => seen.push(s) }));
    expect(err).toBeInstanceOf(Error);
    expect(codeOf(err)).toBeNull();
    expect(seen).toEqual([]);
  });

  it("committed fixtures keep their numbers through the decode path; silence is no_active_channels", { timeout: MEDIA_TIMEOUT }, async () => {
    const tone = await analyzeAudio(fixture("tone.wav"), opts());
    expect(tone.sox.samplesRead).toBe(44100);
    expect(tone.sox.lengthSeconds).toBeCloseTo(1.0, 3);
    expect(tone.sox.peakDbfs).toBeCloseTo(-6.02, 1);
    expect(tone.sox.rmsDbfs).toBeCloseTo(-9.03, 1);
    expect(tone.sox.dynamicRangeDb).toBeCloseTo(3.01, 1);
    expect(tone.sox.clipping).toBe(false);
    expect(tone.spectrum.bands.mid).toBeCloseTo(34.41, 0);
    expect(tone.spectrum.bands.highMid).toBeCloseTo(-17.32, 0);
    expect(tone.spectrum.spectralCentroid).toBeCloseTo(1018.6, 0);
    expect(tone.spectrum.spectralRolloff85).toBeCloseTo(1020.5, 0);
    expect(tone.loudness?.integratedLufs).toBeGreaterThan(-9.5);
    expect(tone.loudness?.integratedLufs).toBeLessThan(-8.5);
    expect(tone.loudness?.truePeakDbtp).toBeCloseTo(-6.0, 0);
    expect(tone.ffprobe.stream.codecName).toBe("pcm_s16le");

    const m4a = await analyzeAudio(fixture("tone.m4a"), opts());
    expect(m4a.decode?.codec).toBe("aac");
    expect(m4a.decode?.sampleRate).toBe(44100);
    expect(Math.abs(m4a.sox.rmsDbfs - -9.03)).toBeLessThan(0.5);
    expect(Math.abs(m4a.sox.lengthSeconds - 0.5)).toBeLessThan(0.1);

    expect(codeOf(await rejection(analyzeAudio(fixture("silence.wav"), opts())))).toBe("no_active_channels");
    expect(await readdir(scratchDir)).toEqual([]);
  });
});

describe("AnalysisPayload conformance (#748)", () => {
  const conforms: AnalysisPayload = null as unknown as AudioAnalysis;

  const emitted = {
    filePath: "/tmp/take.wav",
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
    ffprobe: {
      format: {
        filename: "/tmp/take.wav",
        formatName: "wav",
        formatLongName: "WAV / WAVE (Waveform Audio)",
        durationSeconds: 10,
        sizeBytes: 441000,
        bitRate: 1411200,
        tags: {},
      },
      stream: {
        codecName: "pcm_s16le",
        codecLongName: "PCM signed 16-bit little-endian",
        channels: 1,
        channelLayout: "mono",
        sampleRate: 44100,
        bitDepth: 16,
        bitRate: 705600,
        durationSeconds: 10,
      },
    },
    spectrum: {
      bands: {
        subBass: -30,
        bass: -22,
        lowMid: -18,
        mid: -16,
        highMid: -18,
        presence: -20,
        brilliance: -24,
      },
      spectralCentroid: 1200,
      spectralRolloff85: 4800,
      dynamicRange: 12,
    },
    loudness: { integratedLufs: -20, loudnessRange: 5, truePeakDbtp: -1, basis: "program" },
    decode: {
      container: "wav",
      codec: "pcm_s16le",
      sampleRate: 44100,
      probeDurationSeconds: 10,
      decodedDurationSeconds: 10,
      durationSource: "stream",
      audioStreamCount: 1,
    },
    channels: {
      count: 1,
      layout: "mono",
      active: [1],
      mode: "mono",
      perChannel: [{ index: 1, rmsDbfs: -18, peakDbfs: -6, active: true }],
    },
    clip: {
      threshold: 0.999,
      events: 2,
      longestRunSamples: 3,
      longestRunMs: 0.068,
      totalClippedSamples: 6,
      totalClippedMs: 0.136,
      worst: [{ t: 90, samples: 3 }, { t: 465, samples: 3 }],
      sampleRate: 44100,
      frames: 441000,
      durationSeconds: 10,
    },
  } satisfies AnalysisPayload & AudioAnalysis;

  it("the fixture literal above is the real wire shape (compile-time checked via satisfies)", () => {
    expect(emitted.filePath).toBe("/tmp/take.wav");
    expect(emitted.spectrum.bands.subBass).toBe(-30);
    expect(emitted.ffprobe.stream.channels).toBe(1);
    expect(emitted.loudness?.integratedLufs).toBe(-20);
    expect(emitted.decode.durationSource).toBe("stream");
    expect(emitted.channels.perChannel[0].index).toBe(1);
    expect(emitted.clip.events).toBe(2);
    expect(conforms).toBeNull();
  });
});
