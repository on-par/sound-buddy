// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Virtual-soundcheck playback domain (#225 split of the former monolithic
// ipc.ts): reveal/read a captured session folder and drive playback.py for
// the Virtual Soundcheck feature (#45/#46).

import { ipcMain, shell, app } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { log, logWarn, logError } from '../logger';
import { isEntitled } from '../license';
import { pythonBin, childEnv, PLAYBACK_SCRIPT, WAVEFORM_PEAKS_SCRIPT, BOUNCE_SCRIPT, defaultRecordDir } from './shared';
import { loadEngineParsers, loadEngineUtils } from './engine-loader';
import type { PlaybackOptions } from './engine-loader';
import type { PlaybackCommand } from '@sound-buddy/audio-engine/dist-cjs/playback/types';
import type { SoundcheckResult } from './virtual-soundcheck-contract';
import { createPythonStreamSlot } from './python-stream';
import { runWaveformPeaks, peaksSlot, SESSION_READ_ERROR_PREFIX } from './waveform-peaks';
import { loadMixModel } from '../mix-model-loader';
import {
  checkMixForSession,
  loadSessionMix,
  mixFilePath,
  saveSessionMix,
  startBounce,
  type SessionMixDeps,
} from './session-mix';
import type {
  RecordedSessionSummary,
  StartPlaybackOpts,
  SetPlaybackRoutesOpts,
  SaveSessionMixOpts,
  SetPlaybackMixOpts,
  StartBounceOpts,
  SessionMixDto,
} from './api';

export const NO_SESSION_DIR_ERROR = 'No session directory provided.';
export const SESSION_NO_TRACKS_ERROR = 'session.json has no tracks.';
export const SOUNDCHECK_NOT_ENTITLED_ERROR = 'Virtual soundcheck requires a Pro license.';

type SessionReadResult =
  | { success: true; manifest: Record<string, unknown> }
  | { success: false; error: string };

function readSessionManifest(sessionDir: string): SessionReadResult {
  try {
    const raw = fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8');
    const manifest: unknown = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object' || !Array.isArray((manifest as { tracks?: unknown }).tracks)) {
      return { success: false, error: SESSION_NO_TRACKS_ERROR };
    }
    return { success: true, manifest: manifest as Record<string, unknown> };
  } catch (err) {
    return { success: false, error: `${SESSION_READ_ERROR_PREFIX}${(err as Error).message}` };
  }
}

function validCreatedAt(manifest: Record<string, unknown>): string | undefined {
  const createdAt = manifest.createdAt;
  return typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? createdAt : undefined;
}

function recordedSessionSummaries(recordRoot: string): RecordedSessionSummary[] {
  if (!fs.existsSync(recordRoot)) return [];
  const summaries: RecordedSessionSummary[] = [];
  for (const entry of fs.readdirSync(recordRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(recordRoot, entry.name);
    const result = readSessionManifest(sessionDir);
    if (!result.success) continue;
    const createdAt = validCreatedAt(result.manifest);
    summaries.push({
      sessionDir,
      name: typeof result.manifest.name === 'string' && result.manifest.name.trim() ? result.manifest.name : entry.name,
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return summaries.sort((a, b) => {
    const aTime = a.createdAt ? Date.parse(a.createdAt) : Number.NEGATIVE_INFINITY;
    const bTime = b.createdAt ? Date.parse(b.createdAt) : Number.NEGATIVE_INFINITY;
    return bTime - aTime || path.basename(a.sessionDir).localeCompare(path.basename(b.sessionDir));
  });
}

// The current virtual-soundcheck playback child (playback.py). Held at module
// scope — like start-live's liveSlot — so stop-playback can SIGTERM it for a
// clean close.
const playbackSlot = createPythonStreamSlot({
  log,
  logWarn,
  logError,
  readNdjsonLines: (source, onLine) => loadEngineUtils().readNdjsonLines(source, onLine),
});

// The current offline bounce child (bounce.py, ADR-0173), one at a time.
const bounceSlot = createPythonStreamSlot({
  log,
  logWarn,
  logError,
  readNdjsonLines: (source, onLine) => loadEngineUtils().readNdjsonLines(source, onLine),
});

export async function stopPlayback(): Promise<void> {
  await playbackSlot.stop();
}

/** Who started the child a line came from: the DAW transport or a soundcheck. */
export type PlaybackSource = 'session' | 'soundcheck';
export type PlaybackLineListener = (line: Record<string, unknown>, source: PlaybackSource) => void;

const lineListeners = new Set<PlaybackLineListener>();
// Counts slot starts, so a replaced child that is still closing cannot pass its
// last lines off as the new child's.
let playbackRun = 0;
let playbackSource: PlaybackSource | null = null;

function notifyLineListeners(line: Record<string, unknown>, source: PlaybackSource): void {
  for (const listener of [...lineListeners]) {
    try {
      listener(line, source);
    } catch (err) {
      logWarn(`playback line listener failed on ${String(line.type ?? 'error')} (${source}): ${(err as Error).message}`);
    }
  }
}

/**
 * Main-side view of playback.py: every line of the current child, whoever
 * started it, plus `{ error }` when it cannot start, exits with a failure or is
 * killed by a signal. A stop through stopPlayback() sends nothing. A line from
 * 'session' means the DAW transport has taken the one slot from the soundcheck.
 * Returns the unsubscribe function.
 */
export function onPlaybackLine(listener: PlaybackLineListener): () => void {
  lineListeners.add(listener);
  return () => {
    lineListeners.delete(listener);
  };
}

// Spawn playback.py on the one slot. A new playback replaces any in-flight one:
// playbackSlot.start() kills the old child so its finalize() closes the stream
// before we open a second one on the device.
function spawnPlayback(
  label: string,
  source: PlaybackSource,
  opts: PlaybackOptions,
  toRenderer: (data: Record<string, unknown>) => void = () => {},
): void {
  const args = loadEngineParsers().buildPlaybackArgs(opts);
  log(`${label}: spawned playback.py (session="${opts.sessionDir}" device="${opts.device ?? ''}" route="${opts.route ?? ''}" start=${opts.startOffsetSecs ?? 0} master=${opts.master ?? false})`);
  const run = ++playbackRun;
  playbackSource = source;
  const notify = (data: Record<string, unknown>) => {
    if (run === playbackRun) notifyLineListeners(data, source);
  };
  const emit = (data: Record<string, unknown>) => {
    toRenderer(data);
    notify(data);
  };
  playbackSlot.start({
    command: pythonBin(),
    args: [PLAYBACK_SCRIPT, ...args],
    env: childEnv(),
    label,
    onLine: emit,
    onError: (err) => emit({ error: err.message }),
    onExit: ({ code, signal, expected }) => {
      if (code !== 0 && code !== null) {
        logError(`${label}: playback.py exited with code ${code}`);
        emit({ error: `playback.py exited with code ${code}` });
      } else if (signal && !expected) {
        // Main listeners only: start-playback's renderer events stay as they were.
        logWarn(`${label}: playback.py was killed by ${signal}`);
        notify({ error: `playback.py was killed by ${signal}` });
      } else {
        log(`${label}: playback.py closed cleanly`);
      }
    },
  });
}

/**
 * Play a recorded session for a soundcheck (ADR-0176). Same entitlement check
 * and same slot as start-playback, but the lines go to onPlaybackLine only. A
 * session with a mix.json plays that mix instead of `route` (ADR-0173).
 */
export function startSoundcheckPlayback(opts: PlaybackOptions): SoundcheckResult {
  if (!isEntitled('virtual-soundcheck')) {
    return { success: false, error: SOUNDCHECK_NOT_ENTITLED_ERROR };
  }
  if (!opts.sessionDir) {
    return { success: false, error: NO_SESSION_DIR_ERROR };
  }
  spawnPlayback('soundcheck-playback', 'soundcheck', opts);
  return { success: true };
}

/**
 * Write one command to the soundcheck's running playback.py. False when it was
 * not sent (no license, nothing playing, or the DAW transport has the slot).
 * True only means sent: playback.py logs a command it rejects to stderr and
 * keeps playing as before.
 */
export function sendPlaybackCommand(cmd: PlaybackCommand): boolean {
  if (!isEntitled('virtual-soundcheck')) {
    logWarn(`soundcheck-playback: ${cmd.type} not sent, virtual-soundcheck is not licensed`);
    return false;
  }
  if (!playbackSlot.isRunning()) {
    log(`soundcheck-playback: ${cmd.type} not sent, nothing is playing`);
    return false;
  }
  if (playbackSource !== 'soundcheck') {
    logWarn(`soundcheck-playback: ${cmd.type} not sent, the DAW transport is playing`);
    return false;
  }
  playbackSlot.send(JSON.stringify(cmd) + '\n');
  return true;
}

// The session-mix module's real filesystem + shared validator. Loaded per
// call (cached by loadBundledCjs) so importing this module never needs the
// shared dist-cjs build.
function mixDeps(): SessionMixDeps {
  const mm = loadMixModel();
  return {
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    writeFile: (p, data) => fs.writeFileSync(p, data),
    rename: (from, to) => fs.renameSync(from, to),
    removeFile: (p) => fs.rmSync(p, { force: true }),
    exists: (p) => fs.existsSync(p),
    validate: (raw, tracks) => mm.validateSessionMix(raw, tracks),
    defaultMix: (tracks) => mm.defaultSessionMix(tracks) as SessionMixDto,
  };
}

const NO_SESSION = { success: false, error: NO_SESSION_DIR_ERROR } as const;

export function registerPlaybackHandlers(): void {
  // reveal-path — open a captured session folder in the OS file manager (#43).
  // openPath opens the folder itself; returns '' on success or an error string.
  ipcMain.handle('reveal-path', async (_event, targetPath: string) => {
    if (!targetPath || typeof targetPath !== 'string') return { success: false, error: 'no path' };
    const err = await shell.openPath(targetPath);
    if (err) {
      logWarn(`reveal-path: ${err}`);
      return { success: false, error: err };
    }
    return { success: true };
  });

  // read-session — load a captured session's session.json manifest so the
  // Virtual Soundcheck UI (#46) can list its tracks. Read-only, renderer-driven.
  ipcMain.handle('read-session', async (_event, sessionDir: string) => {
    if (!sessionDir || typeof sessionDir !== 'string') return { success: false, error: NO_SESSION_DIR_ERROR };
    const result = readSessionManifest(sessionDir);
    if (!result.success && result.error.startsWith(SESSION_READ_ERROR_PREFIX)) logWarn(`read-session: ${result.error.slice(SESSION_READ_ERROR_PREFIX.length)}`);
    return result;
  });

  // list-recorded-sessions — read-only discovery of valid captured-session
  // folders directly beneath the effective recording root for the DAW picker.
  ipcMain.handle('list-recorded-sessions', async () => ({
    success: true,
    sessions: recordedSessionSummaries(defaultRecordDir()),
  }));

  // start-playback — virtual soundcheck (#45). Spawn playback.py to play a
  // captured session's stems through the chosen output device with per-track
  // routing (or a stereo master fold when the device is too small / master is
  // set), forwarding its JSON-line events to the renderer as `playback-event`.
  // Modeled on start-live: a module-level process handle, line-buffered stdout,
  // SIGTERM on stop. No microphone grant (output only).
  ipcMain.handle('start-playback', async (event, opts: StartPlaybackOpts) => {
    // Virtual soundcheck is a Pro feature (#54) — enforced here as well as in
    // the renderer. Reading a session manifest stays free (data never locks).
    if (!isEntitled('virtual-soundcheck')) {
      return { success: false, error: SOUNDCHECK_NOT_ENTITLED_ERROR };
    }
    if (!opts.sessionDir) {
      return { success: false, error: NO_SESSION_DIR_ERROR };
    }
    // Mixer on (ADR-0173): validate + save the mix, then play exactly that file.
    if (opts.mix) {
      const saved = saveSessionMix(opts.sessionDir, opts.mix, mixDeps());
      if (!saved.success) return saved;
    }

    const wc = event.sender;
    spawnPlayback('start-playback', 'session', {
      sessionDir: opts.sessionDir,
      device: opts.device,
      route: opts.route,
      intervalSecs: opts.intervalSecs,
      startOffsetSecs: opts.startOffsetSecs,
      master: opts.master,
      ...(opts.mix ? { mix: mixFilePath(opts.sessionDir) } : {}),
    }, (data) => {
      if (!wc.isDestroyed()) wc.send('playback-event', data);
    });

    return { success: true };
  });

  // generate-session-peaks — Soundcheck per-track waveform data (#734). Decode
  // every track's stem into ADR-0004 min/max peak buckets via waveform_peaks.py
  // in a background child (never blocking the renderer on a multi-minute
  // decode), cached under userData/soundcheck-peaks so re-loads are instant.
  // No Pro-gate: like read-session ("data never locks"), waveform data is
  // derived local data; the Soundcheck feature UI is already Pro-gated in the
  // renderer.
  ipcMain.handle('generate-session-peaks', async (_event, sessionDir: string) => {
    if (!sessionDir || typeof sessionDir !== 'string') {
      return { success: false, error: NO_SESSION_DIR_ERROR };
    }
    return runWaveformPeaks(sessionDir, {
      python: pythonBin(),
      script: WAVEFORM_PEAKS_SCRIPT,
      env: childEnv(),
      cacheDir: path.join(app.getPath('userData'), 'soundcheck-peaks'),
      slot: peaksSlot,
      stat: (p) => {
        try {
          return fs.statSync(p).mtimeMs;
        } catch {
          return null;
        }
      },
      readFile: (p) => fs.readFileSync(p, 'utf8'),
      mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
      log,
      logWarn,
      logError,
      onProgress: (line) => log(`generate-session-peaks: ${JSON.stringify(line)}`),
    });
  });

  // stop-playback — SIGTERM the playback child so playback.py's signal handler
  // closes the output stream cleanly; SIGKILL as a fallback if it doesn't exit.
  ipcMain.handle('stop-playback', async () => {
    await stopPlayback();
    return { success: true };
  });

  // set-playback-routes — live re-route while playing (#759). Pushes the full
  // routing spec as an NDJSON set-routes command to the running playback.py
  // child's stdin; playback.py swaps the mix map atomically between blocks.
  // Fire-and-forget: no entitlement re-check (no device/lock change; we only
  // write to our own child's stdin), and { success: true } even when no child
  // is running (the slot no-ops). playback.py validates the spec itself and
  // logs a rejection to stderr — the renderer never sees a failure surface.
  ipcMain.handle('set-playback-routes', async (_event, opts: SetPlaybackRoutesOpts) => {
    if (!opts || typeof opts.route !== 'string' || !opts.route.trim()) {
      return { success: false, error: 'A routing spec is required.' };
    }
    playbackSlot.send(JSON.stringify({ type: 'set-routes', spec: opts.route }) + '\n');
    return { success: true };
  });

  // load-session-mix / save-session-mix — the session's mix.json (ADR-0173),
  // validated against session.json's tracks. Saving null turns the mixer off.
  // No Pro gate: mix data is the user's own local data ("data never locks").
  ipcMain.handle('load-session-mix', async (_event, sessionDir: string) => {
    if (!sessionDir || typeof sessionDir !== 'string') return NO_SESSION;
    return loadSessionMix(sessionDir, mixDeps());
  });

  ipcMain.handle('save-session-mix', async (_event, opts: SaveSessionMixOpts) => {
    if (!opts?.sessionDir) return NO_SESSION;
    return saveSessionMix(opts.sessionDir, opts.mix, mixDeps());
  });

  // set-playback-mix — live mix hot-swap (ADR-0173): validated here so the
  // renderer gets an actionable error, then pushed whole to playback.py's
  // stdin, which swaps it between blocks. A no-op when nothing is playing.
  ipcMain.handle('set-playback-mix', async (_event, opts: SetPlaybackMixOpts) => {
    if (!opts?.sessionDir) return NO_SESSION;
    const check = checkMixForSession(opts.sessionDir, opts.mix, mixDeps());
    if (!check.ok) return { success: false, error: check.error };
    playbackSlot.send(JSON.stringify({ type: 'set-mix', mix: opts.mix }) + '\n');
    return { success: true };
  });

  // start-bounce / cancel-bounce — offline render of main + printed buses.
  // Pro, like the playback it renders.
  ipcMain.handle('start-bounce', async (event, opts: StartBounceOpts) => {
    if (!isEntitled('virtual-soundcheck')) {
      return { success: false, error: 'Bouncing a mix requires a Pro license.' };
    }
    const wc = event.sender;
    return startBounce(opts, {
      ...mixDeps(),
      slot: bounceSlot,
      python: pythonBin(),
      script: BOUNCE_SCRIPT,
      env: childEnv(),
      buildArgs: (o) => loadEngineParsers().buildBounceArgs(o),
      send: (channel, data) => {
        if (!wc.isDestroyed()) wc.send(channel, data);
      },
      logError,
    });
  });

  ipcMain.handle('cancel-bounce', async () => {
    await bounceSlot.stop();
    return { success: true };
  });
}
