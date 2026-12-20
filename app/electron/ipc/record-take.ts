// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record take (#1648, started from the Record tab): Main (the board's
// mix out) + Measurement (the room / crowd mic) — two sources, each mono or
// stereo, never a multitrack rig. Each source is its own stream.py record
// process (the existing --session-dir record mode, one armed stem) writing into
// `<take>/main` and `<take>/measurement`, so the two inputs can live on
// different devices. Both run on slots of their own: start-live (Session) and
// start-measurement (the Live RTA listen) are never touched, so recording can
// neither stop nor retarget the live analyzer. Meter lines from these
// processes are dropped — the RTA is fed only by its own stream. See ADR-0160.
//
// #1844 adds two things on the same dedicated slots, still with no Session:
// - Armed inputs: the Record tab's track list. Inputs on one device share
//   one more stream.py record process writing `<take>/inputs-<n>/`.
// - Take playback: Stop writes a take-level session.json that lists every
//   stem (take-relative paths), and start-take-playback plays it with
//   playback.py --master — every stem folded to stereo on the default output,
//   always from the start. Playback is refused while a take records and is
//   stopped when a take starts, so it can never start or overlap a recording.
// See docs/analyze-record-monitor-states.md for the state diagram.
//
// All of this is behind the `record` flag (default off; SOUND_BUDDY_FEATURES
// or the multitrackRecordEnabled setting, feature-flags.ts): with it off,
// start-record-take and start-take-playback refuse before any license / mic /
// folder / spawn work. The stop handlers stay unconditional, so a take that
// was running when the setting turned off can still be stopped.
//
// Recording folder: settings.storageDir (Settings ▸ General and ▸ Storage),
// else the platform default. When the configured folder cannot be created,
// the take falls back to the platform default and start-record-take reports
// recordDir + usedDefaultDir so the Record tab can say where it is going.

import { ipcMain } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { log, logWarn, logError } from '../logger';
import { isEntitled } from '../license';
import { resolveAppFeatureFlags, type FeatureFlags } from '../feature-flags';
import { getSettings } from '../settings';
import { pythonBin, childEnv, STREAM_SCRIPT, PLAYBACK_SCRIPT, defaultRecordDir, platformDefaultStorageDir } from './shared';
import { buildSessionDir, ensureMicrophoneAccess } from './live-capture';
import { loadEngineParsers, loadEngineUtils, type LiveOptions } from './engine-loader';
import { createPythonStreamSlot, type PythonStreamSlot } from './python-stream';
import { livePrintRunner } from './record-print';
import { checkPrintMix, type LivePrintRunner } from '../live-print';
import type {
  ArmedRecordInput,
  LivePrintEvent,
  RecordPrintOpts,
  RecordTakeFiles,
  RecordTakeSource,
  StartRecordTakeOpts,
  StartRecordTakeResult,
  StopRecordTakeResult,
  TakePlaybackEvent,
} from './api';

type SourceKey = keyof RecordTakeFiles;

// Sub-folder + stem label per source, in spawn order.
const SOURCES: ReadonlyArray<{ key: SourceKey; subdir: string; label: string }> = [
  { key: 'main', subdir: 'main', label: 'Main' },
  { key: 'measurement', subdir: 'measurement', label: 'Measurement' },
];

/** Returned by every record start handler (take, take playback, monitor) while the `record` flag is off. */
export const RECORD_FLAG_OFF_ERROR = 'Turn on Multitrack recording in Settings to record.';
/** The app flags, read per call: SOUND_BUDDY_FEATURES plus the multitrackRecordEnabled setting. */
export const appFeatureFlags = (): FeatureFlags => resolveAppFeatureFlags(process.env, getSettings());

export const BUSY_ERROR = 'A recording is already running. Stop it first, then start a new one.';
export const NOT_ENTITLED_ERROR = 'Recording requires a Pro license.';
export const MIC_DENIED_ERROR =
  'Microphone access is not granted. Enable it in System Settings ▸ Privacy & Security ▸ Microphone, then try again.';
export const PLAYBACK_BUSY_ERROR = 'A recording is running. Stop it first, then play the take.';
export const PLAYBACK_NOT_ENTITLED_ERROR = 'Playing back a take requires a Pro license.';
export const PLAYBACK_NO_TAKE_ERROR = 'This take has nothing to play back. Record a new take, then press Play.';
/** Sent on take-playback-event when playback.py exits on its own with a failure code. */
export const PLAYBACK_DIED_ERROR = 'Playback stopped unexpectedly. Press Play to try again.';
/** Returned when neither the configured recording folder nor the platform default can be created. */
export const RECORD_FOLDER_ERROR =
  'Could not prepare the recording folder. Choose a folder you can write to in Settings, then start recording again.';
/** Logged in place of an fs error code when the thrown value carries none. */
export const UNKNOWN_ERROR_CODE = 'unknown';
/** Print processed mix (ADR-0174): the live engine opens ONE device. */
export const PRINT_ONE_DEVICE_ERROR =
  'Print processed mix records tracks from one interface. Remove the tracks on the other interface, or turn off Print processed mix.';
export const PRINT_NO_TRACKS_ERROR = 'Add a track to print a processed mix, or turn off Print processed mix.';
export const PRINT_DEVICE_ERROR = 'Reconnect the interface, then press Record. Print processed mix needs to know which interface to open.';
const PRINT_SUBDIR = 'print';
const PRINT_MIX_FILE = 'mix.json';
const TAKE_MANIFEST = 'session.json';
// Armed-input processes write `<take>/inputs-1`, `<take>/inputs-2`, … in device order.
const ARMED_SUBDIR_PREFIX = 'inputs-';

function newSlot(): PythonStreamSlot {
  return createPythonStreamSlot({
    log,
    logWarn,
    logError,
    readNdjsonLines: (source, onLine) => loadEngineUtils().readNdjsonLines(source, onLine),
  });
}

const slots: Record<SourceKey, PythonStreamSlot> = { main: newSlot(), measurement: newSlot() };
// One slot per armed device of the running take (#1844).
let armedSlots: { subdir: string; slot: PythonStreamSlot }[] = [];
// The running take's folder; null while idle.
let takeDir: string | null = null;
// The running take's print subfolder of armed stems (ADR-0174), else null.
let printSubdir: string | null = null;
// The finished take's playback.py child (#1844).
const playbackSlot = newSlot();

/** Armed inputs sharing one device: recorded / monitored by one stream.py. */
export interface ArmedDeviceGroup {
  device: string;
  inputs: ArmedRecordInput[];
}

// Group armed inputs by device in first-seen order (one stream.py opens one
// device). A repeat of the same device + channel token is dropped.
export function groupInputsByDevice(inputs: readonly ArmedRecordInput[]): ArmedDeviceGroup[] {
  const groups: ArmedDeviceGroup[] = [];
  for (const input of inputs) {
    const device = input.device ?? '';
    let group = groups.find((g) => g.device === device);
    if (!group) {
      group = { device, inputs: [] };
      groups.push(group);
    }
    if (!group.inputs.some((i) => i.channels === input.channels)) group.inputs.push(input);
  }
  return groups;
}

// stream.py options for one armed device: every armed input is a strip and a stem.
export function armedStreamOptions(
  group: ArmedDeviceGroup,
  sessionDir: string,
  windowSecs: number,
  intervalSecs: number | undefined,
): LiveOptions {
  const tokens = group.inputs.map((i) => i.channels);
  return {
    device: group.device,
    windowSecs,
    intervalSecs,
    channels: tokens,
    sessionDir,
    armTokens: tokens,
    labels: group.inputs.map((i) => i.label),
  };
}

// stream.py options for one source: a single armed strip recorded into its
// own session folder.
export function sourceStreamOptions(
  source: RecordTakeSource,
  sessionDir: string,
  label: string,
  windowSecs: number,
  intervalSecs: number | undefined,
): LiveOptions {
  return {
    device: source.device,
    windowSecs,
    intervalSecs,
    channels: [source.channels],
    sessionDir,
    armTokens: [source.channels],
    labels: [label],
  };
}

// The absolute stem path a finalized session folder holds, or null. stream.py
// writes session.json last, after every stem header is closed, so its presence
// marks a coherent stem.
export function stemFromManifest(sessionDir: string, readFile: (p: string) => string): string | null {
  try {
    const manifest = JSON.parse(readFile(path.join(sessionDir, 'session.json'))) as { tracks?: { file?: unknown }[] };
    const file = manifest.tracks?.[0]?.file;
    return typeof file === 'string' && file !== '' ? path.join(sessionDir, file) : null;
  } catch {
    return null;
  }
}

// Every stem a finalized session folder holds, as absolute paths.
export function stemsFromManifest(sessionDir: string, readFile: (p: string) => string): string[] {
  try {
    const manifest = JSON.parse(readFile(path.join(sessionDir, 'session.json'))) as { tracks?: { file?: unknown }[] };
    return (manifest.tracks ?? [])
      .map((t) => t.file)
      .filter((f): f is string => typeof f === 'string' && f !== '')
      .map((f) => path.join(sessionDir, f));
  } catch {
    return [];
  }
}

interface TakeTrack {
  id: string;
  label: string;
  kind: 'mono' | 'stereo';
  file: string;
  frames?: number;
}

export interface TakeManifest {
  name: string;
  createdAt?: string;
  sampleRate: number;
  tracks: TakeTrack[];
}

interface PartTrack {
  label?: unknown;
  kind?: unknown;
  file?: unknown;
  frames?: unknown;
}

function partTracks(manifest: unknown): { sampleRate: number; createdAt?: string; tracks: PartTrack[] } | null {
  if (!manifest || typeof manifest !== 'object') return null;
  const m = manifest as { sampleRate?: unknown; createdAt?: unknown; tracks?: unknown };
  if (typeof m.sampleRate !== 'number' || !Array.isArray(m.tracks)) return null;
  return {
    sampleRate: m.sampleRate,
    createdAt: typeof m.createdAt === 'string' ? m.createdAt : undefined,
    tracks: m.tracks as PartTrack[],
  };
}

// One session.json for the whole take (#1844): every per-source track with a
// take-relative `file`, in source order, so playback.py plays the take as one.
// playback.py does no sample-rate conversion, so a stem at a different rate
// than the first is left out and named in `skipped`.
export function buildTakeManifest(
  name: string,
  parts: ReadonlyArray<{ subdir: string; manifest: unknown }>,
): { manifest: TakeManifest | null; skipped: string[] } {
  let sampleRate: number | null = null;
  let createdAt: string | undefined;
  const tracks: TakeTrack[] = [];
  const skipped: string[] = [];
  for (const { subdir, manifest } of parts) {
    const part = partTracks(manifest);
    if (!part) continue;
    for (const t of part.tracks) {
      if (typeof t.label !== 'string' || typeof t.file !== 'string' || (t.kind !== 'mono' && t.kind !== 'stereo')) continue;
      if (sampleRate === null) {
        sampleRate = part.sampleRate;
        createdAt = part.createdAt;
      }
      if (part.sampleRate !== sampleRate) {
        skipped.push(t.label);
        continue;
      }
      tracks.push({
        id: `t${tracks.length + 1}`,
        label: t.label,
        kind: t.kind,
        file: path.join(subdir, t.file),
        ...(typeof t.frames === 'number' ? { frames: t.frames } : {}),
      });
    }
  }
  if (sampleRate === null || tracks.length === 0) return { manifest: null, skipped };
  return { manifest: { name, ...(createdAt ? { createdAt } : {}), sampleRate, tracks }, skipped };
}

function readJson(p: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// Write the take-level session.json; true when the take can be played back.
function writeTakeManifest(dir: string, subdirs: readonly string[]): { playable: boolean; skipped: string[] } {
  const parts = subdirs.map((subdir) => ({ subdir, manifest: readJson(path.join(dir, subdir, TAKE_MANIFEST)) }));
  const { manifest, skipped } = buildTakeManifest(path.basename(dir), parts);
  if (!manifest) return { playable: false, skipped };
  try {
    fs.writeFileSync(path.join(dir, TAKE_MANIFEST), JSON.stringify(manifest, null, 2));
    return { playable: true, skipped };
  } catch (err) {
    logError('stop-record-take: could not write the take session.json', err);
    return { playable: false, skipped };
  }
}

// playback.py's stdout line → the renderer's take-playback-event, or null for
// lines the take player does not show (levels, the mixdown notice).
export function takePlaybackEventFromLine(line: Record<string, unknown>): TakePlaybackEvent | null {
  if (typeof line.error === 'string') return { type: 'error', error: line.error };
  if (line.type === 'ended') return { type: 'ended' };
  if (line.type === 'progress' && typeof line.elapsed === 'number' && typeof line.duration === 'number') {
    return { type: 'progress', elapsed: line.elapsed, duration: line.duration };
  }
  return null;
}

// The errno code of a thrown fs error (EACCES, ENOENT, EROFS, ...), for logs
// that must never carry the message (it holds the folder path).
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : UNKNOWN_ERROR_CODE;
}

// Prepare the take folder in the configured recording folder (the renderer's
// recordDir, else settings.storageDir, else the platform default). When that
// folder cannot be created (an unplugged drive, a revoked permission), fall
// back to the platform default so the take still records, and say so. Null
// when no folder can be prepared.
function prepareTakeDir(recordDir: string | undefined): { dir: string; usedDefaultDir: boolean } | null {
  const configured = recordDir?.trim() || defaultRecordDir();
  try {
    return { dir: buildSessionDir(configured), usedDefaultDir: false };
  } catch (err) {
    const fallback = platformDefaultStorageDir();
    if (configured === fallback) {
      logWarn(`start-record-take: default recording folder unavailable (${errorCode(err)})`);
      return null;
    }
    logWarn(`start-record-take: recording folder unavailable (${errorCode(err)}), trying the default folder`);
    try {
      return { dir: buildSessionDir(fallback), usedDefaultDir: true };
    } catch (fallbackErr) {
      logWarn(`start-record-take: default recording folder unavailable (${errorCode(fallbackErr)})`);
      return null;
    }
  }
}

// The refused take's folder holds nothing; rmdir leaves it if it does.
function removeIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty or already gone: keep it.
  }
}

// The print checks main can make before any folder or process exists. The
// native engine validates the rest of the mix itself.
export function printOptsError(print: RecordPrintOpts, armed: readonly ArmedRecordInput[]): string | null {
  if (armed.length === 0) return PRINT_NO_TRACKS_ERROR;
  if (groupInputsByDevice(armed).length > 1) return PRINT_ONE_DEVICE_ERROR;
  if (typeof print.deviceName !== 'string' || print.deviceName.trim() === '') return PRINT_DEVICE_ERROR;
  return checkPrintMix(print.mix, groupInputsByDevice(armed)[0].inputs.length);
}

// Write the take's mix beside its print and start the live engine on the
// armed tracks. Returns the engine's error, having removed what it created.
async function startPrint(
  runner: LivePrintRunner,
  dir: string,
  opts: StartRecordTakeOpts & { print: RecordPrintOpts },
  send: (e: LivePrintEvent) => void,
): Promise<string | null> {
  const inputs = groupInputsByDevice(opts.armed ?? [])[0].inputs;
  const printDir = path.join(dir, PRINT_SUBDIR);
  const mixPath = path.join(printDir, PRINT_MIX_FILE);
  try {
    fs.mkdirSync(printDir, { recursive: true });
    fs.writeFileSync(mixPath, JSON.stringify(opts.print.mix, null, 2));
  } catch (err) {
    logWarn(`start-record-take: could not write the print mix (${errorCode(err)})`);
    return RECORD_FOLDER_ERROR;
  }
  const result = await runner.start({
    sessionDir: path.join(dir, `${ARMED_SUBDIR_PREFIX}1`),
    printDir,
    mixPath,
    tokens: inputs.map((i) => i.channels),
    labels: inputs.map((i) => i.label),
    deviceName: opts.print.deviceName,
    playOut: opts.print.playOut === true,
    ...(opts.intervalSecs !== undefined ? { meterIntervalSecs: opts.intervalSecs } : {}),
  }, send);
  if (result.success) return null;
  fs.rmSync(printDir, { recursive: true, force: true });
  logWarn(`start-record-take: the processed print did not start (${result.code ?? 'no-code'})`);
  return result.error;
}

export function registerRecordTakeHandlers(
  getFlags: () => FeatureFlags = appFeatureFlags,
  printRunner: LivePrintRunner = livePrintRunner,
): void {
  ipcMain.handle('start-record-take', async (event: Electron.IpcMainInvokeEvent, opts: StartRecordTakeOpts): Promise<StartRecordTakeResult> => {
    if (!getFlags().record) return { success: false, error: RECORD_FLAG_OFF_ERROR };
    if (takeDir !== null) return { success: false, error: BUSY_ERROR };
    // Same Pro gate as start-live — enforced here so it holds even if the
    // renderer's CSS gating is bypassed.
    if (!isEntitled('live-monitoring')) return { success: false, error: NOT_ENTITLED_ERROR };

    const print = opts.print ?? null;
    if (print) {
      const problem = printOptsError(print, opts.armed ?? []);
      if (problem) return { success: false, error: problem };
    }

    const micAccess = await ensureMicrophoneAccess(true);
    if (micAccess !== 'granted') {
      logWarn(`start-record-take blocked: microphone access is "${micAccess}"`);
      return { success: false, micAccess, error: MIC_DENIED_ERROR };
    }

    const prepared = prepareTakeDir(opts.recordDir);
    if (!prepared) return { success: false, error: RECORD_FOLDER_ERROR };
    const { dir, usedDefaultDir } = prepared;
    takeDir = dir;
    // A take never overlaps playback of the previous one (#1844).
    await playbackSlot.stop();

    // ADR-0174: the print starts first, so a device or plugin failure
    // refuses the take before any stream.py is spawned.
    if (print) {
      const wc = event.sender;
      const failure = await startPrint(printRunner, dir, { ...opts, print }, (e) => {
        if (!wc.isDestroyed()) wc.send('record-print-event', e);
      });
      if (failure) {
        takeDir = null;
        removeIfEmpty(dir);
        return { success: false, error: failure };
      }
      printSubdir = `${ARMED_SUBDIR_PREFIX}1`;
    }

    for (const { key, subdir, label } of SOURCES) {
      const source = opts[key];
      const args = loadEngineParsers().buildStreamArgs(
        sourceStreamOptions(source, path.join(dir, subdir), label, opts.windowSecs, opts.intervalSecs),
      );
      log(`start-record-take: spawned ${key} stream.py (device="${source.device ?? ''}" channels=${source.channels})`);
      slots[key].start({
        command: pythonBin(),
        args: [STREAM_SCRIPT, ...args],
        env: childEnv(),
        label: `record-take:${key}`,
        // Meter ticks are dropped: recording never feeds the Live RTA.
        onLine: () => {},
        onExit: ({ code, expected }) => {
          if (!expected) logWarn(`record-take:${key}: stream.py ended before Stop (code ${code})`);
        },
      });
    }

    // With a print, the live engine records the armed tracks (one device).
    armedSlots = (print ? [] : groupInputsByDevice(opts.armed ?? [])).map((group, i) => {
      const subdir = `${ARMED_SUBDIR_PREFIX}${i + 1}`;
      const slot = newSlot();
      const args = loadEngineParsers().buildStreamArgs(
        armedStreamOptions(group, path.join(dir, subdir), opts.windowSecs, opts.intervalSecs),
      );
      log(`start-record-take: spawned ${subdir} stream.py (device="${group.device}" channels=${group.inputs.map((x) => x.channels).join(',')})`);
      slot.start({
        command: pythonBin(),
        args: [STREAM_SCRIPT, ...args],
        env: childEnv(),
        label: `record-take:${subdir}`,
        // Meter ticks are dropped here too; the armed inputs' live levels come
        // from the record monitor (record-monitor.ts).
        onLine: () => {},
        onExit: ({ code, expected }) => {
          if (!expected) logWarn(`record-take:${subdir}: stream.py ended before Stop (code ${code})`);
        },
      });
      return { subdir, slot };
    });
    return { success: true, recordDir: path.dirname(dir), usedDefaultDir };
  });

  ipcMain.handle('stop-record-take', async (): Promise<StopRecordTakeResult> => {
    const dir = takeDir;
    const armed = armedSlots;
    const printed = printSubdir;
    takeDir = null;
    armedSlots = [];
    printSubdir = null;
    const files: RecordTakeFiles = { main: null, measurement: null };
    if (dir === null) return { success: true, takeDir: null, files, armed: [], playable: false, playbackSkipped: [] };

    // SIGTERM makes each stream.py (and the live print engine) close its
    // stems and write session.json; stop() waits for the exit (force-killing
    // after a grace period).
    const [printStop] = await Promise.all([
      printed ? printRunner.stop() : Promise.resolve(null),
      ...SOURCES.map(({ key }) => slots[key].stop()),
      ...armed.map((a) => a.slot.stop()),
    ]);
    const read = (p: string) => fs.readFileSync(p, 'utf8');
    for (const { key, subdir } of SOURCES) {
      files[key] = stemFromManifest(path.join(dir, subdir), read);
    }
    const armedDirs = [...(printed ? [printed] : []), ...armed.map((a) => a.subdir)];
    const armedFiles = armedDirs.flatMap((subdir) => stemsFromManifest(path.join(dir, subdir), read));
    const prints = printed ? { prints: (printStop?.stopped?.prints ?? []).map((f) => f.path) } : {};
    const saved = files.main !== null || files.measurement !== null || armedFiles.length > 0;
    if (!saved) return { success: true, takeDir: null, files, armed: [], playable: false, playbackSkipped: [], ...prints };
    const { playable, skipped } = writeTakeManifest(dir, [...SOURCES.map((s) => s.subdir), ...armedDirs]);
    return { success: true, takeDir: dir, files, armed: armedFiles, playable, playbackSkipped: skipped, ...prints };
  });

  ipcMain.handle('start-take-playback', async (event, dir: unknown) => {
    if (!getFlags().record) return { success: false, error: RECORD_FLAG_OFF_ERROR };
    if (takeDir !== null) return { success: false, error: PLAYBACK_BUSY_ERROR };
    if (!isEntitled('live-monitoring')) return { success: false, error: PLAYBACK_NOT_ENTITLED_ERROR };
    if (typeof dir !== 'string' || dir === '' || !fs.existsSync(path.join(dir, TAKE_MANIFEST))) {
      return { success: false, error: PLAYBACK_NO_TAKE_ERROR };
    }
    // Play always starts from the top: a running playback is stopped first.
    await playbackSlot.stop();
    const args = loadEngineParsers().buildPlaybackArgs({ sessionDir: dir, master: true });
    log(`start-take-playback: spawned playback.py (take="${dir}")`);
    const wc = event.sender;
    const send = (e: TakePlaybackEvent) => {
      if (!wc.isDestroyed()) wc.send('take-playback-event', e);
    };
    playbackSlot.start({
      command: pythonBin(),
      args: [PLAYBACK_SCRIPT, ...args],
      env: childEnv(),
      label: 'take-playback',
      onLine: (line) => {
        const e = takePlaybackEventFromLine(line);
        if (e) send(e);
      },
      onExit: ({ code, expected }) => {
        if (expected) return;
        if (code === 0) {
          send({ type: 'ended' });
          return;
        }
        logWarn(`take-playback: playback.py ended before Stop (code ${code})`);
        send({ type: 'error', error: PLAYBACK_DIED_ERROR });
      },
    });
    return { success: true };
  });

  ipcMain.handle('stop-take-playback', async () => {
    await playbackSlot.stop();
    return { success: true };
  });
}
