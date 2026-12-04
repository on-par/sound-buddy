import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { amplitudeToDbfs, peakMinusRmsDb, runLevels } from "./levels.js";
import { DEFAULT_LEVELS_SCRIPT } from "./spectrum-script.js";
import { insertFullScaleRun, pinkNoise, scaleToRmsDbfs, sine, skipWithoutTool, spectrumPython, writeWav } from "./test-audio.js";

describe("levels: the sox peak-minus-RMS meaning", () => {
  it("peakMinusRmsDb is peak dBFS minus RMS dBFS", () => {
    expect(peakMinusRmsDb(-6, -9)).toBeCloseTo(3, 10);
    expect(Number.isNaN(peakMinusRmsDb(-Infinity, -Infinity))).toBe(true);
  });

  it("amplitudeToDbfs maps amplitude to dBFS and silence to -Infinity", () => {
    expect(amplitudeToDbfs(0.5)).toBeCloseTo(-6.0206, 3);
    expect(amplitudeToDbfs(1)).toBeCloseTo(0, 10);
    expect(amplitudeToDbfs(0)).toBe(-Infinity);
    expect(amplitudeToDbfs(-1)).toBe(-Infinity);
  });
});

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const PYTHON = spectrumPython(REPO_ROOT);
const RATE = 48000;
const TIMEOUT = 60_000;

describe.skipIf(skipWithoutTool(PYTHON !== null))("runLevels clip events (real python)", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-levels-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (path: string, env?: NodeJS.ProcessEnv) =>
    runLevels(path, { scriptPath: DEFAULT_LEVELS_SCRIPT, python: PYTHON ?? "python3", env: env ? { ...process.env, ...env } : undefined });

  it("two brief overs of 3 samples are 2 events with a longest run of 3 samples", { timeout: TIMEOUT }, async () => {
    let y = scaleToRmsDbfs(pinkNoise(10 * RATE, 3), -20);
    y = insertFullScaleRun(y, 2 * RATE, 3);
    y = insertFullScaleRun(y, 8 * RATE, 3);
    const clip = await run(await writeWav(join(dir, "brief.wav"), [y], RATE));
    expect(clip.events).toBe(2);
    expect(clip.longestRunSamples).toBe(3);
    expect(clip.longestRunMs).toBeCloseTo((3 / RATE) * 1000, 6);
    expect(clip.worst.map((w) => w.samples)).toEqual([3, 3]);
    expect(clip.worst[0].t).toBeCloseTo(2, 3);
    expect(clip.worst[1].t).toBeCloseTo(8, 3);
    expect(clip.durationSeconds).toBeCloseTo(10, 3);
  });

  it("200 short runs over the file are 200 events", { timeout: TIMEOUT }, async () => {
    let y = scaleToRmsDbfs(pinkNoise(20 * RATE, 4), -20);
    for (let i = 0; i < 200; i++) y = insertFullScaleRun(y, i * (RATE / 10) + 100, 3);
    const clip = await run(await writeWav(join(dir, "repeated.wav"), [y], RATE));
    expect(clip.events).toBe(200);
    expect(clip.totalClippedSamples).toBe(600);
  });

  it("a 20 s hard clip is one long run with total clipped time over 50 ms", { timeout: TIMEOUT }, async () => {
    const y = insertFullScaleRun(scaleToRmsDbfs(pinkNoise(25 * RATE, 5), -20), 2 * RATE, 20 * RATE);
    const clip = await run(await writeWav(join(dir, "sustained.wav"), [y], RATE));
    expect(clip.events).toBe(1);
    expect(clip.totalClippedMs).toBeGreaterThan(50);
    expect(clip.longestRunMs).toBeCloseTo(20_000, 3);
  });

  it("a -0.3 dBFS peak that never reaches full scale has no events", { timeout: TIMEOUT }, async () => {
    const y = sine(2 * RATE, 1000, RATE, 10 ** (-0.3 / 20));
    const clip = await run(await writeWav(join(dir, "near.wav"), [y], RATE));
    expect(clip.events).toBe(0);
    expect(clip.worst).toEqual([]);
  });

  it("a run across a block boundary counts once", { timeout: TIMEOUT }, async () => {
    const y = insertFullScaleRun(scaleToRmsDbfs(pinkNoise(RATE, 6), -20), 1022, 5);
    const clip = await run(await writeWav(join(dir, "straddle.wav"), [y], RATE), { SB_LEVELS_BLOCK_FRAMES: "1024" });
    expect(clip.events).toBe(1);
    expect(clip.longestRunSamples).toBe(5);
  });

  it("rejects a file that is not audio", { timeout: TIMEOUT }, async () => {
    const bogus = join(dir, "bogus.wav");
    await writeFile(bogus, "not audio");
    await expect(run(bogus)).rejects.toThrow();
  });
});
