import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeAudio } from "../analyze/orchestrate.js";
import { evaluateRules } from "../analyze/rules.js";
import { scaleToRmsDbfs, whiteNoise, writeWav, toolAvailable, skipWithoutTool, spectrumPython } from "../analyze/test-audio.js";
import { BYRNE_1994_LTASS_THIRD_OCTAVE_DB, bandTargetsFromProfile, getProfile, type BandTargets } from "./index.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SPECTRUM_SCRIPT = fileURLToPath(new URL("../../scripts/spectrum.py", import.meta.url));
const LEVELS_SCRIPT = fileURLToPath(new URL("../../scripts/levels.py", import.meta.url));
const PYTHON = spectrumPython(REPO_ROOT);
const HAS_TOOLS =
  toolAvailable("ffmpeg", ["-version"]) && toolAvailable("ffprobe", ["-version"]) && toolAvailable("sox", ["--version"]) && PYTHON !== null;

const RATE = 48000;
const SECONDS = 20;
const SOURCE_RMS_DBFS = -20;
const SEED = 1869;
const FILTER_DELAY_S = 0.1;
const LOWEST_HZ = 20;
const HIGHEST_HZ = 24000;
const MEDIA_TIMEOUT = 120_000;
const BAND_BALANCE_HOT_DIFF_DB = 12;

function ltassGainEntries(): string {
  const density = BYRNE_1994_LTASS_THIRD_OCTAVE_DB.map(([f, l]) => [f, l - 10 * Math.log10(f)] as const);
  const peak = Math.max(...density.map(([, d]) => d));
  const rel = density.map(([f, d]) => [f, d - peak] as const);
  const points = [[LOWEST_HZ, rel[0][1]] as const, ...rel, [HIGHEST_HZ, rel[rel.length - 1][1]] as const];
  return points.map(([f, g]) => `entry(${f},${g.toFixed(2)})`).join(";");
}

function maxBandDiff(bands: Record<string, number>, targets: BandTargets): number {
  const keys = Object.keys(targets) as Array<keyof BandTargets>;
  return Math.max(
    ...keys.map((k) => {
      const others = keys.filter((o) => o !== k).map((o) => bands[o] - targets[o]);
      return bands[k] - targets[k] - others.reduce((a, b) => a + b, 0) / others.length;
    }),
  );
}

describe.skipIf(skipWithoutTool(HAS_TOOLS))("LTASS shaped noise graded against the speech targets (#1869, real tools)", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-ltass-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has no band imbalance and fires no tonal symptom", { timeout: MEDIA_TIMEOUT }, async () => {
    const white = await writeWav(join(dir, "white.wav"), [scaleToRmsDbfs(whiteNoise(RATE * SECONDS, SEED), SOURCE_RMS_DBFS)], RATE);
    const shaped = join(dir, "ltass.wav");
    const made = spawnSync("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-i",
      white,
      "-af",
      `firequalizer=gain_entry='${ltassGainEntries()}':scale=loglog:delay=${FILTER_DELAY_S}`,
      "-c:a",
      "pcm_f32le",
      "-f",
      "wav",
      shaped,
    ]);
    expect(made.status).toBe(0);

    const a = await analyzeAudio(shaped, {
      spectrum: { scriptPath: SPECTRUM_SCRIPT, python: PYTHON ?? "python3" },
      levels: { scriptPath: LEVELS_SCRIPT, python: PYTHON ?? "python3" },
      scratchDir: dir,
    });
    const curve = a.spectrum.curve;
    expect(curve?.db).toHaveLength(48);

    for (const id of ["speech-podcast", "broadcast"]) {
      const profile = getProfile(id)!;
      expect(maxBandDiff(a.spectrum.bands, bandTargetsFromProfile(profile))).toBeLessThanOrEqual(BAND_BALANCE_HOT_DIFF_DB);
      expect(evaluateRules(curve, undefined, { baseline: profile }).map((r) => r.rule.id)).toEqual([]);
    }
  });
});
