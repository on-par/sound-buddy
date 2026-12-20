// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Main-process side of `sb-mix-engine live` (ADR-0174): the Record take's
// "Print processed mix". The helper records the armed tracks' dry stems
// (stream.py's layout and session.json) and, in the same real-time cycle,
// runs the session mix and prints Main + every `print: true` bus. It talks
// NDJSON on stdout and takes `set-mix` / `stop` lines on stdin; SIGTERM
// finalises every file. Electron-free (spawn and binary lookup injected) so
// ipc/record-take.ts stays a thin shim. One print take at a time.

import type {
  LivePrintEvent, LivePrintLatency, LivePrintLevel, LivePrintLoad, LivePrintXruns, RenderedFileDto,
} from './ipc/api';
import type { SessionMix } from '@sound-buddy/shared';
import { createLineSplitter } from './mix-engine';

export const LIVE_PRINT_STOP_SIGNAL: NodeJS.Signals = 'SIGTERM';
/** Opening the device and loading every Audio Unit; past this the helper is hung. */
export const LIVE_PRINT_START_TIMEOUT_MS = 20_000;
/** Finalising a long take's WAV headers is quick; past this the helper is stuck. */
export const LIVE_PRINT_STOP_GRACE_MS = 10_000;
const STDERR_LOG_LIMIT = 2000;
const IGNORED_LINE_LOG_LIMIT = 200;
/** mix-model.ts MIX_MODEL_VERSION (type-only import, so mirrored here). */
const MIX_VERSION = 1;

export interface LivePrintSpawnOpts {
  /** `<take>/inputs-1`: dry stems + session.json, exactly as stream.py writes them. */
  sessionDir: string;
  /** `<take>/print`: main.wav + bus-<id>.wav. */
  printDir: string;
  /** mix.json the helper reads (written beside the print so the take keeps its mix). */
  mixPath: string;
  /** stream.py channel tokens ("N" / "N-M"), one per armed track, in order. */
  tokens: string[];
  labels: string[];
  /** CoreAudio device name (or UID). */
  deviceName: string;
  playOut: boolean;
  meterIntervalSecs?: number;
}

export function buildLiveArgs(o: LivePrintSpawnOpts): string[] {
  const args = [
    'live', '--session', o.sessionDir, '--print-dir', o.printDir, '--channels', o.tokens.join(','),
    '--labels', JSON.stringify(o.labels), '--mix', o.mixPath, '--device', o.deviceName,
  ];
  if (o.playOut) args.push('--play-out');
  if (o.meterIntervalSecs !== undefined) args.push('--meter-interval', String(o.meterIntervalSecs));
  return args;
}

type Json = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function files(v: unknown): RenderedFileDto[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((f): f is Json => isObj(f) && isStr(f.id) && isStr(f.path)).map((f) => ({ id: f.id as string, path: f.path as string }));
}

function levels(v: unknown): LivePrintLevel[] | null {
  if (!Array.isArray(v)) return null;
  return v
    .filter((l): l is Json => isObj(l) && isStr(l.id) && isNum(l.peakDb) && isNum(l.rmsDb))
    .map((l) => ({ id: l.id as string, peakDb: l.peakDb as number, rmsDb: l.rmsDb as number }));
}

function load(v: unknown): LivePrintLoad | null {
  return isObj(v) && isNum(v.average) && isNum(v.peak) ? { average: v.average, peak: v.peak } : null;
}

function xruns(v: unknown): LivePrintXruns | null {
  return isObj(v) && isNum(v.overloads) && isNum(v.renderErrors) && isNum(v.droppedFrames)
    ? { overloads: v.overloads, renderErrors: v.renderErrors, droppedFrames: v.droppedFrames }
    : null;
}

function latency(v: unknown): LivePrintLatency | null {
  if (!isObj(v) || !isNum(v.inputMs) || !isNum(v.pluginMs)) return null;
  return {
    inputMs: v.inputMs,
    pluginMs: v.pluginMs,
    ...(isNum(v.outputMs) ? { outputMs: v.outputMs } : {}),
    ...(isNum(v.roundTripMs) ? { roundTripMs: v.roundTripMs } : {}),
  };
}

/** One stdout line -> a typed event, or null if it is not one we trust. */
export function parseLivePrintLine(line: string): LivePrintEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  const e = raw;
  switch (e.type) {
    case 'started': {
      const stems = files(e.stems), prints = files(e.prints), lat = latency(e.latency);
      if (!isStr(e.device) || !isNum(e.sampleRate) || !isNum(e.bufferFrames) || typeof e.playOut !== 'boolean'
        || !stems || !prints || !lat) return null;
      return { type: 'started', device: e.device, sampleRate: e.sampleRate, bufferFrames: e.bufferFrames, playOut: e.playOut, stems, prints, latency: lat };
    }
    case 'meters': {
      const tracks = levels(e.tracks), buses = levels(e.buses), l = load(e.load);
      return tracks && buses && l ? { type: 'meters', tracks, buses, load: l } : null;
    }
    case 'xrun': {
      const x = xruns(e);
      return x ? { type: 'xrun', ...x } : null;
    }
    case 'mix-applied':
      return typeof e.rebuilt === 'boolean' ? { type: 'mix-applied', rebuilt: e.rebuilt } : null;
    case 'warning':
      return isStr(e.message) ? { type: 'warning', message: e.message } : null;
    case 'error':
      return isStr(e.code) && isStr(e.message) ? { type: 'error', code: e.code, message: e.message } : null;
    case 'stopped': {
      const stems = files(e.stems), prints = files(e.prints), x = xruns(e.xruns), l = load(e.load);
      if (!stems || !prints || !x || !l || !isStr(e.sessionJson) || !isNum(e.frames) || !isNum(e.seconds) || !isNum(e.cpuPercent)) return null;
      return { type: 'stopped', stems, prints, sessionJson: e.sessionJson, frames: e.frames, seconds: e.seconds, xruns: x, load: l, cpuPercent: e.cpuPercent };
    }
    default:
      return null;
  }
}

/**
 * The checks main can make before spawning: a SessionMix-shaped object with
 * exactly one strip per armed track, in stream.py's ids (t1…tN). The helper
 * runs the full validateSessionMix port and reports anything else.
 */
export function checkPrintMix(raw: unknown, trackCount: number): string | null {
  if (!isObj(raw) || !Array.isArray(raw.tracks) || !Array.isArray(raw.buses) || !isObj(raw.main)) {
    return 'The print needs a session mix — use the default mix or pick a mix.json.';
  }
  if (raw.version !== MIX_VERSION) return `The mix must be version ${MIX_VERSION} — re-save it from the Session tab.`;
  const ids = raw.tracks.map((t) => (isObj(t) ? t.trackId : undefined));
  if (ids.length !== trackCount) {
    const strips = `${ids.length} track strip${ids.length === 1 ? '' : 's'}`;
    const armed = `${trackCount} track${trackCount === 1 ? ' is' : 's are'}`;
    return `The mix has ${strips} but ${armed} armed — pick a mix saved for these tracks, or use the default mix.`;
  }
  const want = Array.from({ length: trackCount }, (_, i) => `t${i + 1}`);
  if (ids.some((id, i) => id !== want[i])) {
    return `The mix's tracks must be ${want.join(', ')} in Record tab order — pick a mix saved for these tracks, or use the default mix.`;
  }
  return null;
}

/** The slice of ChildProcess the runner uses. */
export interface LivePrintChild {
  stdout: { on(ev: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(ev: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  stdin: { write(chunk: string): boolean; end(): void } | null;
  on(ev: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(ev: 'error', cb: (err: Error) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface LivePrintRunnerDeps {
  spawn: (command: string, args: string[]) => LivePrintChild;
  resolveBin: () => string | null;
  log: (message: string) => void;
}

export type LivePrintStartResult = { success: true } | { success: false; error: string; code?: string };
type StoppedEvent = Extract<LivePrintEvent, { type: 'stopped' }>;

const MISSING_HELPER = 'The Sound Buddy mix engine is missing from this install — reinstall Sound Buddy, or turn off Print processed mix (developers: run `swift build --package-path native/mix-engine`).';
const ALREADY_RUNNING = 'A processed print is already recording.';
const NOT_RUNNING = 'No processed print is recording.';

export function createLivePrintRunner(deps: LivePrintRunnerDeps) {
  let current: { child: LivePrintChild; exited: Promise<void> } | null = null;
  // The last run's stopped event, handed back once by stop().
  let lastStopped: StoppedEvent | null = null;

  function start(opts: LivePrintSpawnOpts, onEvent: (e: LivePrintEvent) => void): Promise<LivePrintStartResult> {
    if (current) return Promise.resolve({ success: false, error: ALREADY_RUNNING });
    const bin = deps.resolveBin();
    if (!bin) return Promise.resolve({ success: false, error: MISSING_HELPER });
    lastStopped = null;
    const child = deps.spawn(bin, buildLiveArgs(opts));
    let stderr = '';
    let settle: ((r: LivePrintStartResult) => void) | null = null;
    let lastError: { code: string; message: string } | null = null;
    const result = new Promise<LivePrintStartResult>((resolve) => { settle = resolve; });
    const finish = (r: LivePrintStartResult) => {
      if (!settle) return;
      const s = settle;
      settle = null;
      clearTimeout(timer);
      s(r);
    };
    const timer = setTimeout(() => {
      if (!settle) return;
      child.kill('SIGKILL');
      finish({ success: false, error: 'The mix engine did not start within 20 seconds — remove plugins one at a time, or turn off Print processed mix.' });
    }, LIVE_PRINT_START_TIMEOUT_MS);

    const splitter = createLineSplitter((line) => {
      const e = parseLivePrintLine(line);
      if (!e) {
        deps.log(`live-print: ignored output line: ${line.slice(0, IGNORED_LINE_LOG_LIMIT)}`);
        return;
      }
      if (e.type === 'error') lastError = { code: e.code, message: e.message };
      if (e.type === 'stopped') lastStopped = e;
      onEvent(e);
      if (e.type === 'started') finish({ success: true });
    });
    child.stdout?.on('data', (c) => splitter.push(c.toString()));
    child.stderr?.on('data', (c) => { stderr = (stderr + c.toString()).slice(-STDERR_LOG_LIMIT); });

    const exited = new Promise<void>((resolve) => {
      let done = false;
      const end = (failure: string, code?: string) => {
        if (done) return;
        done = true;
        if (current?.child === child) current = null;
        finish(code ? { success: false, code, error: failure } : { success: false, error: failure });
        resolve();
      };
      child.on('error', (err) => end(`Could not start the mix engine (${err.message}) — reinstall Sound Buddy, or turn off Print processed mix.`));
      child.on('close', (code, signal) => {
        splitter.flush();
        if (stderr.trim()) deps.log(`live-print stderr: ${stderr.trim()}`);
        const how = signal ? `signal ${signal}` : `exit ${code}`;
        if (lastError) end(lastError.message, lastError.code);
        else end(`The mix engine stopped (${how}) before recording — a plugin may have crashed it; turn off Print processed mix to record dry only.`);
      });
    });
    current = { child, exited };
    deps.log(`live-print: started (device="${opts.deviceName}" tracks=${opts.tokens.length} playOut=${opts.playOut})`);
    return result;
  }

  return {
    isRunning: () => current !== null,
    start,

    setMix(mix: SessionMix): { success: true } | { success: false; error: string } {
      if (!current?.child.stdin) return { success: false, error: NOT_RUNNING };
      current.child.stdin.write(`${JSON.stringify({ cmd: 'set-mix', mix })}\n`);
      return { success: true };
    },

    /** SIGTERM, then wait: the helper drains, closes every WAV and writes session.json. */
    async stop(): Promise<{ stopped: StoppedEvent | null }> {
      const run = current;
      if (run) {
        run.child.kill(LIVE_PRINT_STOP_SIGNAL);
        const force = setTimeout(() => {
          deps.log('live-print: helper did not exit after SIGTERM; killing it');
          run.child.kill('SIGKILL');
        }, LIVE_PRINT_STOP_GRACE_MS);
        await run.exited;
        clearTimeout(force);
      }
      const stopped = lastStopped;
      lastStopped = null;
      return { stopped };
    },
  };
}

export type LivePrintRunner = ReturnType<typeof createLivePrintRunner>;
