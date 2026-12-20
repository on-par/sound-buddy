// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { defaultSessionMix, validateSessionMix } from '../../../packages/shared/src/mix-model';
import {
  BOUNCE_EVENT_CHANNEL,
  mixFilePath,
  sessionTrackRefs,
  loadSessionMix,
  saveSessionMix,
  checkMixForSession,
  startBounce,
  type SessionMixDeps,
  type BounceDeps,
} from './session-mix';
import type { SessionMixDto } from './api';

const SESSION = '/rec/sunday';
const MANIFEST = JSON.stringify({
  sampleRate: 48000,
  tracks: [
    { id: 't1', label: 'Kick', kind: 'mono', file: '01.wav' },
    { label: 'OH', kind: 'stereo', file: '02.wav' }, // pre-#42: no id
  ],
});
const TRACKS = [{ id: 't1', kind: 'mono' as const }, { id: 't2', kind: 'stereo' as const }];

function memFs(files: Record<string, string>): SessionMixDeps & { files: Record<string, string> } {
  return {
    files,
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p];
    },
    writeFile: (p, data) => {
      files[p] = data;
    },
    rename: (from, to) => {
      files[to] = files[from];
      delete files[from];
    },
    removeFile: (p) => {
      delete files[p];
    },
    exists: (p) => p in files,
    validate: validateSessionMix,
    defaultMix: (tracks) => defaultSessionMix(tracks) as SessionMixDto,
  };
}

function sessionFs(extra: Record<string, string> = {}) {
  return memFs({ [`${SESSION}/session.json`]: MANIFEST, ...extra });
}

describe('sessionTrackRefs', () => {
  it('reads ids and kinds, filling stream.py t<N> ids for old manifests', () => {
    expect(sessionTrackRefs(JSON.parse(MANIFEST))).toEqual(TRACKS);
  });

  it('rejects a manifest without tracks', () => {
    expect(sessionTrackRefs({})).toBeNull();
    expect(sessionTrackRefs(null)).toBeNull();
    expect(sessionTrackRefs({ tracks: [{ kind: 'quad' }] })).toBeNull();
  });
});

describe('loadSessionMix', () => {
  it('returns the default mix, unsaved, when the session has no mix.json', () => {
    const result = loadSessionMix(SESSION, sessionFs());
    expect(result).toEqual({ success: true, saved: false, mix: defaultSessionMix(TRACKS) });
  });

  it('returns the saved mix when it validates', () => {
    const mix = { ...defaultSessionMix(TRACKS), main: { gainDb: -3, mute: false, output: [2, 3], inserts: [] } };
    const result = loadSessionMix(SESSION, sessionFs({ [mixFilePath(SESSION)]: JSON.stringify(mix) }));
    expect(result).toEqual({ success: true, saved: true, mix });
  });

  it('reports why a saved mix does not fit the session', () => {
    const stale = defaultSessionMix([{ id: 't1', kind: 'mono' }]);
    const result = loadSessionMix(SESSION, sessionFs({ [mixFilePath(SESSION)]: JSON.stringify(stale) }));
    expect(result.success).toBe(false);
    expect(!result.success && result.error).toMatch(/Track "t2" has no mixer strip/);
  });

  it('reports unreadable JSON with what to do', () => {
    const result = loadSessionMix(SESSION, sessionFs({ [mixFilePath(SESSION)]: '{nope' }));
    expect(!result.success && result.error).toMatch(/mix\.json .*could not be read.*Turn the mixer off/);
  });

  it('reports a missing session manifest', () => {
    const result = loadSessionMix(SESSION, memFs({}));
    expect(!result.success && result.error).toMatch(/session\.json/);
  });
});

describe('checkMixForSession', () => {
  it('passes a valid mix and lists every problem otherwise', () => {
    const fs = sessionFs();
    expect(checkMixForSession(SESSION, defaultSessionMix(TRACKS) as SessionMixDto, fs)).toEqual({ ok: true });
    const bad = { ...defaultSessionMix(TRACKS), tracks: [] } as SessionMixDto;
    const result = checkMixForSession(SESSION, bad, fs);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/t1.*t2/s);
  });

  it('reports a missing session manifest', () => {
    const result = checkMixForSession(SESSION, defaultSessionMix(TRACKS) as SessionMixDto, memFs({}));
    expect(!result.ok && result.error).toMatch(/session\.json/);
  });

  it('rejects a non-object without throwing', () => {
    const result = checkMixForSession(SESSION, null as unknown as SessionMixDto, sessionFs());
    expect(result.ok).toBe(false);
  });
});

describe('saveSessionMix', () => {
  it('writes mix.json atomically through a temp file', () => {
    const fs = sessionFs();
    const writes: string[] = [];
    const spyFs = { ...fs, writeFile: (p: string, d: string) => { writes.push(p); fs.writeFile(p, d); } };
    const mix = defaultSessionMix(TRACKS) as SessionMixDto;
    expect(saveSessionMix(SESSION, mix, spyFs)).toEqual({ success: true });
    expect(writes).toEqual([`${mixFilePath(SESSION)}.tmp`]);
    expect(JSON.parse(fs.files[mixFilePath(SESSION)])).toEqual(mix);
    expect(`${mixFilePath(SESSION)}.tmp` in fs.files).toBe(false);
  });

  it('refuses an invalid mix and leaves the file alone', () => {
    const fs = sessionFs({ [mixFilePath(SESSION)]: 'old' });
    const result = saveSessionMix(SESSION, { ...defaultSessionMix(TRACKS), version: 9 } as unknown as SessionMixDto, fs);
    expect(result.success).toBe(false);
    expect(fs.files[mixFilePath(SESSION)]).toBe('old');
  });

  it('null turns the mixer off by removing mix.json', () => {
    const fs = sessionFs({ [mixFilePath(SESSION)]: '{}' });
    expect(saveSessionMix(SESSION, null, fs)).toEqual({ success: true });
    expect(mixFilePath(SESSION) in fs.files).toBe(false);
    expect(saveSessionMix(SESSION, null, fs)).toEqual({ success: true }); // already off
  });

  it('reports a write failure with what to do', () => {
    const fs = { ...sessionFs(), writeFile: () => { throw new Error('EACCES'); } };
    const result = saveSessionMix(SESSION, defaultSessionMix(TRACKS) as SessionMixDto, fs);
    expect(!result.success && result.error).toMatch(/Could not save the mix.*EACCES.*write access/);
  });
});

describe('startBounce', () => {
  function bounceDeps(overrides: Partial<BounceDeps> = {}) {
    const fs = sessionFs();
    const slot = { start: vi.fn(), stop: vi.fn(async () => ({ closedCleanly: true })), isRunning: vi.fn(() => false), send: vi.fn() };
    const send = vi.fn();
    const deps: BounceDeps = {
      ...fs,
      slot,
      python: 'python3',
      script: '/s/bounce.py',
      env: {},
      buildArgs: (o) => [o.sessionDir, ...(o.mix ? ['--mix', o.mix] : [])],
      send,
      logError: vi.fn(),
      ...overrides,
    };
    return { deps, fs, slot, send };
  }

  it('saves the mix, then spawns bounce.py on it and forwards its events', () => {
    const { deps, fs, slot, send } = bounceDeps();
    const mix = defaultSessionMix(TRACKS) as SessionMixDto;
    expect(startBounce({ sessionDir: SESSION, mix }, deps)).toEqual({ success: true });
    expect(JSON.parse(fs.files[mixFilePath(SESSION)])).toEqual(mix);
    const opts = slot.start.mock.calls[0][0];
    expect(opts.args).toEqual(['/s/bounce.py', SESSION, '--mix', mixFilePath(SESSION)]);
    opts.onLine({ type: 'progress', fraction: 0.5 });
    expect(send).toHaveBeenCalledWith(BOUNCE_EVENT_CHANNEL, { type: 'progress', fraction: 0.5 });
    opts.onError(new Error('spawn ENOENT'));
    expect(send).toHaveBeenLastCalledWith(BOUNCE_EVENT_CHANNEL, { error: 'spawn ENOENT' });
  });

  it('reports a crash but not a cancel as an error', () => {
    const { deps, slot, send } = bounceDeps();
    startBounce({ sessionDir: SESSION, mix: defaultSessionMix(TRACKS) as SessionMixDto }, deps);
    const opts = slot.start.mock.calls[0][0];
    opts.onExit({ code: null, signal: 'SIGKILL', expected: true });
    expect(send).not.toHaveBeenCalled();
    opts.onExit({ code: 1, signal: null, expected: false });
    expect(send).toHaveBeenCalledWith(BOUNCE_EVENT_CHANNEL, { error: expect.stringMatching(/exited with code 1/) });
    opts.onExit({ code: null, signal: 'SIGSEGV', expected: false });
    expect(send).toHaveBeenLastCalledWith(BOUNCE_EVENT_CHANNEL, { error: expect.stringMatching(/SIGSEGV/) });
    send.mockClear();
    opts.onExit({ code: 0, signal: null, expected: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses while another bounce runs', () => {
    const { deps, slot } = bounceDeps();
    slot.isRunning.mockReturnValue(true);
    const result = startBounce({ sessionDir: SESSION, mix: defaultSessionMix(TRACKS) as SessionMixDto }, deps);
    expect(result).toEqual({ success: false, error: expect.stringMatching(/already running.*Cancel/) });
    expect(slot.start).not.toHaveBeenCalled();
  });

  it('refuses an invalid mix without spawning', () => {
    const { deps, slot } = bounceDeps();
    const result = startBounce({ sessionDir: SESSION, mix: { version: 2 } as unknown as SessionMixDto }, deps);
    expect(result.success).toBe(false);
    expect(slot.start).not.toHaveBeenCalled();
  });

  it('refuses without a session', () => {
    const { deps } = bounceDeps();
    expect(startBounce({ sessionDir: '', mix: defaultSessionMix(TRACKS) as SessionMixDto }, deps).success).toBe(false);
  });
});
