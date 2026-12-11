import { runSox, type RunSoxOptions } from "./sox.js";
import { runLevels, type RunLevelsOptions } from "./run-levels.js";
import type { RunFfprobeOptions } from "./ffprobe.js";
import { runSpectrum, type RunSpectrumOptions } from "./spectrum.js";
import { runEbur128, type RunEbur128Options } from "./ebur128.js";
import { isAbortError } from "./timeout.js";
import {
  channelMeanFilter,
  decodeToScratch,
  defaultScratchDir,
  prepareScratchDir,
  removeScratchFile,
  scratchFilePath,
  type DecodeToScratchOptions,
} from "./decode.js";
import type { AudioAnalysis, ChannelActivity, LoudnessStats, SpectrumResult } from "../types.js";

export type AnalyzeStage = "decode" | "sox" | "levels" | "ffprobe" | "spectrum" | "ebur128";

export type AnalyzeDecodeOptions = Pick<DecodeToScratchOptions, "bin" | "probe" | "freeBytes">;

export interface AnalyzeAudioOptions {
  sox?: RunSoxOptions;
  ffprobe?: RunFfprobeOptions;
  spectrum?: RunSpectrumOptions;
  levels?: RunLevelsOptions;
  ebur128?: RunEbur128Options;
  decode?: AnalyzeDecodeOptions;
  scratchDir?: string;
  signal?: AbortSignal;
  noSpectrum?: boolean;
  onProgress?: (stage: AnalyzeStage) => void;
  onEbur128Error?: (err: unknown) => void;
}

/** dBFS floor used for every band when spectral analysis is skipped (noSpectrum). */
const SILENT_BAND_DBFS = -120;

const SILENT_SPECTRUM: SpectrumResult = {
  bands: {
    subBass: SILENT_BAND_DBFS,
    bass: SILENT_BAND_DBFS,
    lowMid: SILENT_BAND_DBFS,
    mid: SILENT_BAND_DBFS,
    highMid: SILENT_BAND_DBFS,
    presence: SILENT_BAND_DBFS,
    brilliance: SILENT_BAND_DBFS,
  },
  spectralCentroid: 0,
  spectralRolloff85: 0,
  dynamicRange: 0,
};

// spectrum?: RunSpectrumOptions can't itself require scriptPath — it's legitimately
// omitted when noSpectrum is true — so TS can't statically catch a caller who
// forgets scriptPath while leaving noSpectrum false. This is the one runtime
// check standing in for that: it turns a missing scriptPath into an actionable
// error here instead of an opaque TypeError from execFile deep inside runSpectrum.
function requireSpectrumOpts(opts: AnalyzeAudioOptions): RunSpectrumOptions {
  if (!opts.spectrum) {
    throw new Error(
      "analyzeAudio: opts.spectrum.scriptPath is required unless opts.noSpectrum is true",
    );
  }
  return { ...opts.spectrum, signal: opts.signal ?? opts.spectrum.signal };
}

async function measureLoudness(
  scratchPath: string,
  channels: ChannelActivity,
  ebur128Opts: RunEbur128Options,
): Promise<LoudnessStats> {
  if (channels.mode !== "multichannel") {
    return { ...(await runEbur128(scratchPath, ebur128Opts)), basis: "program" };
  }
  const [perChannel, mean] = await Promise.all([
    runEbur128(scratchPath, ebur128Opts),
    runEbur128(scratchPath, { ...ebur128Opts, preFilter: channelMeanFilter(channels.active.length) }),
  ]);
  return {
    integratedLufs: mean.integratedLufs,
    loudnessRange: mean.loudnessRange,
    truePeakDbtp: perChannel.truePeakDbtp,
    basis: "channel_mean",
  };
}

export async function analyzeAudio(
  filePath: string,
  opts: AnalyzeAudioOptions = {},
): Promise<AudioAnalysis> {
  const spectrumOpts = opts.noSpectrum ? null : requireSpectrumOpts(opts);
  const track = async <T>(stage: AnalyzeStage, p: Promise<T>): Promise<T> => {
    const r = await p;
    opts.onProgress?.(stage);
    return r;
  };

  const soxOpts: RunSoxOptions = { ...opts.sox, signal: opts.signal ?? opts.sox?.signal };
  const ebur128Opts: RunEbur128Options = { ...opts.ebur128, signal: opts.signal ?? opts.ebur128?.signal };
  const scratchDir = opts.scratchDir ?? defaultScratchDir();
  const scratchPath = scratchFilePath(scratchDir);

  try {
    await prepareScratchDir(scratchDir);
    const decoded = await decodeToScratch(filePath, scratchPath, {
      ...opts.decode,
      ffprobeBin: opts.ffprobe?.bin,
      signal: opts.signal ?? opts.ffprobe?.signal,
      onStage: (stage) => opts.onProgress?.(stage),
    });

    const levelsOpts = opts.levels ? { ...opts.levels, signal: opts.signal ?? opts.levels.signal } : null;
    const [sox, clip, spectrum, loudness] = await Promise.all([
      track("sox", runSox(scratchPath, soxOpts)),
      levelsOpts ? track("levels", runLevels(scratchPath, levelsOpts)) : Promise.resolve(null),
      spectrumOpts
        ? track("spectrum", runSpectrum(scratchPath, spectrumOpts))
        : track("spectrum", Promise.resolve(SILENT_SPECTRUM)),
      track("ebur128", measureLoudness(scratchPath, decoded.channels, ebur128Opts)).catch((err) => {
        if (isAbortError(err)) throw err;
        opts.onEbur128Error?.(err);
        return null;
      }),
    ]);

    return {
      filePath,
      sox,
      ffprobe: decoded.ffprobe,
      spectrum,
      loudness,
      decode: decoded.decode,
      channels: decoded.channels,
      ...(clip ? { clip } : {}),
    };
  } finally {
    await removeScratchFile(scratchPath);
  }
}
