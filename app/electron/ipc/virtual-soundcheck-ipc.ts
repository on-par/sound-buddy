// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Virtual Soundcheck IPC surface (ADR-0176 §16): the contract's channels
// and nothing else. Handlers check the shape of a request and hand it to the
// orchestrator, which holds every value and every decision. A request carries a
// step id or a strip number; any other field is dropped here. The console IP is
// taken once, at session start, and only to match the running console watch.

import { app, ipcMain, powerMonitor, type WebContents } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { log, logError, logWarn } from '../logger';
import { getSettings } from '../settings';
import { isEntitled } from '../license';
import { resolveAppFeatureFlags } from '../feature-flags';
import { loadBundledCjs } from '../bundled-cjs-loader';
import { loadConsoleModule } from '../console-loader';
import { SOUNDCHECK_COPY as COPY } from '../virtual-soundcheck/copy';
import type { SoundcheckPolicy } from '../virtual-soundcheck/session';
import {
  createSoundcheckOrchestrator,
  type SoundcheckEngines,
  type SoundcheckManifestTrack,
  type SoundcheckOrchestrator,
  type SoundcheckOrchestratorDeps,
} from '../virtual-soundcheck/orchestrator';
import { isValidConsoleIp } from './console-ip';
import { addConsoleLiveTapListener, latestConsoleLiveTapLink } from './console-live-tap';
import { createSharedConsoleSocket } from './console-shared-socket';
import type { SoundcheckTarget } from './console-soundcheck-write';
import { loadEngineSoundcheck } from './engine-loader';
import { onMeasurementLine } from './measurement-source';
import { onPlaybackLine, startSoundcheckPlayback, stopPlayback } from './playback';
import { childEnv, pythonBin, WAVEFORM_PEAKS_SCRIPT } from './shared';
import { peaksSlot, runWaveformPeaks } from './waveform-peaks';
import type { SessionPeaksDto } from './api';
import {
  SOUNDCHECK_IPC,
  SOUNDCHECK_STATE_CHANNEL,
  VIRTUAL_SOUNDCHECK_APPLY_SETTING,
  VIRTUAL_SOUNDCHECK_FLAG_ID,
  type SoundcheckResult,
  type SoundcheckSessionState,
  type SoundcheckTrackMapping,
  type StartSoundcheckSessionRequest,
} from './virtual-soundcheck-contract';

const CHANNEL_COUNT = 32;
const FX_RETURN_COUNT = 8;
const MAX_TRACKS = 256;
const MAX_STEP_ID_LENGTH = 128;

// ── Request checks ───────────────────────────────────────────────────────────
// Each returns a rebuilt value, so an extra field never travels further.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isWhole = (value: unknown, low: number, high: number): value is number =>
  Number.isInteger(value) && (value as number) >= low && (value as number) <= high;

function parseTrack(value: unknown): SoundcheckTrackMapping | null {
  if (!isRecord(value)) return null;
  const { trackIndex, channel, confirmed } = value;
  if (!isWhole(trackIndex, 0, MAX_TRACKS - 1) || !isWhole(channel, 1, CHANNEL_COUNT) || typeof confirmed !== 'boolean') return null;
  return { trackIndex, channel, confirmed };
}

export function parseStartRequest(value: unknown): StartSoundcheckSessionRequest | null {
  if (!isRecord(value)) return null;
  const { sessionDir, mode, ip } = value;
  if (typeof sessionDir !== 'string' || !path.isAbsolute(sessionDir)) return null;
  if (mode !== 'suggest' && mode !== 'apply') return null;
  if (ip !== null && !isValidConsoleIp(ip)) return null;
  if (!Array.isArray(value.tracks) || value.tracks.length > MAX_TRACKS) return null;
  const tracks = value.tracks.map(parseTrack);
  return tracks.every((t) => t !== null) ? { sessionDir, mode, ip, tracks } : null;
}

export function parseChannelRequest(value: unknown): number | null {
  return isRecord(value) && isWhole(value.channel, 1, CHANNEL_COUNT) ? value.channel : null;
}

export function parseStepRequest(value: unknown): string | null {
  if (!isRecord(value) || typeof value.stepId !== 'string') return null;
  return value.stepId.length > 0 && value.stepId.length <= MAX_STEP_ID_LENGTH ? value.stepId : null;
}

/** Exactly one strip. The writer reads a missing target as the whole session, so none ever gets that far. */
export function parseRevertRequest(value: unknown): SoundcheckTarget | null {
  if (!isRecord(value)) return null;
  const { channel, fxReturn } = value;
  if (fxReturn === undefined && isWhole(channel, 1, CHANNEL_COUNT)) return { channel };
  if (channel === undefined && isWhole(fxReturn, 1, FX_RETURN_COUNT)) return { fxReturn };
  return null;
}

// ── Real effects ─────────────────────────────────────────────────────────────

/**
 * The gates, read fresh. The setting and the flag id are looked up by their
 * contract names: until a build registers them they read as off.
 */
export function readPolicy(): SoundcheckPolicy {
  try {
    const settings = getSettings();
    const flags: Readonly<Record<string, boolean>> = resolveAppFeatureFlags(process.env, settings);
    return {
      featureEnabled: flags[VIRTUAL_SOUNDCHECK_FLAG_ID] === true,
      entitled: isEntitled('virtual-soundcheck') && isEntitled('live-monitoring'),
      consentGranted: settings.consoleNetworkConsentGranted === true,
      applyEnabled: (settings as unknown as Record<string, unknown>)[VIRTUAL_SOUNDCHECK_APPLY_SETTING] === true,
    };
  } catch (err) {
    logWarn(`soundcheck-ipc: settings did not read, so every gate is closed: ${String(err)}`);
    return { featureEnabled: false, entitled: false, consentGranted: false, applyEnabled: false };
  }
}

export function readRecording(sessionDir: string): readonly SoundcheckManifestTrack[] | null {
  const name = path.basename(sessionDir);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8')) as { tracks?: unknown } | null;
    if (Array.isArray(manifest?.tracks) && manifest.tracks.every(isRecord)) return manifest.tracks;
    logWarn(`soundcheck-ipc: session.json of ${name} has no track list`);
  } catch (err) {
    logWarn(`soundcheck-ipc: session.json of ${name} did not read: ${(err as { code?: string }).code ?? (err as Error).name}`);
  }
  return null;
}

/** The Session tab's cached waveform peaks, made now when there are none. */
export async function readPeaks(sessionDir: string): Promise<SessionPeaksDto | null> {
  const result = await runWaveformPeaks(sessionDir, {
    python: pythonBin(),
    script: WAVEFORM_PEAKS_SCRIPT,
    env: childEnv(),
    cacheDir: path.join(app.getPath('userData'), 'soundcheck-peaks'),
    slot: peaksSlot,
    stat: (file) => {
      try {
        return fs.statSync(file).mtimeMs;
      } catch (err) {
        log(`soundcheck-ipc: no modified time for a recording file: ${(err as { code?: string }).code}`);
        return null;
      }
    },
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    mkdir: (dir) => fs.mkdirSync(dir, { recursive: true }),
    log,
    logWarn,
    logError,
  });
  if (result.success) return result.peaks;
  logWarn(`soundcheck-ipc: waveform peaks of ${path.basename(sessionDir)} were not made: ${result.error}`);
  return null;
}

export function loadSoundcheckEngines(): SoundcheckEngines {
  const features = loadBundledCjs<typeof import('@sound-buddy/audio-engine/dist-cjs/analyze/listen-features')>('engine', 'analyze/listen-features.js');
  const { GRID_FREQS } = loadBundledCjs<typeof import('@sound-buddy/audio-engine/dist-cjs/profiles/index')>('engine', 'profiles/index.js');
  return {
    soundcheck: loadEngineSoundcheck(),
    pass: {
      gridFreqs: GRID_FREQS,
      extractTickListenFeatures: features.extractTickListenFeatures,
      integratedLoudnessDb: features.integratedLoudnessDb,
      loudnessRangeDb: features.loudnessRangeDb,
    },
    vocal: {
      ...loadBundledCjs<typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/ltas')>('engine', 'vocal-eq/ltas.js'),
      ...loadBundledCjs<typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/peq')>('engine', 'vocal-eq/peq.js'),
      ...loadBundledCjs<typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/solve')>('engine', 'vocal-eq/solve.js'),
    },
    ratios: loadBundledCjs<typeof import('@sound-buddy/console/dist-cjs/soundcheck-scaling')>('console', 'soundcheck-scaling.js'),
    reachableKinds: loadConsoleModule().SOUNDCHECK_REACHABLE_KINDS,
  };
}

function onPowerEvent(listener: (event: 'suspend' | 'lock-screen') => void): () => void {
  const suspend = (): void => listener('suspend');
  const lock = (): void => listener('lock-screen');
  powerMonitor.on('suspend', suspend);
  powerMonitor.on('lock-screen', lock);
  return () => {
    powerMonitor.off('suspend', suspend);
    powerMonitor.off('lock-screen', lock);
  };
}

export function createDefaultDeps(onState: (state: SoundcheckSessionState) => void): SoundcheckOrchestratorDeps {
  return {
    engines: loadSoundcheckEngines(),
    getPolicy: readPolicy,
    openSocket: (ip) => createSharedConsoleSocket({ log }, ip),
    onLiveTap: addConsoleLiveTapListener,
    latestLink: latestConsoleLiveTapLink,
    onMeasurementLine,
    onPowerEvent,
    capturesDir: path.join(app.getPath('userData'), 'console-captures'),
    writeFile: async (file, contents) => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, contents);
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    startTimer: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    log,
    logWarn,
    playback: {
      start: startSoundcheckPlayback,
      stop: stopPlayback,
      onLine: onPlaybackLine,
      // The contract has no output device yet, so playback.py picks the default.
      outputDevice: () => undefined,
    },
    readRecording,
    readPeaks,
    onState,
  };
}

// ── Handlers ─────────────────────────────────────────────────────────────────

type CreateOrchestrator = (onState: (state: SoundcheckSessionState) => void) => SoundcheckOrchestrator;

export function registerVirtualSoundcheckHandlers(
  create: CreateOrchestrator = (onState) => createSoundcheckOrchestrator(createDefaultDeps(onState))
): void {
  /** Every window that talked to these handlers gets the state. */
  const windows = new Set<WebContents>();
  let orchestrator: SoundcheckOrchestrator | null = null;

  const pushState = (state: SoundcheckSessionState): void => {
    for (const window of [...windows]) {
      if (window.isDestroyed()) windows.delete(window);
      else window.send(SOUNDCHECK_STATE_CHANNEL, state);
    }
  };

  /** On a Mac the app outlives its window. A session nobody can see must not go on (§1). */
  const windowClosed = (window: WebContents): void => {
    windows.delete(window);
    if (windows.size > 0) return;
    orchestrator?.stopSession().catch((err: unknown) => logError(`${SOUNDCHECK_IPC.stopSession} failed after the window closed`, err));
  };

  /** Made on first use, so starting the app loads no engine and touches nothing. */
  const machine = (sender: WebContents): SoundcheckOrchestrator => {
    if (!windows.has(sender)) {
      windows.add(sender);
      sender.once('destroyed', () => windowClosed(sender));
    }
    orchestrator ??= create(pushState);
    return orchestrator;
  };

  /** `parse` returns null for a request that is not complete. */
  function handle<T>(channel: string, parse: (payload: unknown) => T | null, run: (m: SoundcheckOrchestrator, request: T) => SoundcheckResult | Promise<SoundcheckResult>): void {
    ipcMain.handle(channel, async (event, payload: unknown): Promise<SoundcheckResult> => {
      const request = parse(payload);
      if (request === null) {
        logWarn(`${channel}: refused an incomplete request`);
        return { success: false, error: COPY.badRequest };
      }
      try {
        return await run(machine(event.sender), request);
      } catch (err) {
        logError(`${channel} failed`, err);
        return { success: false, error: COPY.stoppedEarly };
      }
    });
  }
  const noPayload = (): true => true;

  handle(SOUNDCHECK_IPC.startSession, parseStartRequest, (m, request) => m.startSession(request));
  handle(SOUNDCHECK_IPC.stopSession, noPayload, (m) => m.stopSession());
  handle(SOUNDCHECK_IPC.startChannel, parseChannelRequest, (m, channel) => m.startChannel(channel));
  handle(SOUNDCHECK_IPC.stopChannel, parseChannelRequest, (m, channel) => m.stopChannel(channel));
  handle(SOUNDCHECK_IPC.armApply, noPayload, (m) => m.arm());
  handle(SOUNDCHECK_IPC.disarmApply, noPayload, (m) => m.disarm());
  handle(SOUNDCHECK_IPC.applyStep, parseStepRequest, (m, stepId) => m.applyStep(stepId));
  handle(SOUNDCHECK_IPC.runAutoMix, noPayload, (m) => m.runAutoMix());
  handle(SOUNDCHECK_IPC.revertChannel, parseRevertRequest, (m, target) => m.revertChannel(target));
  handle(SOUNDCHECK_IPC.revertSession, noPayload, (m) => m.revertSession());
  ipcMain.handle(SOUNDCHECK_IPC.getState, (event) => machine(event.sender).getState());
}
