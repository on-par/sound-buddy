// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { isAbortError } from './timeout';
import type { AudioAnalysis } from '@sound-buddy/audio-engine/dist-cjs/types';
import type { AnalyzeStage, AnalyzeAudioOptions } from '@sound-buddy/audio-engine/dist-cjs/analyze/orchestrate';
import type { AnalysisErrorCode as EngineAnalysisErrorCode } from '@sound-buddy/audio-engine/dist-cjs/analyze/errors';

export type UiStage = 'reading' | 'levels' | 'spectrum';

/** AnalyzeStage → renderer-facing UI stage. `ebur128` is deliberately absent:
 *  it has no progress row in the UI. */
export const UI_STAGE: Partial<Record<AnalyzeStage, UiStage>> = {
  ffprobe: 'reading',
  sox: 'levels',
  spectrum: 'spectrum',
};

/** The engine surface runAnalysis needs — a structural subset of EngineParsers
 *  so callers can pass loadEngineParsers() directly and tests can pass stubs. */
export interface AnalysisEngine {
  analyzeAudio: (filePath: string, opts: AnalyzeAudioOptions) => Promise<AudioAnalysis>;
}

/** Resolved bundled-vs-PATH tool locations, injected by the IPC adapter. */
export interface AnalysisTools {
  soxBin: string;
  ffprobeBin: string;
  ffmpegBin: string;
  spectrumScript: string;
  levelsScript: string;
  python: string;
  env: NodeJS.ProcessEnv;
}

export interface RunAnalysisOptions {
  engine: AnalysisEngine;
  tools: AnalysisTools;
  signal?: AbortSignal;
  /** Called once per completed stage that has a UI row. */
  onStage?: (stage: UiStage) => void;
  log: (msg: string) => void;
  logError: (msg: string, err: unknown) => void;
}

export const ANALYSIS_ERROR_CODES = [
  'no_audio_stream',
  'no_active_channels',
  'decode_failed',
  'duration_mismatch',
  'insufficient_scratch_space',
] as const satisfies readonly EngineAnalysisErrorCode[];

export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];

export type AnalysisOutcome =
  | { success: true; data: AudioAnalysis }
  | { success: false; cancelled: true }
  | { success: false; error: string; code?: AnalysisErrorCode };

export function analysisErrorCode(err: unknown): AnalysisErrorCode | null {
  const e = err as { name?: unknown; code?: unknown } | null;
  if (typeof e !== 'object' || e === null || e.name !== 'AnalysisError') return null;
  return (ANALYSIS_ERROR_CODES as readonly unknown[]).includes(e.code) ? (e.code as AnalysisErrorCode) : null;
}

export async function runAnalysis(filePath: string, opts: RunAnalysisOptions): Promise<AnalysisOutcome> {
  const { tools } = opts;

  try {
    const analysis = await opts.engine.analyzeAudio(filePath, {
      sox: { bin: tools.soxBin },
      ffprobe: { bin: tools.ffprobeBin },
      spectrum: { scriptPath: tools.spectrumScript, python: tools.python, env: tools.env },
      levels: { scriptPath: tools.levelsScript, python: tools.python, env: tools.env },
      ebur128: { bin: tools.ffmpegBin },
      decode: { bin: tools.ffmpegBin },
      signal: opts.signal,
      onProgress: (stage) => {
        const ui = UI_STAGE[stage];
        if (ui) opts.onStage?.(ui);
      },
      onEbur128Error: (err) => opts.log(`ebur128 unavailable for ${filePath}: ${String(err)}`),
    });

    opts.log(`analyze-file ok: ${filePath}`);
    return { success: true, data: analysis };
  } catch (err) {
    if (isAbortError(err)) {
      // No terminal progress event here: the renderer that started this
      // specific run already learns of the cancellation from this
      // invoke()'s own resolution (`result.cancelled`) — a stage-keyed
      // 'done'/'start' event has nowhere to attach without a stage.
      opts.log(`analyze-file cancelled: ${filePath}`);
      return { success: false, cancelled: true };
    }
    opts.logError(`analyze-file failed for ${filePath}`, err);
    const code = analysisErrorCode(err);
    if (code) return { success: false, error: (err as Error).message, code };
    return { success: false, error: String(err) };
  }
}
