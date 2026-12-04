import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, symlink, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCRATCH_DIR_NAME,
  STALE_SCRATCH_MS,
  defaultScratchDir,
  scratchFilePath,
  staleScratchFiles,
  prepareScratchDir,
  removeScratchFile,
  buildScanArgs,
  buildPanFilter,
  channelMeanFilter,
  buildDecodeArgs,
  buildPacketArgs,
  parseFinalTimeSeconds,
  estimateScratchBytes,
  assertScratchSpace,
  expectedDuration,
  durationsAgree,
  isEstimatedDurationFormat,
  decodeToScratch,
} from "./decode.js";
import { probeAudio, type ProbeResult } from "./ffprobe.js";
import { AnalysisError, isAnalysisError } from "./errors.js";
import type { FfprobeResult } from "../types.js";
import { pinkNoise, scaleToRmsDbfs, silence, sine, writeWav, toolAvailable, skipWithoutTool, ffmpegHasEncoder } from "./test-audio.js";
import { execFileWithTimeout, SubprocessTimeoutError } from "./timeout.js";

// Passthrough spy: the real-ffmpeg suites below run the real subprocess, and the
// tool-free suite queues fake ffmpeg results so CI covers decodeToScratch even
// on a runner without ffmpeg.
vi.mock("./timeout.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./timeout.js")>();
  return { ...actual, execFileWithTimeout: vi.fn(actual.execFileWithTimeout) };
});

const HAS_FFMPEG = toolAvailable("ffmpeg", ["-version"]) && toolAvailable("ffprobe", ["-version"]);
const HAS_VIDEO_ENCODER = HAS_FFMPEG && ffmpegHasEncoder("mpeg4");
const MEDIA_TIMEOUT = 60_000;
const RATE = 48000;

function probeOf(over: { formatName?: string; formatDuration?: number; streamDuration?: number | null; channels?: number; sampleRate?: number }): FfprobeResult {
  return {
    format: {
      filename: "/x",
      formatName: over.formatName ?? "wav",
      formatLongName: "x",
      durationSeconds: over.formatDuration ?? 0,
      sizeBytes: 0,
      bitRate: 0,
      tags: {},
    },
    stream: {
      codecName: "pcm_s16le",
      codecLongName: "x",
      channels: over.channels ?? 1,
      channelLayout: "mono",
      sampleRate: over.sampleRate ?? RATE,
      bitDepth: 16,
      bitRate: null,
      durationSeconds: over.streamDuration === undefined ? null : over.streamDuration,
    },
  };
}

function codeOf(err: unknown): string | null {
  return isAnalysisError(err) ? err.code : null;
}

describe("scratch naming and sweeping", () => {
  it("lives in a sound-buddy-analysis directory under the temp dir with a random sb-analysis name", () => {
    expect(defaultScratchDir("/var/tmp")).toBe(join("/var/tmp", SCRATCH_DIR_NAME));
    expect(SCRATCH_DIR_NAME).toBe("sound-buddy-analysis");
    const p = scratchFilePath("/d", () => "abc123");
    expect(p).toBe(join("/d", "sb-analysis-abc123.wav"));
    const a = scratchFilePath("/d");
    const b = scratchFilePath("/d");
    expect(a).not.toBe(b);
    expect(a).toMatch(/\/d\/sb-analysis-[0-9a-f]+\.wav$/);
  });

  it("selects only our own scratch files older than six hours", () => {
    const now = 100 * STALE_SCRATCH_MS;
    expect(STALE_SCRATCH_MS).toBe(6 * 60 * 60 * 1000);
    const names = staleScratchFiles(
      [
        { name: "sb-analysis-old.wav", mtimeMs: now - STALE_SCRATCH_MS - 1 },
        { name: "sb-analysis-new.wav", mtimeMs: now - 1000 },
        { name: "other-old.wav", mtimeMs: 0 },
        { name: "sb-analysis-edge.wav", mtimeMs: now - STALE_SCRATCH_MS },
      ],
      now,
    );
    expect(names).toEqual(["sb-analysis-old.wav"]);
  });

  it("prepareScratchDir creates the directory and deletes stale leftovers only", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-decode-prep-"));
    try {
      const dir = join(root, "nested", SCRATCH_DIR_NAME);
      await prepareScratchDir(dir);
      expect(await readdir(dir)).toEqual([]);
      const old = join(dir, "sb-analysis-crash.wav");
      const fresh = join(dir, "sb-analysis-live.wav");
      const foreign = join(dir, "keep-me.txt");
      for (const f of [old, fresh, foreign]) await writeFile(f, "x");
      const longAgo = new Date(Date.now() - STALE_SCRATCH_MS - 60_000);
      await utimes(old, longAgo, longAgo);
      await utimes(foreign, longAgo, longAgo);
      await mkdir(join(dir, "sb-analysis-dir.wav"));
      await prepareScratchDir(dir);
      expect((await readdir(dir)).sort()).toEqual(["keep-me.txt", "sb-analysis-dir.wav", "sb-analysis-live.wav"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("best effort scratch cleanup", () => {
  it("skips a dangling entry and leaves a stale file it cannot delete, without throwing", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-decode-locked-"));
    const dir = join(root, SCRATCH_DIR_NAME);
    try {
      await mkdir(dir);
      await symlink(join(root, "missing-target"), join(dir, "sb-analysis-dangling.wav"));
      const stale = join(dir, "sb-analysis-stale.wav");
      await writeFile(stale, "x");
      const longAgo = new Date(Date.now() - STALE_SCRATCH_MS - 60_000);
      await utimes(stale, longAgo, longAgo);
      await chmod(dir, 0o555);
      await expect(prepareScratchDir(dir)).resolves.toBeUndefined();
      await expect(removeScratchFile(stale)).resolves.toBeUndefined();
      expect((await readdir(dir)).sort()).toEqual(["sb-analysis-dangling.wav", "sb-analysis-stale.wav"]);
    } finally {
      await chmod(dir, 0o755).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removeScratchFile deletes a file and ignores one that is already gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-decode-rm-"));
    try {
      const f = join(root, "sb-analysis-x.wav");
      await writeFile(f, "x");
      await removeScratchFile(f);
      await removeScratchFile(f);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ffmpeg argument builders", () => {
  it("scan pass maps the first audio stream into per channel astats with a null sink", () => {
    expect(buildScanArgs("/in/take.mp3")).toEqual([
      "-nostdin", "-hide_banner", "-nostats",
      "-i", "/in/take.mp3",
      "-map", "0:a:0", "-vn",
      "-af", "astats=measure_overall=none:measure_perchannel=Peak_level+RMS_level",
      "-f", "null", "-",
    ]);
  });

  it("pan filter: none when every channel is active and there are at most two", () => {
    expect(buildPanFilter([1], 1)).toBeNull();
    expect(buildPanFilter([1, 2], 2)).toBeNull();
  });

  it("pan filter: explicit unity routing for one, two and N active channels, 0 based", () => {
    expect(buildPanFilter([3], 8)).toBe("pan=mono|c0=c2");
    expect(buildPanFilter([2], 2)).toBe("pan=mono|c0=c1");
    expect(buildPanFilter([1, 2], 8)).toBe("pan=stereo|c0=c0|c1=c1");
    expect(buildPanFilter([2, 5], 6)).toBe("pan=stereo|c0=c1|c1=c4");
    expect(buildPanFilter([1, 3, 4], 8)).toBe("pan=3c|c0=c0|c1=c2|c2=c3");
    expect(buildPanFilter([1, 2, 3], 3)).toBe("pan=3c|c0=c0|c1=c1|c2=c2");
  });

  it("channel mean filter averages N channels into mono with equal weights", () => {
    const f = channelMeanFilter(3);
    expect(f.startsWith("pan=mono|c0=")).toBe(true);
    const terms = f.slice("pan=mono|c0=".length).split("+");
    expect(terms.map((t) => t.split("*")[1])).toEqual(["c0", "c1", "c2"]);
    const weights = terms.map((t) => Number(t.split("*")[0]));
    for (const w of weights) expect(w).toBeCloseTo(1 / 3, 6);
  });

  it("decode pass writes float32 WAV with RF64 when needed, never -ac", () => {
    const withPan = buildDecodeArgs("/in/a.m4a", "/s/sb.wav", "pan=mono|c0=c2");
    expect(withPan).toEqual([
      "-nostdin", "-hide_banner", "-nostats", "-v", "error",
      "-i", "/in/a.m4a",
      "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-af", "pan=mono|c0=c2",
      "-c:a", "pcm_f32le", "-rf64", "auto", "-f", "wav", "/s/sb.wav",
    ]);
    const plain = buildDecodeArgs("/in/a.wav", "/s/sb.wav", null);
    expect(plain).not.toContain("-af");
    expect(plain).not.toContain("-ac");
    expect(plain.slice(-7)).toEqual(["-c:a", "pcm_f32le", "-rf64", "auto", "-f", "wav", "/s/sb.wav"]);
  });

  it("packet pass copies the first audio stream to a null sink", () => {
    expect(buildPacketArgs("/in/a.mp3")).toEqual([
      "-nostdin", "-hide_banner", "-nostats", "-i", "/in/a.mp3", "-map", "0:a:0", "-c", "copy", "-f", "null", "-",
    ]);
  });

  it("reads the final time= of an ffmpeg run in seconds", () => {
    expect(parseFinalTimeSeconds("size=N/A time=00:00:01.50 x\nsize=N/A time=01:02:03.25 bitrate=N/A")).toBeCloseTo(3723.25, 6);
    expect(parseFinalTimeSeconds("no timing here")).toBeNull();
    expect(parseFinalTimeSeconds("time=N/A")).toBeNull();
  });
});

describe("scratch space and duration rules", () => {
  it("estimates float32 bytes from duration, rate and active channels", () => {
    expect(estimateScratchBytes(10, 48000, 2)).toBe(10 * 48000 * 2 * 4);
    expect(estimateScratchBytes(Number.NaN, 48000, 2)).toBe(0);
  });

  it("needs 1.1 times the estimate free", () => {
    expect(() => assertScratchSpace(1000, 1100)).not.toThrow();
    let caught: unknown = null;
    try {
      assertScratchSpace(1000, 1099);
    } catch (err) {
      caught = err;
    }
    expect(codeOf(caught)).toBe("insufficient_scratch_space");
    expect(isAnalysisError(caught) && caught.details).toEqual({ requiredBytes: 1100, availableBytes: 1099 });
  });

  it("expected duration prefers the stream, then the format", () => {
    expect(expectedDuration(probeOf({ streamDuration: 59.5, formatDuration: 61 }))).toEqual({ seconds: 59.5, source: "stream" });
    expect(expectedDuration(probeOf({ streamDuration: null, formatDuration: 61 }))).toEqual({ seconds: 61, source: "format" });
  });

  it("tolerance is the larger of one second and one percent", () => {
    expect(durationsAgree(60, 59.1)).toBe(true);
    expect(durationsAgree(60, 58.9)).toBe(false);
    expect(durationsAgree(3600, 3565)).toBe(true);
    expect(durationsAgree(3600, 3563)).toBe(false);
  });

  it("estimated duration formats are recognized from comma separated format names", () => {
    for (const f of ["mp3", "aac", "ac3", "eac3", "dts", "amr"]) expect(isEstimatedDurationFormat(f)).toBe(true);
    expect(isEstimatedDurationFormat("mov,mp4,m4a,3gp,3g2,mj2")).toBe(false);
    expect(isEstimatedDurationFormat("wav")).toBe(false);
    expect(isEstimatedDurationFormat("x,mp3")).toBe(true);
  });
});

describe.skipIf(skipWithoutTool(HAS_FFMPEG))("decodeToScratch (real ffmpeg)", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-decode-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function tenSecondTone(): Promise<string> {
    return writeWav(join(dir, "tone.wav"), [sine(10 * RATE, 1000, RATE, 0.1)], RATE);
  }

  function fakeOriginal(fake: Partial<Parameters<typeof probeOf>[0]>) {
    return async (path: string, opts: Parameters<typeof probeAudio>[1]): Promise<ProbeResult> => {
      const real = await probeAudio(path, opts);
      if (path.includes("sb-analysis-")) return real;
      return { ...real, ffprobe: probeOf({ channels: real.ffprobe.stream.channels, ...fake }) };
    };
  }

  it("rejects duration_mismatch with both numbers when the decode is shorter than the probe", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-a.wav"), {
      probe: fakeOriginal({ formatName: "wav", formatDuration: 30, streamDuration: 30 }),
    }).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("duration_mismatch");
    const details = isAnalysisError(caught) ? caught.details : {};
    expect(details.expectedSeconds).toBe(30);
    expect(details.decodedSeconds).toBeCloseTo(10, 2);
  });

  it("accepts an estimated duration format when the demuxed packet duration agrees", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    const decoded = await decodeToScratch(src, join(dir, "sb-analysis-b.wav"), {
      probe: fakeOriginal({ formatName: "mp3", formatDuration: 30, streamDuration: null }),
    });
    expect(decoded.decode.durationSource).toBe("packets");
    expect(decoded.decode.probeDurationSeconds).toBe(30);
    expect(decoded.decode.decodedDurationSeconds).toBeCloseTo(10, 2);
  });

  it("still rejects an estimated duration format when the packets disagree too", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    const realProbe = fakeOriginal({ formatName: "mp3", formatDuration: 30 });
    let scratchCalls = 0;
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-c.wav"), {
      probe: async (path, opts) => {
        const r = await realProbe(path, opts);
        if (!path.includes("sb-analysis-")) return r;
        scratchCalls++;
        return { ...r, ffprobe: { ...r.ffprobe, stream: { ...r.ffprobe.stream, durationSeconds: 4 } } };
      },
    }).catch((err) => (caught = err));
    expect(scratchCalls).toBe(1);
    expect(codeOf(caught)).toBe("duration_mismatch");
  });

  it("rejects insufficient_scratch_space before decoding, from the injected free space", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-d.wav"), { freeBytes: async () => 1000 }).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("insufficient_scratch_space");
    expect((await readdir(dir)).sort()).toEqual(["tone.wav"]);
  });

  it("measures free space on the scratch directory by default and decodes a plain mono file without a filter", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    const stages: string[] = [];
    const decoded = await decodeToScratch(src, join(dir, "sb-analysis-e.wav"), { onStage: (s) => stages.push(s) });
    expect(stages).toEqual(["ffprobe", "decode"]);
    expect(decoded.channels).toMatchObject({ count: 1, active: [1], mode: "mono" });
    expect(decoded.decode).toMatchObject({ container: "wav", codec: "pcm_f32le", sampleRate: RATE, durationSource: "stream", audioStreamCount: 1 });
    const scratch = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,channels", "-of", "csv=p=0", join(dir, "sb-analysis-e.wav")], { encoding: "utf8" });
    expect(scratch.stdout.trim()).toBe("pcm_f32le,1");
  });

  it("rejects no_active_channels for an all silent file and writes no scratch file", { timeout: MEDIA_TIMEOUT }, async () => {
    const quiet = scaleToRmsDbfs(pinkNoise(2 * RATE, 9), -95);
    const src = await writeWav(join(dir, "quiet.wav"), [quiet, silence(2 * RATE)], RATE);
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-f.wav"), {}).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("no_active_channels");
    expect((await readdir(dir)).sort()).toEqual(["quiet.wav"]);
  });

  it("a WAV header with no samples rejects as decode_failed", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await writeWav(join(dir, "empty.wav"), [new Float32Array(0)], RATE, "s16");
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-k.wav"), {}).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("decode_failed");
  });

  it("a text file named .wav rejects as decode_failed", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = join(dir, "notes.wav");
    await writeFile(src, "this is a text file, not audio\n");
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-g.wav"), {}).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("decode_failed");
  });

  it("a missing ffmpeg binary surfaces as a tool error, not an analysis code", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-h.wav"), { bin: "/nonexistent/ffmpeg-bin" }).catch((err) => (caught = err));
    expect(caught).toBeInstanceOf(Error);
    expect(codeOf(caught)).toBeNull();
  });

  it("an aborted signal rejects as an abort, not an analysis code", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = await tenSecondTone();
    const controller = new AbortController();
    controller.abort();
    let caught: { name?: string } | null = null;
    await decodeToScratch(src, join(dir, "sb-analysis-i.wav"), { signal: controller.signal }).catch((err) => (caught = err));
    expect(caught).not.toBeNull();
    expect(codeOf(caught)).toBeNull();
    expect(caught!.name).toBe("AbortError");
  });

  it.skipIf(skipWithoutTool(HAS_VIDEO_ENCODER))("a video file with no audio stream rejects no_audio_stream", { timeout: MEDIA_TIMEOUT }, async () => {
    const src = join(dir, "picture.mp4");
    const made = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=32x32:d=1", "-c:v", "mpeg4", src]);
    expect(made.status).toBe(0);
    let caught: unknown = null;
    await decodeToScratch(src, join(dir, "sb-analysis-j.wav"), {}).catch((err) => (caught = err));
    expect(codeOf(caught)).toBe("no_audio_stream");
  });
});

describe("decodeToScratch (fake ffmpeg and probe, no tools needed)", () => {
  const exec = vi.mocked(execFileWithTimeout);
  const SRC = "/in/take.wav";
  const SCRATCH_DIR = tmpdir();
  const SCRATCH = join(SCRATCH_DIR, "sb-analysis-fake.wav");
  const BIG_DISK = async (): Promise<number> => Number.MAX_SAFE_INTEGER;

  function astats(levels: Array<[rms: number, peak: number]>): string {
    return levels
      .map(([rms, peak], i) => `[Parsed_astats_0 @ 0x1] Channel: ${i + 1}\n[Parsed_astats_0 @ 0x1] Peak level dB: ${peak}\n[Parsed_astats_0 @ 0x1] RMS level dB: ${rms}`)
      .join("\n");
  }

  function probeSeq(original: FfprobeResult, decodedSeconds: number) {
    const calls: string[] = [];
    const probe = async (path: string): Promise<ProbeResult> => {
      calls.push(path);
      if (path === SRC) return { ffprobe: original, audioStreamCount: 2 };
      return { ffprobe: probeOf({ streamDuration: decodedSeconds, formatDuration: decodedSeconds }), audioStreamCount: 1 };
    };
    return { probe, calls };
  }

  function queue(...stderrs: string[]): void {
    for (const stderr of stderrs) exec.mockResolvedValueOnce({ stdout: "", stderr });
  }

  async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
    return p.then(() => null, (err: unknown) => err);
  }

  beforeEach(() => {
    exec.mockReset();
  });

  it("scans, pans the live channels into scratch and returns the original probe with per channel activity", async () => {
    const original = probeOf({ formatName: "wav", streamDuration: 10, channels: 3 });
    const { probe, calls } = probeSeq(original, 10);
    queue(astats([[-90, -80], [-20, -6], [-95, -85]]), "");
    const stages: string[] = [];

    const decoded = await decodeToScratch(SRC, SCRATCH, { bin: "ff", probe, freeBytes: BIG_DISK, onStage: (s) => stages.push(s) });

    expect(calls).toEqual([SRC, SCRATCH]);
    expect(stages).toEqual(["ffprobe", "decode"]);
    expect(exec.mock.calls.map((c) => [c[0], c[3]])).toEqual([["ff", "ffmpeg channel scan"], ["ff", "ffmpeg decode"]]);
    expect(exec.mock.calls[1][1]).toEqual(buildDecodeArgs(SRC, SCRATCH, "pan=mono|c0=c1"));
    expect(decoded.ffprobe).toBe(original);
    expect(decoded.decode).toEqual({
      container: "wav",
      codec: "pcm_s16le",
      sampleRate: RATE,
      probeDurationSeconds: 10,
      decodedDurationSeconds: 10,
      durationSource: "stream",
      audioStreamCount: 2,
    });
    expect(decoded.channels).toEqual({
      count: 3,
      layout: "mono",
      active: [2],
      mode: "mono",
      perChannel: [
        { index: 1, rmsDbfs: -90, peakDbfs: -80, active: false },
        { index: 2, rmsDbfs: -20, peakDbfs: -6, active: true },
        { index: 3, rmsDbfs: -95, peakDbfs: -85, active: false },
      ],
    });
  });

  it("measures free space on the scratch directory itself when none is injected", async () => {
    const { probe } = probeSeq(probeOf({ formatDuration: 1 }), 1);
    queue(astats([[-20, -6]]), "");
    const decoded = await decodeToScratch(SRC, SCRATCH, { probe });
    expect(decoded.decode.durationSource).toBe("format");
    expect(exec.mock.calls[1][1]).toEqual(buildDecodeArgs(SRC, SCRATCH, null));
  });

  it("rejects decode_failed when the scan prints no channel levels", async () => {
    const { probe } = probeSeq(probeOf({ streamDuration: 10 }), 10);
    queue("nothing useful");
    expect(codeOf(await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: BIG_DISK })))).toBe("decode_failed");
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("rejects no_active_channels before checking space or decoding", async () => {
    const { probe } = probeSeq(probeOf({ streamDuration: 10 }), 10);
    queue(astats([[-95, -85], [-99, -90]]));
    let spaceChecked = false;
    const freeBytes = async (): Promise<number> => {
      spaceChecked = true;
      return Number.MAX_SAFE_INTEGER;
    };
    expect(codeOf(await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes })))).toBe("no_active_channels");
    expect(spaceChecked).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("rejects insufficient_scratch_space from the injected free space before decoding", async () => {
    const { probe } = probeSeq(probeOf({ streamDuration: 10 }), 10);
    queue(astats([[-20, -6]]));
    const err = await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: async () => 1000 }));
    expect(codeOf(err)).toBe("insufficient_scratch_space");
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("rejects duration_mismatch for a non estimated format without a packet pass", async () => {
    const { probe } = probeSeq(probeOf({ formatName: "wav", streamDuration: 30 }), 10);
    queue(astats([[-20, -6]]), "");
    const err = await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: BIG_DISK }));
    expect(codeOf(err)).toBe("duration_mismatch");
    expect(isAnalysisError(err) && err.details).toEqual({ expectedSeconds: 30, decodedSeconds: 10 });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("accepts an estimated format when the packet pass agrees with the decode", async () => {
    const { probe } = probeSeq(probeOf({ formatName: "mp3", formatDuration: 30 }), 10);
    queue(astats([[-20, -6]]), "", "size=N/A time=00:00:10.02 bitrate=N/A");
    const decoded = await decodeToScratch(SRC, SCRATCH, { bin: "ff", probe, freeBytes: BIG_DISK });
    expect(decoded.decode.durationSource).toBe("packets");
    expect(exec.mock.calls[2].slice(0, 2)).toEqual(["ff", buildPacketArgs(SRC)]);
    expect(exec.mock.calls[2][3]).toBe("ffmpeg packet duration");
  });

  it("rejects an estimated format when the packet pass prints no time or disagrees", async () => {
    for (const packetStderr of ["no timing", "time=00:00:30.00"]) {
      exec.mockReset();
      const { probe } = probeSeq(probeOf({ formatName: "mp3", formatDuration: 30 }), 10);
      queue(astats([[-20, -6]]), "", packetStderr);
      expect(codeOf(await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: BIG_DISK })))).toBe("duration_mismatch");
    }
  });

  it("wraps an unknown subprocess failure as decode_failed with the cause", async () => {
    const { probe } = probeSeq(probeOf({ streamDuration: 10 }), 10);
    const boom = new Error("ffmpeg exited 1");
    exec.mockRejectedValueOnce(boom);
    const err = await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: BIG_DISK }));
    expect(codeOf(err)).toBe("decode_failed");
    expect((err as Error).cause).toBe(boom);
  });

  it("passes a missing binary, a timeout, an abort and an analysis error through unchanged", async () => {
    const enoent = Object.assign(new Error("spawn ff ENOENT"), { code: "ENOENT" });
    const timeout = new SubprocessTimeoutError("ffmpeg decode", 1);
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    for (const failure of [enoent, timeout, abort]) {
      exec.mockReset();
      const { probe } = probeSeq(probeOf({ streamDuration: 10 }), 10);
      queue(astats([[-20, -6]]));
      exec.mockRejectedValueOnce(failure);
      expect(await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe, freeBytes: BIG_DISK }))).toBe(failure);
    }
    const noStream = new AnalysisError("no_audio_stream");
    expect(await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe: () => Promise.reject(noStream) }))).toBe(noStream);
  });

  it("probes with ffprobe by default, so a missing ffprobe surfaces as a tool error", async () => {
    const enoent = Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" });
    exec.mockRejectedValueOnce(enoent);
    expect(await rejectionOf(decodeToScratch(SRC, SCRATCH, { ffprobeBin: "fp" }))).toBe(enoent);
    expect(exec.mock.calls[0][0]).toBe("fp");
  });

  it("wraps a null rejection as decode_failed", async () => {
    const err = await rejectionOf(decodeToScratch(SRC, SCRATCH, { probe: () => Promise.reject(null) }));
    expect(codeOf(err)).toBe("decode_failed");
  });
});
