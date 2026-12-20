// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  LIVE_PRINT_START_TIMEOUT_MS,
  LIVE_PRINT_STOP_GRACE_MS,
  LIVE_PRINT_STOP_SIGNAL,
  buildLiveArgs,
  checkPrintMix,
  createLivePrintRunner,
  parseLivePrintLine,
  type LivePrintChild,
  type LivePrintSpawnOpts,
} from './live-print';
import type { LivePrintEvent } from './ipc/api';

const OPTS: LivePrintSpawnOpts = {
  sessionDir: '/take/inputs-1',
  printDir: '/take/print',
  mixPath: '/take/print/mix.json',
  tokens: ['0', '2-3'],
  labels: ['Kick', 'Keys'],
  deviceName: 'M32 Card',
  playOut: false,
};

const STARTED = {
  type: 'started', device: 'M32 Card', sampleRate: 48000, bufferFrames: 256, inputChannels: 32, outputChannels: 0,
  playOut: false, stems: [{ id: 't1', path: '/take/inputs-1/01-kick.wav' }], prints: [{ id: 'main', path: '/take/print/main.wav' }],
  latency: { inputMs: 6.5, pluginMs: 0 },
};
const STOPPED = {
  type: 'stopped', stems: [{ id: 't1', path: '/take/inputs-1/01-kick.wav' }], prints: [{ id: 'main', path: '/take/print/main.wav' }],
  sessionJson: '/take/inputs-1/session.json', frames: 48000, seconds: 1,
  xruns: { overloads: 0, renderErrors: 0, droppedFrames: 0 }, load: { average: 0.1, peak: 0.2 }, cpuPercent: 3,
};

describe('buildLiveArgs', () => {
  it('passes the take layout, tracks, labels, mix and device', () => {
    expect(buildLiveArgs(OPTS)).toEqual([
      'live', '--session', '/take/inputs-1', '--print-dir', '/take/print', '--channels', '0,2-3',
      '--labels', '["Kick","Keys"]', '--mix', '/take/print/mix.json', '--device', 'M32 Card',
    ]);
  });

  it('adds --play-out and a meter interval when asked', () => {
    const args = buildLiveArgs({ ...OPTS, playOut: true, meterIntervalSecs: 0.2 });
    expect(args.slice(-3)).toEqual(['--play-out', '--meter-interval', '0.2']);
  });
});

describe('parseLivePrintLine', () => {
  it('parses every live event', () => {
    expect(parseLivePrintLine(JSON.stringify(STARTED))).toEqual({
      type: 'started', device: 'M32 Card', sampleRate: 48000, bufferFrames: 256, playOut: false,
      stems: STARTED.stems, prints: STARTED.prints, latency: { inputMs: 6.5, pluginMs: 0 },
    });
    expect(parseLivePrintLine('{"type":"meters","tracks":[{"id":"t1","peakDb":-6,"rmsDb":-9}],"buses":[{"id":"main","peakDb":-120,"rmsDb":-120},{"id":1}],"load":{"average":0.1,"peak":0.3}}'))
      .toEqual({ type: 'meters', tracks: [{ id: 't1', peakDb: -6, rmsDb: -9 }], buses: [{ id: 'main', peakDb: -120, rmsDb: -120 }], load: { average: 0.1, peak: 0.3 } });
    expect(parseLivePrintLine('{"type":"xrun","overloads":1,"renderErrors":0,"droppedFrames":512}'))
      .toEqual({ type: 'xrun', overloads: 1, renderErrors: 0, droppedFrames: 512 });
    expect(parseLivePrintLine('{"type":"mix-applied","rebuilt":true}')).toEqual({ type: 'mix-applied', rebuilt: true });
    expect(parseLivePrintLine('{"type":"warning","message":"w"}')).toEqual({ type: 'warning', message: 'w' });
    expect(parseLivePrintLine('{"type":"error","code":"device-missing","message":"Connect it."}'))
      .toEqual({ type: 'error', code: 'device-missing', message: 'Connect it.' });
    expect(parseLivePrintLine(JSON.stringify(STOPPED))).toEqual(STOPPED);
    expect(parseLivePrintLine('{"type":"started","device":"d","sampleRate":48000,"bufferFrames":256,"playOut":true,"stems":[],"prints":[],"latency":{"inputMs":1,"outputMs":2,"pluginMs":0,"roundTripMs":3}}'))
      .toMatchObject({ latency: { inputMs: 1, outputMs: 2, pluginMs: 0, roundTripMs: 3 } });
  });

  it('drops lines it cannot trust', () => {
    for (const bad of ['', 'nope', '[]', 'null', '{"type":"mystery"}', '{"type":"warning"}', '{"type":"error","code":"x"}',
      '{"type":"mix-applied"}', '{"type":"xrun","overloads":"1"}', '{"type":"meters","tracks":[],"buses":[]}',
      '{"type":"started","device":"d"}', '{"type":"stopped","stems":[]}',
      '{"type":"started","device":"d","sampleRate":48000,"bufferFrames":256,"playOut":true,"stems":[],"prints":[],"latency":{}}']) {
      expect(parseLivePrintLine(bad)).toBeNull();
    }
  });
});

describe('checkPrintMix', () => {
  const mix = (tracks: string[]) => ({
    version: 1, tracks: tracks.map((trackId) => ({ trackId })), buses: [], main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  });

  it('accepts a mix with one strip per armed track, in stream.py ids', () => {
    expect(checkPrintMix(mix(['t1', 't2']), 2)).toBeNull();
  });

  it('refuses a mix that is not an object, the wrong version, or other tracks', () => {
    expect(checkPrintMix(null, 1)).toMatch(/mix/);
    expect(checkPrintMix({ ...mix(['t1']), version: 2 }, 1)).toMatch(/version/);
    expect(checkPrintMix(mix(['t1']), 2)).toBe('The mix has 1 track strip but 2 tracks are armed — pick a mix saved for these tracks, or use the default mix.');
    expect(checkPrintMix(mix(['t1', 'x']), 2)).toMatch(/t1, t2/);
    expect(checkPrintMix({ version: 1, tracks: [], buses: 'x', main: {} }, 0)).toMatch(/mix/);
  });
});

class FakeChild extends EventEmitter implements LivePrintChild {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  written: string[] = [];
  stdin = { write: (s: string) => { this.written.push(s); return true; }, end: vi.fn() };
  killed: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals) {
    this.killed.push(signal);
    return true;
  }
  out(...events: object[]) {
    this.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit('close', code, signal);
  }
}

function harness(bin: string | null = '/bin/sb-mix-engine') {
  const children: FakeChild[] = [];
  const spawn = vi.fn((_cmd: string, _args: string[]) => {
    const c = new FakeChild();
    children.push(c);
    return c;
  });
  const log = vi.fn();
  const r = createLivePrintRunner({ spawn, resolveBin: () => bin, log });
  return { r, spawn, children, log };
}

describe('createLivePrintRunner', () => {
  it('resolves start on "started", forwards events, and stops with SIGTERM', async () => {
    const { r, spawn, children } = harness();
    const events: LivePrintEvent[] = [];
    const started = r.start(OPTS, (e) => events.push(e));
    expect(spawn).toHaveBeenCalledWith('/bin/sb-mix-engine', buildLiveArgs(OPTS));
    expect(r.isRunning()).toBe(true);
    children[0].out(STARTED, { type: 'meters', tracks: [], buses: [], load: { average: 0, peak: 0 } });
    await expect(started).resolves.toEqual({ success: true });
    expect(events.map((e) => e.type)).toEqual(['started', 'meters']);

    const stopping = r.stop();
    expect(children[0].killed).toEqual([LIVE_PRINT_STOP_SIGNAL]);
    children[0].out(STOPPED);
    children[0].exit(0);
    await expect(stopping).resolves.toEqual({ stopped: STOPPED });
    expect(r.isRunning()).toBe(false);
  });

  it('sends set-mix as one stdin line while running, and refuses it otherwise', async () => {
    const { r, children } = harness();
    expect(r.setMix({ version: 1 } as never)).toEqual({ success: false, error: 'No processed print is recording.' });
    const started = r.start(OPTS, () => {});
    children[0].out(STARTED);
    await started;
    expect(r.setMix({ version: 1, tracks: [], buses: [], main: { gainDb: 0, mute: false, output: [2, 3], inserts: [] } })).toEqual({ success: true });
    expect(children[0].written).toEqual(['{"cmd":"set-mix","mix":{"version":1,"tracks":[],"buses":[],"main":{"gainDb":0,"mute":false,"output":[2,3],"inserts":[]}}}\n']);
  });

  it('reports the engine error when it fails before starting', async () => {
    const { r, children } = harness();
    const started = r.start(OPTS, () => {});
    children[0].out({ type: 'error', code: 'device-missing', message: 'The input "M32 Card" is not connected — connect it.' });
    children[0].exit(1);
    await expect(started).resolves.toEqual({ success: false, code: 'device-missing', error: 'The input "M32 Card" is not connected — connect it.' });
    expect(r.isRunning()).toBe(false);
  });

  it('reports an exit with no event, a spawn failure, a missing helper, and a second start', async () => {
    const a = harness();
    const s1 = a.r.start(OPTS, () => {});
    a.children[0].stderr.emit('data', Buffer.from('dyld: missing'));
    a.children[0].exit(null, 'SIGSEGV');
    await expect(s1).resolves.toMatchObject({ success: false, error: expect.stringMatching(/signal SIGSEGV/) });
    expect(a.log).toHaveBeenCalledWith(expect.stringContaining('dyld: missing'));

    const b = harness();
    const s2 = b.r.start(OPTS, () => {});
    b.children[0].emit('error', new Error('EACCES'));
    await expect(s2).resolves.toMatchObject({ success: false, error: expect.stringMatching(/EACCES/) });

    const c = harness(null);
    await expect(c.r.start(OPTS, () => {})).resolves.toMatchObject({ success: false, error: expect.stringMatching(/missing/) });

    const d = harness();
    void d.r.start(OPTS, () => {});
    await expect(d.r.start(OPTS, () => {})).resolves.toEqual({ success: false, error: 'A processed print is already recording.' });
  });

  it('gives up on a helper that never starts and kills it', async () => {
    vi.useFakeTimers();
    try {
      const { r, children } = harness();
      const started = r.start(OPTS, () => {});
      vi.advanceTimersByTime(LIVE_PRINT_START_TIMEOUT_MS);
      expect(children[0].killed).toEqual(['SIGKILL']);
      children[0].exit(null, 'SIGKILL');
      await expect(started).resolves.toMatchObject({ success: false, error: expect.stringMatching(/did not start/) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('force-kills a helper that does not exit after SIGTERM', async () => {
    const { r, children } = harness();
    const started = r.start(OPTS, () => {});
    children[0].out(STARTED);
    await started;
    vi.useFakeTimers();
    try {
      const stopping = r.stop();
      vi.advanceTimersByTime(LIVE_PRINT_STOP_GRACE_MS);
      expect(children[0].killed).toEqual(['SIGTERM', 'SIGKILL']);
      children[0].exit(null, 'SIGKILL');
      await expect(stopping).resolves.toEqual({ stopped: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop with nothing running is a no-op, and a stop with no stopped event returns null', async () => {
    const { r, children, log } = harness();
    await expect(r.stop()).resolves.toEqual({ stopped: null });
    const started = r.start(OPTS, () => {});
    children[0].out(STARTED);
    children[0].stdout.emit('data', Buffer.from('garbage\n'));
    await started;
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ignored output line'));
    const stopping = r.stop();
    children[0].exit(null, 'SIGTERM');
    await expect(stopping).resolves.toEqual({ stopped: null });
  });

  it('forwards events after the take stops on its own (the device went away)', async () => {
    const { r, children } = harness();
    const events: LivePrintEvent[] = [];
    const started = r.start(OPTS, (e) => events.push(e));
    children[0].out(STARTED);
    await started;
    children[0].out({ type: 'warning', message: 'M32 Card stopped delivering audio' }, STOPPED);
    children[0].exit(0);
    await Promise.resolve();
    expect(events.map((e) => e.type)).toEqual(['started', 'warning', 'stopped']);
    expect(r.isRunning()).toBe(false);
    // Stop still hands back what the take wrote, once.
    await expect(r.stop()).resolves.toEqual({ stopped: STOPPED });
    await expect(r.stop()).resolves.toEqual({ stopped: null });
  });
});
