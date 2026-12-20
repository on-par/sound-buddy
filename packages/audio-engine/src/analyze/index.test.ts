import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AnalyzeAudioOptions } from "./orchestrate.js";

const captured = vi.hoisted(() => ({ calls: [] as Array<{ path: string; opts: AnalyzeAudioOptions }> }));
const coreResult = vi.hoisted(() => ({ filePath: "/tmp/take.wav", loudness: null }));

vi.mock("./orchestrate.js", () => ({
  analyzeAudio: async (path: string, opts: AnalyzeAudioOptions) => {
    captured.calls.push({ path, opts });
    return coreResult;
  },
}));

import { analyzeAudio } from "./index.js";
import { DEFAULT_LEVELS_SCRIPT, DEFAULT_SPECTRUM_SCRIPT } from "./spectrum-script.js";

beforeEach(() => {
  captured.calls.length = 0;
});

describe("analyzeAudio (package entry)", () => {
  it("returns the core analysis unchanged", async () => {
    expect(await analyzeAudio("/tmp/take.wav")).toBe(coreResult);
  });

  it("injects DEFAULT_SPECTRUM_SCRIPT when the caller passes no spectrum option", async () => {
    await analyzeAudio("/tmp/take.wav");
    expect(captured.calls).toHaveLength(1);
    expect(captured.calls[0].path).toBe("/tmp/take.wav");
    expect(captured.calls[0].opts.spectrum).toEqual({ scriptPath: DEFAULT_SPECTRUM_SCRIPT });
  });

  it("lets a caller supplied spectrum.scriptPath override the default", async () => {
    await analyzeAudio("/tmp/take.wav", { spectrum: { scriptPath: "/custom.py", python: "/py" } });
    expect(captured.calls[0].opts.spectrum).toEqual({ scriptPath: "/custom.py", python: "/py" });
  });

  it("injects DEFAULT_LEVELS_SCRIPT when the caller passes no levels option", async () => {
    await analyzeAudio("/tmp/take.wav");
    expect(captured.calls[0].opts.levels).toEqual({ scriptPath: DEFAULT_LEVELS_SCRIPT });
  });

  it("lets a caller supplied levels option override the default", async () => {
    await analyzeAudio("/tmp/take.wav", { levels: { scriptPath: "/levels.py", python: "/py" } });
    expect(captured.calls[0].opts.levels).toEqual({ scriptPath: "/levels.py", python: "/py" });
  });

  it("passes every other option through untouched", async () => {
    const signal = new AbortController().signal;
    await analyzeAudio("/tmp/take.wav", {
      noSpectrum: true,
      sox: { bin: "/opt/custom/sox" },
      ffprobe: { bin: "/opt/custom/ffprobe" },
      decode: { bin: "/opt/custom/ffmpeg" },
      scratchDir: "/scratch",
      signal,
    });
    expect(captured.calls[0].opts).toMatchObject({
      noSpectrum: true,
      sox: { bin: "/opt/custom/sox" },
      ffprobe: { bin: "/opt/custom/ffprobe" },
      decode: { bin: "/opt/custom/ffmpeg" },
      scratchDir: "/scratch",
      signal,
    });
  });
});
