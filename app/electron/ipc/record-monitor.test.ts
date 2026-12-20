// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../feature-flags';

// Monitoring is behind the SOUND_BUDDY_FEATURES `record` flag; the suites below
// register the handlers with it on.
const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { isPackaged: false },
}));
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
const isEntitledMock = vi.fn();
vi.mock('../license', () => ({ isEntitled: (...a: unknown[]) => isEntitledMock(...a) }));
vi.mock('./shared', () => ({
  pythonBin: () => 'python3',
  childEnv: () => ({}),
  STREAM_SCRIPT: '/fake/stream.py',
  PLAYBACK_SCRIPT: '/fake/playback.py',
}));
const ensureMicrophoneAccessMock = vi.fn();
vi.mock('./live-capture', () => ({
  ensureMicrophoneAccess: (...a: unknown[]) => ensureMicrophoneAccessMock(...a),
  buildSessionDir: vi.fn(),
}));
const spawnMock = vi.fn();
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  ChildProcess: class {},
}));
vi.mock('./engine-loader', async () => {
  const { buildStreamArgs } = await vi.importActual<typeof import('@sound-buddy/audio-engine/dist/stream/index.js')>(
    '@sound-buddy/audio-engine/dist/stream/index.js',
  );
  const { readNdjsonLines } = await vi.importActual<typeof import('@sound-buddy/audio-engine/dist/ndjson.js')>(
    '@sound-buddy/audio-engine/dist/ndjson.js',
  );
  return {
    loadEngineParsers: () => ({ buildStreamArgs }),
    loadEngineUtils: () => ({ readNdjsonLines }),
  };
});

function fakeProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdin = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn> };
  stdin.write = vi.fn();
  proc.stdin = stdin;
  proc.kill = vi.fn(() => {
    queueMicrotask(() => proc.emit('close', 0, null));
    return true;
  });
  return proc;
}

type Handler = (...args: unknown[]) => Promise<Record<string, unknown>>;

const INPUTS = [
  { device: '7', channels: '2', label: 'Kick' },
  { device: '7', channels: '4-5', label: 'Keys' },
  { device: '9', channels: '0', label: 'Pastor' },
];

const sender = { send: vi.fn(), isDestroyed: () => false };

function startMonitor(opts: Record<string, unknown> = { inputs: INPUTS, hear: false, windowSecs: 5, intervalSecs: 0.1 }, s = sender) {
  return (handlers.get('start-record-monitor') as Handler)({ sender: s }, opts);
}

function stopMonitor() {
  return (handlers.get('stop-record-monitor') as Handler)();
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let mod: typeof import('./record-monitor');

beforeEach(async () => {
  vi.clearAllMocks();
  handlers.clear();
  vi.resetModules();
  mod = await import('./record-monitor');
  mod.registerRecordMonitorHandlers(() => RECORD_ON);
  isEntitledMock.mockReturnValue(true);
  ensureMicrophoneAccessMock.mockResolvedValue('granted');
  spawnMock.mockImplementation(() => fakeProc());
});

describe('levelsFromMeter (#1844)', () => {
  const group = { device: '7', inputs: [INPUTS[0], INPUTS[1]] };

  it('maps each meter channel onto the armed input at the same position', () => {
    expect(mod.levelsFromMeter(group, {
      type: 'meter',
      channels: [{ rms: -20, peak: -6, clipping: false }, { rms: -30, peak: -1, clipping: true }],
    })).toEqual([
      { device: '7', channels: '2', rms: -20, peak: -6, clipping: false },
      { device: '7', channels: '4-5', rms: -30, peak: -1, clipping: true },
    ]);
  });

  it('ignores lines that are not meter ticks', () => {
    expect(mod.levelsFromMeter(group, { type: 'window', channels: [] })).toBeNull();
    expect(mod.levelsFromMeter(group, { type: 'meter' })).toBeNull();
  });

  it('skips malformed channel entries and extra channels', () => {
    expect(mod.levelsFromMeter(group, {
      type: 'meter',
      channels: [{ rms: 'x' }, { rms: -30, peak: -1 }, { rms: -1, peak: -1, clipping: false }],
    })).toEqual([{ device: '7', channels: '4-5', rms: -30, peak: -1, clipping: false }]);
  });
});

describe('record monitor behind the record flag', () => {
  it('refuses start-record-monitor with the record flag off, before the license or mic, without spawning', async () => {
    handlers.clear();
    mod.registerRecordMonitorHandlers(() => ALL_FEATURE_FLAGS_OFF);
    const { RECORD_FLAG_OFF_ERROR } = await import('./record-take');

    expect(await startMonitor()).toEqual({ success: false, error: RECORD_FLAG_OFF_ERROR });
    expect(isEntitledMock).not.toHaveBeenCalled();
    expect(ensureMicrophoneAccessMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('keeps stop-record-monitor a harmless no-op with the flag off', async () => {
    handlers.clear();
    mod.registerRecordMonitorHandlers(() => ALL_FEATURE_FLAGS_OFF);
    expect(await handlers.get('stop-record-monitor')!()).toEqual({ success: true });
  });

  it('defaults to SOUND_BUDDY_FEATURES from the environment', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '');
    try {
      handlers.clear();
      mod.registerRecordMonitorHandlers();
      expect((await startMonitor()).success).toBe(false);
      vi.stubEnv('SOUND_BUDDY_FEATURES', 'record');
      expect(await startMonitor()).toEqual({ success: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('start-record-monitor (#1844)', () => {
  it('opens one metering process per armed device, without a speaker output when not hearing', async () => {
    expect(await startMonitor()).toEqual({ success: true });

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0][1]).toEqual(['/fake/stream.py', '7', '5', '2,4-5', '--interval', '0.1']);
    expect(spawnMock.mock.calls[1][1]).toEqual(['/fake/stream.py', '9', '5', '0', '--interval', '0.1']);
  });

  it('never records: no --session-dir or --record on a monitor process', async () => {
    await startMonitor();
    for (const call of spawnMock.mock.calls) {
      expect(call[1]).not.toContain('--session-dir');
      expect(call[1]).not.toContain('--record');
    }
  });

  it('adds --monitor-out when hearing', async () => {
    await startMonitor({ inputs: INPUTS, hear: true, windowSecs: 5 });
    for (const call of spawnMock.mock.calls) expect(call[1]).toContain('--monitor-out');
  });

  it('forwards levels, hear status and errors on record-monitor-event', async () => {
    await startMonitor();
    const proc = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    proc.stdout.emit('data', Buffer.from([
      '{"type":"meter","channels":[{"rms":-20,"peak":-6,"clipping":false}]}',
      '{"type":"monitor","active":false,"error":"no output"}',
      '{"type":"monitor","active":true}',
      '{"error":"device not found: 7"}',
      '{"type":"window","channels":[]}',
    ].join('\n') + '\n'));
    await tick();

    expect(sender.send.mock.calls).toEqual([
      ['record-monitor-event', { type: 'levels', levels: [{ device: '7', channels: '2', rms: -20, peak: -6, clipping: false }] }],
      ['record-monitor-event', { type: 'hear', device: '7', active: false, error: 'no output' }],
      ['record-monitor-event', { type: 'hear', device: '7', active: true }],
      ['record-monitor-event', { type: 'error', device: '7', error: 'device not found: 7' }],
    ]);
  });

  it('reports a monitor process that dies on its own', async () => {
    await startMonitor();
    const proc = spawnMock.mock.results[1].value as ReturnType<typeof fakeProc>;

    proc.emit('close', 1, null);

    expect(sender.send).toHaveBeenCalledWith('record-monitor-event', {
      type: 'error',
      device: '9',
      error: mod.DIED_ERROR,
    });
  });

  it('a new start replaces the running monitor (old processes stop, quietly)', async () => {
    await startMonitor();
    await startMonitor({ inputs: [INPUTS[2]], hear: true, windowSecs: 5 });

    expect((spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>).kill).toHaveBeenCalled();
    expect((spawnMock.mock.results[1].value as ReturnType<typeof fakeProc>).kill).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('an empty input list just stops monitoring', async () => {
    await startMonitor();
    expect(await startMonitor({ inputs: [], hear: false, windowSecs: 5 })).toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(ensureMicrophoneAccessMock).toHaveBeenCalledTimes(1);
  });

  it('requires Pro, without spawning', async () => {
    isEntitledMock.mockReturnValue(false);
    expect(await startMonitor()).toEqual({ success: false, error: mod.NOT_ENTITLED_ERROR });
    expect(isEntitledMock).toHaveBeenCalledWith('live-monitoring');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('blocks with an actionable error when mic access is not granted', async () => {
    ensureMicrophoneAccessMock.mockResolvedValue('denied');
    const result = await startMonitor();
    expect(result).toMatchObject({ success: false, micAccess: 'denied' });
    expect(result.error).toMatch(/System Settings ▸ Privacy & Security ▸ Microphone/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('a start overtaken by a newer one spawns nothing', async () => {
    let release: (v: string) => void = () => {};
    ensureMicrophoneAccessMock.mockReturnValueOnce(new Promise((r) => { release = r; }));
    const first = startMonitor();
    const second = startMonitor({ inputs: [INPUTS[2]], hear: false, windowSecs: 5 });
    await second;
    release('granted');

    expect(await first).toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][1][1]).toBe('9');
  });

  it('a start overtaken while the old monitor stops spawns nothing', async () => {
    // The running monitor takes a macrotask to exit, so the first restart is
    // still waiting on it when the second restart arrives.
    spawnMock.mockImplementationOnce(() => {
      const proc = fakeProc();
      proc.kill = vi.fn(() => {
        setTimeout(() => proc.emit('close', 0, null), 0);
        return true;
      });
      return proc;
    });
    await startMonitor({ inputs: [INPUTS[2]], hear: false, windowSecs: 5 });
    const first = startMonitor({ inputs: [INPUTS[0]], hear: false, windowSecs: 5 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const second = startMonitor({ inputs: [INPUTS[1]], hear: true, windowSecs: 5 });
    await Promise.all([first, second]);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[1][1]).toContain('--monitor-out');
  });

  it('does not send to a destroyed window', async () => {
    const gone = { send: vi.fn(), isDestroyed: () => true };
    await startMonitor(undefined, gone);
    const proc = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;
    proc.stdout.emit('data', Buffer.from('{"type":"meter","channels":[{"rms":-20,"peak":-6,"clipping":false}]}\n'));
    await tick();
    proc.emit('close', 1, null);

    expect(gone.send).not.toHaveBeenCalled();
  });
});

describe('stop-record-monitor (#1844)', () => {
  it('stops every monitor process', async () => {
    await startMonitor();
    expect(await stopMonitor()).toEqual({ success: true });
    for (const r of spawnMock.mock.results) expect(r.value.kill).toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('is a no-op success when nothing is monitoring', async () => {
    expect(await stopMonitor()).toEqual({ success: true });
  });
});

describe('user facing errors', () => {
  it('every exported error constant is dash free (copy rule)', () => {
    const errors = Object.entries(mod).filter(([k, v]) => k.endsWith('_ERROR') && typeof v === 'string');
    expect(errors.length).toBeGreaterThan(0);
    for (const [, text] of errors) expect(text).not.toMatch(/[-–—]/);
  });
});
