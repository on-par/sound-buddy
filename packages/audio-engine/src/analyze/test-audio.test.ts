import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  seededRandom,
  whiteNoise,
  pinkNoise,
  sine,
  silence,
  rmsDbfs,
  peakDbfs,
  scaleToRmsDbfs,
  insertFullScaleRun,
  encodeWav,
  writeWav,
  toolAvailable,
  ffmpegHasEncoder,
  mediaToolsRequired,
  skipWithoutTool,
  spectrumPython,
  CHANNEL_MASK_7_1,
} from "./test-audio.js";

describe("seeded generators", () => {
  it("repeat exactly for the same seed and differ across seeds", () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    const c = seededRandom(8);
    const seqA = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(seqA);
    expect([c(), c(), c()]).not.toEqual(seqA);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it("white noise stays inside full scale and is deterministic", () => {
    const n = whiteNoise(4096, 1);
    expect(Array.from(n)).toEqual(Array.from(whiteNoise(4096, 1)));
    expect(peakDbfs(n)).toBeLessThanOrEqual(0);
    expect(rmsDbfs(n)).toBeCloseTo(-4.77, 0);
  });

  it("pink noise is deterministic and carries more energy in its first half spectrum than white noise", () => {
    const p = pinkNoise(48000, 3);
    expect(Array.from(p.slice(0, 64))).toEqual(Array.from(pinkNoise(48000, 3).slice(0, 64)));
    const diffs = (x: Float32Array) => {
      let d = 0;
      for (let i = 1; i < x.length; i++) d += (x[i] - x[i - 1]) ** 2;
      return d / x.length;
    };
    const pinkScaled = scaleToRmsDbfs(p, -20);
    const whiteScaled = scaleToRmsDbfs(whiteNoise(48000, 3), -20);
    expect(diffs(pinkScaled)).toBeLessThan(diffs(whiteScaled) / 4);
  });

  it("sine has the requested amplitude and silence is exact zero", () => {
    const s = sine(48000, 1000, 48000, 0.5);
    expect(peakDbfs(s)).toBeCloseTo(-6.02, 1);
    expect(rmsDbfs(s)).toBeCloseTo(-9.03, 1);
    const z = silence(100);
    expect(z.every((v) => v === 0)).toBe(true);
    expect(rmsDbfs(z)).toBe(-Infinity);
    expect(peakDbfs(z)).toBe(-Infinity);
    expect(rmsDbfs(new Float32Array(0))).toBe(-Infinity);
  });

  it("scales to a target RMS and inserts clamped full scale runs", () => {
    expect(rmsDbfs(scaleToRmsDbfs(pinkNoise(10000, 5), -33))).toBeCloseTo(-33, 3);
    const run = insertFullScaleRun(silence(10), 8, 5);
    expect(Array.from(run)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
  });
});

describe("encodeWav", () => {
  it("writes an interleaved float32 RIFF file with the right header numbers", () => {
    const buf = encodeWav([Float32Array.from([0.5, -0.25]), Float32Array.from([0, 1])], 48000);
    expect(buf.toString("ascii", 0, 4)).toBe("RIFF");
    expect(buf.toString("ascii", 8, 12)).toBe("WAVE");
    expect(buf.readUInt16LE(20)).toBe(3);
    expect(buf.readUInt16LE(22)).toBe(2);
    expect(buf.readUInt32LE(24)).toBe(48000);
    expect(buf.readUInt32LE(28)).toBe(48000 * 8);
    expect(buf.readUInt16LE(34)).toBe(32);
    expect(buf.readUInt32LE(40)).toBe(16);
    expect(buf.length).toBe(44 + 16);
    expect([buf.readFloatLE(44), buf.readFloatLE(48), buf.readFloatLE(52), buf.readFloatLE(56)]).toEqual([0.5, 0, -0.25, 1]);
  });

  it("writes a WAVE_FORMAT_EXTENSIBLE header with the channel mask when one is given", () => {
    const eight = Array.from({ length: 8 }, () => Float32Array.from([0.25]));
    const buf = encodeWav(eight, 48000, "f32", CHANNEL_MASK_7_1);
    expect(buf.readUInt32LE(16)).toBe(40);
    expect(buf.readUInt16LE(20)).toBe(0xfffe);
    expect(buf.readUInt16LE(22)).toBe(8);
    expect(buf.readUInt16LE(36)).toBe(22);
    expect(buf.readUInt32LE(40)).toBe(0x63f);
    expect(buf.readUInt16LE(44)).toBe(3);
    expect(buf.toString("ascii", 60, 64)).toBe("data");
    expect(buf.readUInt32LE(64)).toBe(32);
    expect(buf.length).toBe(68 + 32);
    expect(buf.readFloatLE(68)).toBe(0.25);
  });

  it("writes clamped 16 bit PCM", () => {
    const buf = encodeWav([Float32Array.from([1.5, -1, 0.5])], 44100, "s16");
    expect(buf.readUInt16LE(20)).toBe(1);
    expect(buf.readUInt16LE(34)).toBe(16);
    expect([buf.readInt16LE(44), buf.readInt16LE(46), buf.readInt16LE(48)]).toEqual([32767, -32767, 16384]);
  });

  it("rejects no channels and ragged channels", () => {
    expect(() => encodeWav([], 48000)).toThrow();
    expect(() => encodeWav([new Float32Array(2), new Float32Array(3)], 48000)).toThrow();
  });

  it("writeWav puts the encoded bytes on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sb-test-audio-"));
    try {
      const path = await writeWav(join(dir, "x.wav"), [silence(4)], 8000, "s16");
      const bytes = await readFile(path);
      expect(bytes.length).toBe(44 + 8);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("tool gating", () => {
  it("toolAvailable reports a real binary and a missing one", () => {
    expect(toolAvailable("node", ["--version"])).toBe(true);
    expect(toolAvailable("/nonexistent/tool-bin", [])).toBe(false);
  });

  it("ffmpegHasEncoder is false for a missing binary and for an unknown encoder", () => {
    expect(ffmpegHasEncoder("aac", "/nonexistent/ffmpeg-bin")).toBe(false);
    expect(ffmpegHasEncoder("no_such_encoder_name")).toBe(false);
  });

  it("SB_REQUIRE_MEDIA_TOOLS=1 turns a skip into a run", () => {
    expect(mediaToolsRequired({ SB_REQUIRE_MEDIA_TOOLS: "1" })).toBe(true);
    expect(mediaToolsRequired({})).toBe(false);
    expect(skipWithoutTool(false, {})).toBe(true);
    expect(skipWithoutTool(false, { SB_REQUIRE_MEDIA_TOOLS: "1" })).toBe(false);
    expect(skipWithoutTool(true, {})).toBe(false);
  });

  it("spectrumPython skips missing candidates and returns null when none qualify", () => {
    expect(spectrumPython("/nonexistent-root", ["/nonexistent/python3", "/nonexistent/other"])).toBeNull();
    expect(spectrumPython("/nonexistent-root", ["node"])).toBeNull();
  });
});
