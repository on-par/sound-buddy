// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Analyze Live Input level control: reads and sets a Mac input device's hardware
// input volume (CoreAudio kAudioDevicePropertyVolumeScalar, input scope)
// through scripts/input_volume.py, a standard-library ctypes helper, and
// routes the software trim used for devices without a settable volume to the
// measurement stream.py child. Handlers stay thin: the service below
// takes its script runner and logger as injected deps.

import { ipcMain } from 'electron';
import { execFile } from 'child_process';
import { logWarn } from '../logger';
import { isEntitled } from '../license';
import { pythonBin, childEnv, INPUT_VOLUME_SCRIPT } from './shared';
import { measurementTrim } from './measurement-source';
import type { InputLevelResult, InputLevelState, SetInputTrimResult } from './api';

// input_volume.py imports only ctypes (about 50 ms to run); this bounds a
// wedged CoreAudio call. The renderer skips a poll while one is in flight.
const INPUT_VOLUME_TIMEOUT_MS = 5000;
const PRO_REQUIRED = 'Live monitoring requires a Pro license.';
// Shown in the Input level control; the cause (exit code, OSStatus, a bad
// value's type) goes to the warn line only. input_volume.py uses the same two
// lines for a CoreAudio failure.
export const INPUT_LEVEL_READ_FAILED = "Couldn't read the input level. Restart Sound Buddy and try again.";
export const INPUT_LEVEL_CHANGE_FAILED = "Couldn't change the input level. Try again, or set it in System Settings > Sound.";

export interface InputVolumeRunOutput {
  stdout: string;
  /** Exit status, or the spawn error code (ENOENT) or kill signal (SIGTERM on
   *  timeout) when the helper never exited normally; null when none is known. */
  code: number | string | null;
}
export type InputVolumeRun = (args: string[]) => Promise<InputVolumeRunOutput>;

interface InputLevelDeps {
  run: InputVolumeRun;
  logWarn: (msg: string) => void;
}

function isState(v: Record<string, unknown>): boolean {
  return typeof v.name === 'string'
    && typeof v.id === 'number'
    && typeof v.settable === 'boolean'
    && (v.volume === null || typeof v.volume === 'number');
}

export function parseInputVolumeOutput(stdout: string): InputLevelResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { success: false, error: INPUT_LEVEL_READ_FAILED };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { success: false, error: INPUT_LEVEL_READ_FAILED };
  }
  const v = parsed as Record<string, unknown>;
  if (typeof v.error === 'string') {
    const out: InputLevelResult = { success: false, error: v.error };
    if (typeof v.id === 'number') out.id = v.id;
    if (typeof v.status === 'number') out.status = v.status;
    return out;
  }
  if (!isState(v)) return { success: false, error: INPUT_LEVEL_READ_FAILED };
  const state: InputLevelState = {
    name: v.name as string,
    id: v.id as number,
    settable: v.settable as boolean,
    volume: v.volume as number | null,
  };
  return { success: true, state };
}

export function createInputLevelService(deps: InputLevelDeps) {
  async function call(op: 'get' | 'set', deviceName: string, args: string[]): Promise<InputLevelResult> {
    const out = await deps.run(args);
    const result = parseInputVolumeOutput(out.stdout);
    if (!result.success) {
      deps.logWarn(
        `input-level: ${op} failed device="${deviceName}" id=${result.id ?? 'unknown'} `
        + `status=${result.status ?? 'none'} code=${out.code}: ${result.error}`,
      );
    }
    return result;
  }

  return {
    get: (deviceName: string) => call('get', deviceName, ['get', deviceName]),
    async set(deviceName: string, volume: number): Promise<InputLevelResult> {
      if (typeof volume !== 'number' || !Number.isFinite(volume)) {
        deps.logWarn(`input-level: set refused device="${deviceName}" id=unknown type=${typeof volume}`);
        return { success: false, error: INPUT_LEVEL_CHANGE_FAILED };
      }
      const clamped = Math.min(1, Math.max(0, volume));
      return call('set', deviceName, ['set', String(clamped), deviceName]);
    },
  };
}

function runErrorCode(err: unknown): number | string | null {
  if (!err) return 0;
  const { code, signal } = err as { code?: unknown; signal?: unknown };
  if (typeof code === 'number' || typeof code === 'string') return code;
  return typeof signal === 'string' ? signal : null;
}

export function runInputVolumeScript(args: string[]): Promise<InputVolumeRunOutput> {
  return new Promise((resolve) => {
    execFile(
      pythonBin(),
      [INPUT_VOLUME_SCRIPT, ...args],
      { env: childEnv(), timeout: INPUT_VOLUME_TIMEOUT_MS },
      (err, stdout) => {
        resolve({ stdout: String(stdout ?? ''), code: runErrorCode(err) });
      },
    );
  });
}

export function registerInputLevelHandlers(
  deps: InputLevelDeps = { run: runInputVolumeScript, logWarn },
): void {
  const svc = createInputLevelService(deps);

  ipcMain.handle('get-input-level', async (_event, deviceName: string): Promise<InputLevelResult> => {
    if (!isEntitled('live-monitoring')) return { success: false, error: PRO_REQUIRED };
    return svc.get(String(deviceName ?? ''));
  });

  ipcMain.handle('set-input-level', async (_event, deviceName: string, volume: number): Promise<InputLevelResult> => {
    if (!isEntitled('live-monitoring')) return { success: false, error: PRO_REQUIRED };
    return svc.set(String(deviceName ?? ''), volume);
  });

  ipcMain.handle('set-input-trim', async (_event, db: number): Promise<SetInputTrimResult> => {
    if (!isEntitled('live-monitoring')) return { success: false, error: PRO_REQUIRED };
    if (typeof db !== 'number' || !Number.isFinite(db)) {
      // The trim belongs to the measurement stream, not a named device.
      deps.logWarn('input-level: trim refused device=measurement-stream code=nan; using 0 dB');
    }
    return { success: true, db: measurementTrim.set(db) };
  });
}
