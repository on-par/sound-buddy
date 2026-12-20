// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Session mixer domain (ADR-0168, ADR-0173): read/validate/write a captured
// session's mix.json and drive the offline bounce (bounce.py). Electron-free:
// the filesystem, the shared validator and the python-stream slot are
// injected, so ipc/playback.ts's handlers stay thin wiring.

import * as path from 'path';
import type { OperationResult, SessionMixDto, LoadSessionMixResult, StartBounceOpts } from './api';
import type { PythonStreamSlot } from './python-stream';

export const MIX_FILE = 'mix.json';
export const BOUNCE_EVENT_CHANNEL = 'bounce-event';
const TMP_SUFFIX = '.tmp';
const JSON_INDENT = 2;

export interface MixTrackRef {
  id: string;
  kind: 'mono' | 'stereo';
}

export interface SessionMixDeps {
  readFile(p: string): string;
  writeFile(p: string, data: string): void;
  rename(from: string, to: string): void;
  removeFile(p: string): void;
  exists(p: string): boolean;
  validate(raw: unknown, tracks: readonly MixTrackRef[]): string[];
  defaultMix(tracks: readonly MixTrackRef[]): SessionMixDto;
}

export function mixFilePath(sessionDir: string): string {
  return path.join(sessionDir, MIX_FILE);
}

/** The track refs a mix is validated against: session.json tracks' ids
 *  (stream.py's `t<N>` for pre-#42 manifests that have none) and kinds. */
export function sessionTrackRefs(manifest: unknown): MixTrackRef[] | null {
  const tracks = (manifest as { tracks?: unknown } | null)?.tracks;
  if (!Array.isArray(tracks)) return null;
  const refs: MixTrackRef[] = [];
  for (const [i, t] of tracks.entries()) {
    const track = t as { id?: unknown; kind?: unknown };
    if (track.kind !== 'mono' && track.kind !== 'stereo') return null;
    refs.push({ id: typeof track.id === 'string' && track.id ? track.id : `t${i + 1}`, kind: track.kind });
  }
  return refs;
}

type TracksResult = { ok: true; tracks: MixTrackRef[] } | { ok: false; error: string };

function readTracks(sessionDir: string, deps: SessionMixDeps): TracksResult {
  try {
    const tracks = sessionTrackRefs(JSON.parse(deps.readFile(path.join(sessionDir, 'session.json'))));
    if (tracks) return { ok: true, tracks };
  } catch {
    /* fall through to the actionable message */
  }
  return { ok: false, error: 'This session\'s session.json is missing or has no tracks — re-open the session folder.' };
}

export function loadSessionMix(sessionDir: string, deps: SessionMixDeps): LoadSessionMixResult {
  const tracks = readTracks(sessionDir, deps);
  if (!tracks.ok) return { success: false, error: tracks.error };
  const file = mixFilePath(sessionDir);
  if (!deps.exists(file)) return { success: true, saved: false, mix: deps.defaultMix(tracks.tracks) };
  let raw: unknown;
  try {
    raw = JSON.parse(deps.readFile(file));
  } catch (err) {
    return {
      success: false,
      error: `This session's mix.json could not be read (${(err as Error).message}). Turn the mixer off to start a fresh mix.`,
    };
  }
  const errors = deps.validate(raw, tracks.tracks);
  if (errors.length > 0) return { success: false, error: errors.join(' ') };
  return { success: true, saved: true, mix: raw as SessionMixDto };
}

export type MixCheck = { ok: true } | { ok: false; error: string };

export function checkMixForSession(sessionDir: string, mix: SessionMixDto, deps: SessionMixDeps): MixCheck {
  const tracks = readTracks(sessionDir, deps);
  if (!tracks.ok) return tracks;
  const errors = deps.validate(mix, tracks.tracks);
  return errors.length > 0 ? { ok: false, error: errors.join(' ') } : { ok: true };
}

/** Validate then write mix.json through a temp file + rename, so a crash
 *  mid-write never leaves a truncated mix. `null` removes mix.json (mixer off). */
export function saveSessionMix(sessionDir: string, mix: SessionMixDto | null, deps: SessionMixDeps): OperationResult {
  const file = mixFilePath(sessionDir);
  try {
    if (mix === null) {
      if (deps.exists(file)) deps.removeFile(file);
      return { success: true };
    }
    const check = checkMixForSession(sessionDir, mix, deps);
    if (!check.ok) return { success: false, error: check.error };
    deps.writeFile(file + TMP_SUFFIX, JSON.stringify(mix, null, JSON_INDENT) + '\n');
    deps.rename(file + TMP_SUFFIX, file);
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: `Could not save the mix (${(err as Error).message}). Check that you have write access to the session folder.`,
    };
  }
}

export interface BounceDeps extends SessionMixDeps {
  slot: PythonStreamSlot;
  python: string;
  script: string;
  env: NodeJS.ProcessEnv;
  buildArgs(opts: { sessionDir: string; mix?: string }): string[];
  send(channel: string, data: unknown): void;
  logError(msg: string): void;
}

/** Save the mix (the bounce renders exactly what is on screen), then spawn
 *  bounce.py on it. Its NDJSON events go out on BOUNCE_EVENT_CHANNEL. */
export function startBounce(opts: StartBounceOpts, deps: BounceDeps): OperationResult {
  if (!opts?.sessionDir) return { success: false, error: 'Open a session before bouncing.' };
  if (deps.slot.isRunning()) {
    return { success: false, error: 'A bounce is already running. Wait for it to finish or press Cancel.' };
  }
  const saved = saveSessionMix(opts.sessionDir, opts.mix, deps);
  if (!saved.success) return saved;
  deps.slot.start({
    command: deps.python,
    args: [deps.script, ...deps.buildArgs({ sessionDir: opts.sessionDir, mix: mixFilePath(opts.sessionDir) })],
    env: deps.env,
    label: 'bounce',
    onLine: (data) => deps.send(BOUNCE_EVENT_CHANNEL, data),
    onError: (err) => deps.send(BOUNCE_EVENT_CHANNEL, { error: err.message }),
    onExit: ({ code, signal, expected }) => {
      // A Cancel (expected stop) is reported by bounce.py's own "cancelled".
      if (expected || code === 0) return;
      const how = code === null ? `was stopped by ${signal}` : `exited with code ${code}`;
      deps.logError(`bounce: bounce.py ${how}`);
      deps.send(BOUNCE_EVENT_CHANNEL, { error: `The bounce stopped early (bounce.py ${how}). Try the bounce again.` });
    },
  });
  return { success: true };
}
