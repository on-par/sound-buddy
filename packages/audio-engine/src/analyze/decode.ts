import { mkdir, readdir, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ChannelActivity, DecodeInfo, DurationSource, FfprobeResult } from "../types.js";
import { probeAudio, type ProbeResult, type RunFfprobeOptions } from "./ffprobe.js";
import { parseAstatsChannels, selectChannels } from "./channel-activity.js";
import { AnalysisError, isAnalysisError } from "./errors.js";
import { execFileWithTimeout, isAbortError, SubprocessTimeoutError, timeoutMsFor } from "./timeout.js";

export const SCRATCH_DIR_NAME = "sound-buddy-analysis";
export const SCRATCH_FILE_PREFIX = "sb-analysis-";
export const SCRATCH_FILE_SUFFIX = ".wav";
export const STALE_SCRATCH_MS = 6 * 60 * 60 * 1000;
export const SCRATCH_SPACE_MARGIN = 1.1;
export const DURATION_TOLERANCE_SECONDS = 1;
export const DURATION_TOLERANCE_RATIO = 0.01;
export const ESTIMATED_DURATION_FORMATS: readonly string[] = ["mp3", "aac", "ac3", "eac3", "dts", "amr"];

const FLOAT32_BYTES = 4;
const SCRATCH_RANDOM_BYTES = 8;
const STDERR_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;
const MONO = 1;
const STEREO = 2;
const MEAN_WEIGHT_DIGITS = 10;
const ASTATS_FILTER = "astats=measure_overall=none:measure_perchannel=Peak_level+RMS_level";
const FINAL_TIME_RE = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g;

export function defaultScratchDir(base: string = tmpdir()): string {
  return join(base, SCRATCH_DIR_NAME);
}

export function scratchFilePath(dir: string, random: () => string = () => randomBytes(SCRATCH_RANDOM_BYTES).toString("hex")): string {
  return join(dir, `${SCRATCH_FILE_PREFIX}${random()}${SCRATCH_FILE_SUFFIX}`);
}

export function staleScratchFiles(entries: Array<{ name: string; mtimeMs: number }>, nowMs: number): string[] {
  return entries
    .filter((e) => e.name.startsWith(SCRATCH_FILE_PREFIX) && e.name.endsWith(SCRATCH_FILE_SUFFIX))
    .filter((e) => nowMs - e.mtimeMs > STALE_SCRATCH_MS)
    .map((e) => e.name);
}

function ignoreFailure(): null {
  return null;
}

export async function removeScratchFile(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(ignoreFailure);
}

export async function prepareScratchDir(dir: string, nowMs: number = Date.now()): Promise<void> {
  await mkdir(dir, { recursive: true });
  const entries: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of await readdir(dir)) {
    const info = await stat(join(dir, name)).catch(ignoreFailure);
    if (info?.isFile()) entries.push({ name, mtimeMs: info.mtimeMs });
  }
  for (const name of staleScratchFiles(entries, nowMs)) {
    await removeScratchFile(join(dir, name));
  }
}

export function buildScanArgs(filePath: string): string[] {
  return [
    "-nostdin", "-hide_banner", "-nostats",
    "-i", filePath,
    "-map", "0:a:0", "-vn",
    "-af", ASTATS_FILTER,
    "-f", "null", "-",
  ];
}

export function buildPanFilter(active: number[], channelCount: number): string | null {
  if (active.length === channelCount && channelCount <= STEREO) return null;
  const routes = active.map((ch, i) => `c${i}=c${ch - 1}`).join("|");
  const layout = active.length === MONO ? "mono" : active.length === STEREO ? "stereo" : `${active.length}c`;
  return `pan=${layout}|${routes}`;
}

export function channelMeanFilter(channelCount: number): string {
  const weight = (1 / channelCount).toFixed(MEAN_WEIGHT_DIGITS);
  const terms = Array.from({ length: channelCount }, (_, i) => `${weight}*c${i}`).join("+");
  return `pan=mono|c0=${terms}`;
}

export function buildDecodeArgs(filePath: string, scratchPath: string, panFilter: string | null): string[] {
  return [
    "-nostdin", "-hide_banner", "-nostats", "-v", "error",
    "-i", filePath,
    "-map", "0:a:0", "-vn", "-sn", "-dn",
    ...(panFilter ? ["-af", panFilter] : []),
    "-c:a", "pcm_f32le", "-rf64", "auto", "-f", "wav", scratchPath,
  ];
}

export function buildPacketArgs(filePath: string): string[] {
  return ["-nostdin", "-hide_banner", "-nostats", "-i", filePath, "-map", "0:a:0", "-c", "copy", "-f", "null", "-"];
}

export function parseFinalTimeSeconds(stderr: string): number | null {
  const matches = [...stderr.matchAll(FINAL_TIME_RE)];
  const last = matches[matches.length - 1];
  if (!last) return null;
  return parseInt(last[1], 10) * SECONDS_PER_HOUR + parseInt(last[2], 10) * SECONDS_PER_MINUTE + parseFloat(last[3]);
}

export function estimateScratchBytes(durationSeconds: number, sampleRate: number, channels: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.ceil(durationSeconds * sampleRate * channels * FLOAT32_BYTES);
}

export function assertScratchSpace(requiredBytes: number, availableBytes: number): void {
  const needed = Math.ceil(requiredBytes * SCRATCH_SPACE_MARGIN);
  if (availableBytes < needed) {
    throw new AnalysisError("insufficient_scratch_space", { requiredBytes: needed, availableBytes });
  }
}

export function expectedDuration(probe: FfprobeResult): { seconds: number; source: Exclude<DurationSource, "packets"> } {
  const fromStream = probe.stream.durationSeconds;
  if (fromStream !== null && Number.isFinite(fromStream)) return { seconds: fromStream, source: "stream" };
  return { seconds: probe.format.durationSeconds, source: "format" };
}

export function durationsAgree(expectedSeconds: number, decodedSeconds: number): boolean {
  const tolerance = Math.max(DURATION_TOLERANCE_SECONDS, DURATION_TOLERANCE_RATIO * expectedSeconds);
  return Math.abs(expectedSeconds - decodedSeconds) <= tolerance;
}

export function isEstimatedDurationFormat(formatName: string): boolean {
  return formatName.split(",").some((name) => ESTIMATED_DURATION_FORMATS.includes(name.trim()));
}

export interface DecodedAudio {
  ffprobe: FfprobeResult;
  decode: DecodeInfo;
  channels: ChannelActivity;
}

export type DecodeStage = "ffprobe" | "decode";

export interface DecodeToScratchOptions {
  bin?: string;
  ffprobeBin?: string;
  signal?: AbortSignal;
  probe?: (filePath: string, opts: RunFfprobeOptions) => Promise<ProbeResult>;
  freeBytes?: (dir: string) => Promise<number>;
  onStage?: (stage: DecodeStage) => void;
}

async function statfsFreeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
}

function asDecodeFailure(err: unknown): unknown {
  if (isAnalysisError(err) || isAbortError(err) || err instanceof SubprocessTimeoutError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return err;
  return new AnalysisError("decode_failed", {}, { cause: err });
}

async function guarded<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    throw asDecodeFailure(err);
  }
}

export async function decodeToScratch(
  filePath: string,
  scratchPath: string,
  opts: DecodeToScratchOptions = {},
): Promise<DecodedAudio> {
  const { bin = "ffmpeg", ffprobeBin, signal } = opts;
  const probe = opts.probe ?? probeAudio;
  const freeBytes = opts.freeBytes ?? statfsFreeBytes;
  const probeOpts: RunFfprobeOptions = { bin: ffprobeBin, signal };

  const original = await guarded(probe(filePath, probeOpts));
  opts.onStage?.("ffprobe");
  const expected = expectedDuration(original.ffprobe);

  const scan = await guarded(
    execFileWithTimeout(
      bin,
      buildScanArgs(filePath),
      { encoding: "utf8", maxBuffer: STDERR_MAX_BUFFER_BYTES, signal },
      "ffmpeg channel scan",
      timeoutMsFor("scan", expected.seconds),
    ),
  );
  const levels = parseAstatsChannels(scan.stderr);
  if (levels.length === 0) throw new AnalysisError("decode_failed");
  const selection = selectChannels(levels);
  if (selection.mode === "none") throw new AnalysisError("no_active_channels");

  const sampleRate = original.ffprobe.stream.sampleRate;
  assertScratchSpace(
    estimateScratchBytes(expected.seconds, sampleRate, selection.active.length),
    await freeBytes(dirname(scratchPath)),
  );

  await guarded(
    execFileWithTimeout(
      bin,
      buildDecodeArgs(filePath, scratchPath, buildPanFilter(selection.active, levels.length)),
      { encoding: "utf8", maxBuffer: STDERR_MAX_BUFFER_BYTES, signal },
      "ffmpeg decode",
      timeoutMsFor("decode", expected.seconds),
    ),
  );

  const decoded = await guarded(probe(scratchPath, probeOpts));
  const decodedSeconds = expectedDuration(decoded.ffprobe).seconds;
  let durationSource: DurationSource = expected.source;
  if (!durationsAgree(expected.seconds, decodedSeconds)) {
    const packetSeconds = isEstimatedDurationFormat(original.ffprobe.format.formatName)
      ? await packetDurationSeconds(bin, filePath, signal, expected.seconds)
      : null;
    if (packetSeconds === null || !durationsAgree(packetSeconds, decodedSeconds)) {
      throw new AnalysisError("duration_mismatch", { expectedSeconds: expected.seconds, decodedSeconds });
    }
    durationSource = "packets";
  }
  opts.onStage?.("decode");

  return {
    ffprobe: original.ffprobe,
    decode: {
      container: original.ffprobe.format.formatName,
      codec: original.ffprobe.stream.codecName,
      sampleRate,
      probeDurationSeconds: expected.seconds,
      decodedDurationSeconds: decodedSeconds,
      durationSource,
      audioStreamCount: original.audioStreamCount,
    },
    channels: {
      count: levels.length,
      layout: original.ffprobe.stream.channelLayout,
      active: selection.active,
      mode: selection.mode,
      perChannel: selection.perChannel.map((c) => ({ index: c.index, rmsDbfs: c.rmsDbfs, peakDbfs: c.peakDbfs, active: c.active })),
    },
  };
}

async function packetDurationSeconds(bin: string, filePath: string, signal: AbortSignal | undefined, probeSeconds: number): Promise<number | null> {
  const { stderr } = await guarded(
    execFileWithTimeout(
      bin,
      buildPacketArgs(filePath),
      { encoding: "utf8", maxBuffer: STDERR_MAX_BUFFER_BYTES, signal },
      "ffmpeg packet duration",
      timeoutMsFor("packets", probeSeconds),
    ),
  );
  return parseFinalTimeSeconds(stderr);
}
