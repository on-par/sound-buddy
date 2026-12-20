// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Main-process side of the native mix helper, sb-mix-engine (#1936,
// ADR-0171). The helper is a separate signed binary: it hosts Audio Units
// (out of process) and renders a session's mix.json offline, talking NDJSON
// on stdout. Everything here is Electron-free — spawn and binary lookup are
// injected — so ipc/mix-engine.ts stays a thin IPC shim.

import * as path from 'path';
import type {
  MixPluginDto, RenderedFileDto, MixEngineEvent, RenderMixNativeOpts,
  ListMixPluginsResult, RenderMixNativeResult, CancelRenderMixNativeResult,
} from './ipc/api';

export const MIX_ENGINE_BINARY = 'sb-mix-engine';
export const MIX_ENGINE_CANCEL_SIGNAL: NodeJS.Signals = 'SIGTERM';
/** Where a render lands when the caller does not choose: inside the session. */
export const DEFAULT_RENDER_SUBDIR = 'mixdown';
const MIX_FILENAME = 'mix.json';
const STDERR_LOG_LIMIT = 2000;

export type {
  MixPluginDto, RenderedFileDto, MixEngineEvent, RenderMixNativeOpts,
  ListMixPluginsResult, RenderMixNativeResult, CancelRenderMixNativeResult,
} from './ipc/api';

type Json = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

function parsePlugin(v: unknown): MixPluginDto | null {
  const p = v as Json | null;
  if (!p || typeof p !== 'object') return null;
  if (!isStr(p.componentId) || !isStr(p.name) || !isStr(p.manufacturer) || typeof p.hasCustomView !== 'boolean') return null;
  return { componentId: p.componentId, name: p.name, manufacturer: p.manufacturer, hasCustomView: p.hasCustomView };
}

function parseRendered(v: unknown): RenderedFileDto | null {
  const f = v as Json | null;
  return f && typeof f === 'object' && isStr(f.id) && isStr(f.path) ? { id: f.id, path: f.path } : null;
}

/** One stdout line -> a typed event, or null if it is not one we trust. */
export function parseMixEngineLine(line: string): MixEngineEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Json;
  switch (e.type) {
    case 'plugins':
      if (!Array.isArray(e.plugins)) return null;
      return { type: 'plugins', plugins: e.plugins.map(parsePlugin).filter((p): p is MixPluginDto => p !== null) };
    case 'start':
      if (!isNum(e.durationSeconds) || !isNum(e.sampleRate) || !Array.isArray(e.outputs)) return null;
      return { type: 'start', durationSeconds: e.durationSeconds, sampleRate: e.sampleRate, outputs: e.outputs.filter(isStr) };
    case 'progress':
      if (!isNum(e.fraction) || !isNum(e.renderedSeconds)) return null;
      return { type: 'progress', fraction: e.fraction, renderedSeconds: e.renderedSeconds };
    case 'warning':
      return isStr(e.message) ? { type: 'warning', message: e.message } : null;
    case 'done':
      if (!Array.isArray(e.outputs) || !isNum(e.seconds)) return null;
      return { type: 'done', outputs: e.outputs.map(parseRendered).filter((f): f is RenderedFileDto => f !== null), seconds: e.seconds };
    case 'cancelled':
      return { type: 'cancelled' };
    case 'error':
      return isStr(e.code) && isStr(e.message) ? { type: 'error', code: e.code, message: e.message } : null;
    default:
      return null;
  }
}

/** Splits a byte stream into lines (tolerating \r\n and blank lines). */
export function createLineSplitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let pending = '';
  const emit = (l: string) => {
    const t = l.replace(/\r$/, '');
    if (t.trim()) onLine(t);
  };
  return {
    push(chunk) {
      pending += chunk;
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      parts.forEach(emit);
    },
    flush() {
      if (pending) emit(pending);
      pending = '';
    },
  };
}

/** Dev builds, most-optimised first. SwiftPM's layout differs between
 *  toolchains, so both the old and new product directories are listed. */
export function mixEngineDevCandidates(repoRoot: string): string[] {
  const build = path.join(repoRoot, 'native', 'mix-engine', '.build');
  return [
    path.join(build, 'out', 'Products', 'Release'),
    path.join(build, 'arm64-apple-macosx', 'release'),
    path.join(build, 'release'),
    path.join(build, 'out', 'Products', 'Debug'),
    path.join(build, 'arm64-apple-macosx', 'debug'),
    path.join(build, 'debug'),
  ].map((dir) => path.join(dir, MIX_ENGINE_BINARY));
}

export interface ResolveMixEngineOpts {
  isPackaged: boolean;
  resourcesPath: string;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  exists: (p: string) => boolean;
}

/** The helper to spawn, or null when none is installed. */
export function resolveMixEngineBin(o: ResolveMixEngineOpts): string | null {
  if (o.isPackaged) {
    const bundled = path.join(o.resourcesPath, 'bin', MIX_ENGINE_BINARY);
    return o.exists(bundled) ? bundled : null;
  }
  const override = o.env.SOUND_BUDDY_MIX_ENGINE;
  if (override && o.exists(override)) return override;
  return mixEngineDevCandidates(o.repoRoot).find(o.exists) ?? null;
}

export function buildRenderArgs(opts: RenderMixNativeOpts): string[] {
  const args = [
    'render',
    '--session', opts.sessionDir,
    '--mix', opts.mixPath ?? path.join(opts.sessionDir, MIX_FILENAME),
    '--out', opts.outDir ?? path.join(opts.sessionDir, DEFAULT_RENDER_SUBDIR),
  ];
  if (opts.tailSeconds !== undefined) args.push('--tail', String(opts.tailSeconds));
  return args;
}

/** The slice of ChildProcess the runner uses. */
export interface MixEngineChild {
  stdout: { on(ev: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(ev: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  on(ev: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(ev: 'error', cb: (err: Error) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface MixEngineRunnerDeps {
  spawn: (command: string, args: string[]) => MixEngineChild;
  resolveBin: () => string | null;
  log: (message: string) => void;
}

const MISSING_HELPER = 'The Sound Buddy mix engine is missing from this install — reinstall Sound Buddy (developers: run `swift build --package-path native/mix-engine`).';

interface RunOutcome {
  events: MixEngineEvent[];
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

export function createMixEngineRunner(deps: MixEngineRunnerDeps) {
  let rendering: { child: MixEngineChild; cancelRequested: boolean; exited: Promise<void> } | null = null;

  function run(bin: string, args: string[], onEvent?: (e: MixEngineEvent) => void): { child: MixEngineChild; done: Promise<RunOutcome> } {
    const child = deps.spawn(bin, args);
    const events: MixEngineEvent[] = [];
    let stderr = '';
    const splitter = createLineSplitter((line) => {
      const e = parseMixEngineLine(line);
      if (!e) {
        deps.log(`mix-engine: ignored output line: ${line.slice(0, 200)}`);
        return;
      }
      events.push(e);
      onEvent?.(e);
    });
    child.stdout?.on('data', (c) => splitter.push(c.toString()));
    child.stderr?.on('data', (c) => {
      stderr = (stderr + c.toString()).slice(-STDERR_LOG_LIMIT);
    });
    const done = new Promise<RunOutcome>((resolve) => {
      let settled = false;
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        resolve({ events, code: null, signal: null, spawnError: err });
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        splitter.flush();
        if (stderr.trim()) deps.log(`mix-engine ${args[0]} stderr: ${stderr.trim()}`);
        resolve({ events, code, signal });
      });
    });
    return { child, done };
  }

  function exitText(o: RunOutcome): string {
    return o.signal ? `signal ${o.signal}` : `exit ${o.code}`;
  }

  return {
    isRendering: () => rendering !== null,

    async listPlugins(): Promise<ListMixPluginsResult> {
      const bin = deps.resolveBin();
      if (!bin) return { success: false, error: MISSING_HELPER };
      const o = await run(bin, ['list-plugins']).done;
      if (o.spawnError) return { success: false, error: `Could not start the mix engine (${o.spawnError.message}) — reinstall Sound Buddy.` };
      const listed = o.events.find((e): e is Extract<MixEngineEvent, { type: 'plugins' }> => e.type === 'plugins');
      if (listed) return { success: true, plugins: listed.plugins };
      const err = o.events.find((e): e is Extract<MixEngineEvent, { type: 'error' }> => e.type === 'error');
      if (err) return { success: false, error: err.message };
      return { success: false, error: `The mix engine stopped (${exitText(o)}) before listing plugins — a broken Audio Unit may be crashing it; remove recently installed plugins and try again.` };
    },

    async render(opts: RenderMixNativeOpts, onEvent: (e: MixEngineEvent) => void): Promise<RenderMixNativeResult> {
      if (rendering) return { success: false, error: 'A mix render is already running — wait for it to finish or cancel it.' };
      const bin = deps.resolveBin();
      if (!bin) return { success: false, error: MISSING_HELPER };
      const { child, done } = run(bin, buildRenderArgs(opts), onEvent);
      const current = { child, cancelRequested: false, exited: done.then(() => undefined) };
      rendering = current;
      deps.log(`mix-engine: render started (session="${opts.sessionDir}")`);
      const o = await done;
      rendering = null;
      if (o.spawnError) return { success: false, error: `Could not start the mix engine (${o.spawnError.message}) — reinstall Sound Buddy.` };
      const last = [...o.events].reverse().find((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled');
      if (last?.type === 'done') return { success: true, outputs: last.outputs, seconds: last.seconds };
      if (last?.type === 'cancelled' || current.cancelRequested) return { success: false, cancelled: true, error: 'Render cancelled.' };
      if (last?.type === 'error') return { success: false, code: last.code, error: last.message };
      return { success: false, error: `The mix engine stopped (${exitText(o)}) before finishing — a plugin may have crashed it; bypass inserts one at a time to find it.` };
    },

    async cancel(): Promise<CancelRenderMixNativeResult> {
      const current = rendering;
      if (!current) return { success: false, error: 'No render is running.' };
      current.cancelRequested = true;
      current.child.kill(MIX_ENGINE_CANCEL_SIGNAL);
      await current.exited;
      return { success: true };
    },
  };
}

export type MixEngineRunner = ReturnType<typeof createMixEngineRunner>;
