// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { measurementChannelToken } from './measurement-source';

// registerMeasurementSourceHandlers wires every channel into this map so a test
// can invoke a single handler directly without a live ipcMain (same pattern as
// live-capture.test.ts).
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { isPackaged: false },
}));
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
const isEntitledMock = vi.fn();
vi.mock('../license', () => ({ isEntitled: (...a: unknown[]) => isEntitledMock(...a) }));
// Stub the tool-resolution helpers so no bundled/dev Python path is touched.
vi.mock('./shared', () => ({
  pythonBin: () => 'python3',
  childEnv: () => ({}),
  STREAM_SCRIPT: '/fake/stream.py',
}));
// The TCC gate is owned by live-capture.ts (#460 reuses its exact export);
// mock it so this suite drives granted/blocked without an Electron sandbox.
const ensureMicrophoneAccessMock = vi.fn();
vi.mock('./live-capture', () => ({
  ensureMicrophoneAccess: (...a: unknown[]) => ensureMicrophoneAccessMock(...a),
}));
const spawnMock = vi.fn();
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  ChildProcess: class {},
}));
// Use the REAL buildStreamArgs (from the engine's built ESM dist) instead of
// hand-copying its mapping logic (see live-capture.test.ts for the same
// pattern) — only the device/windowSecs/channels/intervalSecs branches are
// exercised here since measurement-source.ts never sets
// sessionDir/armTokens/labels.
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

/** A stand-in for the spawned Python child, with a spy-able kill(). */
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
  proc.kill = vi.fn();
  return proc;
}

/** A minimal event-sender (renderer webContents) that records `send` calls. */
function fakeSender(destroyed = false) {
  return {
    isDestroyed: () => destroyed,
    sent: [] as { channel: string; payload: unknown }[],
    send(channel: string, payload: unknown) {
      this.sent.push({ channel, payload });
    },
  };
}

type Handler = (...args: unknown[]) => Promise<Record<string, unknown>>;

function startMeasurement(opts: Record<string, unknown>, sender: ReturnType<typeof fakeSender>) {
  const handler = handlers.get('start-measurement') as Handler;
  return handler({ sender }, opts);
}

function stopMeasurement() {
  const handler = handlers.get('stop-measurement') as Handler;
  return handler();
}

type MeasurementSource = typeof import('./measurement-source');
let mod: MeasurementSource;

beforeEach(async () => {
  vi.clearAllMocks();
  handlers.clear();
  vi.resetModules();
  mod = await import('./measurement-source');
  mod.registerMeasurementSourceHandlers();
  isEntitledMock.mockReturnValue(true);
  ensureMicrophoneAccessMock.mockResolvedValue('granted');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('measurementChannelToken (#1524)', () => {
  it('falls back to \'0\' when omitted', () => {
    expect(measurementChannelToken(undefined)).toBe('0');
  });

  it('stringifies a valid non-negative integer', () => {
    expect(measurementChannelToken(3)).toBe('3');
  });

  it('falls back to \'0\' for a negative number', () => {
    expect(measurementChannelToken(-1)).toBe('0');
  });

  it('falls back to \'0\' for a non-integer', () => {
    expect(measurementChannelToken(1.5)).toBe('0');
  });

  it('falls back to \'0\' for NaN', () => {
    expect(measurementChannelToken(NaN)).toBe('0');
  });
});

describe('start-measurement handler', () => {
  it('blocks when not entitled, without spawning', async () => {
    isEntitledMock.mockReturnValue(false);
    const sender = fakeSender();

    const result = await startMeasurement({ device: '2', windowSecs: 5 }, sender);

    expect(result).toEqual({ success: false, error: mod.LIVE_MONITORING_NOT_ENTITLED_ERROR });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(isEntitledMock).toHaveBeenCalledWith('live-monitoring');
  });

  it.each(['denied', 'restricted', 'not-determined', 'unknown'])(
    'blocks with a surfaced state and actionable error when mic access is "%s", never spawning or substituting a source',
    async (access) => {
      ensureMicrophoneAccessMock.mockResolvedValue(access);
      const sender = fakeSender();

      const result = await startMeasurement({ device: '2', windowSecs: 5 }, sender);

      expect(result).toEqual({
        success: false,
        micAccess: access,
        error:
          'Microphone access is not granted. Enable it in System Settings ▸ Privacy & Security ▸ Microphone, then try again.',
      });
      expect(spawnMock).not.toHaveBeenCalled();
      expect(ensureMicrophoneAccessMock).toHaveBeenCalledWith(true);
    },
  );

  it('spawns stream.py with buildMeasurementArgs on the happy path', async () => {
    spawnMock.mockReturnValueOnce(fakeProc());
    const sender = fakeSender();

    const result = await startMeasurement({ device: '2', windowSecs: 5, intervalSecs: 0.5 }, sender);

    expect(result).toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledWith(
      'python3',
      ['/fake/stream.py', '2', '5', '0', '--interval', '0.5'],
      expect.anything(),
    );
  });

  it('spawns with the requested channel token in place of 0 (#1524)', async () => {
    spawnMock.mockReturnValueOnce(fakeProc());
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5, channel: 3 }, sender);

    expect(spawnMock).toHaveBeenCalledWith(
      'python3',
      ['/fake/stream.py', '2', '5', '3'],
      expect.anything(),
    );
  });

  it('spawns with channel token 0 when channel is omitted (regression guard, #1524)', async () => {
    spawnMock.mockReturnValueOnce(fakeProc());
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);

    expect(spawnMock).toHaveBeenCalledWith(
      'python3',
      ['/fake/stream.py', '2', '5', '0'],
      expect.anything(),
    );
  });

  it('seeds the measurement stream with the Input level trim', async () => {
    spawnMock.mockReturnValueOnce(fakeProc());
    mod.measurementTrim.set(6);
    await startMeasurement({ device: '2', windowSecs: 5 }, fakeSender());
    const argv = spawnMock.mock.calls[0][1] as string[];
    expect(argv.slice(-2)).toEqual(['--trim-db', '6']);
  });

  it('never passes --session-dir (monitor mode only)', async () => {
    spawnMock.mockReturnValueOnce(fakeProc());
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5, mode: 'record', recordDir: '/tmp' }, sender);

    const argv = spawnMock.mock.calls[0][1] as string[];
    expect(argv).not.toContain('--session-dir');
  });

  it('forwards parsed stdout lines as measurement-event', async () => {
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    proc.stdout.emit('data', Buffer.from(JSON.stringify({ window: 1, rms: -12 }) + '\n'));
    proc.stdout.emit('data', Buffer.from('garbage\n'));

    expect(sender.sent).toEqual([{ channel: 'measurement-event', payload: { window: 1, rms: -12 } }]);
  });

  it('forwards a child spawn error as a measurement-event error', async () => {
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    proc.emit('error', new Error('boom'));

    expect(sender.sent).toContainEqual({ channel: 'measurement-event', payload: { error: 'boom' } });
  });

  it('emits measurementEnded on an unexpected close (mid-session disconnect)', async () => {
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    proc.emit('close', 1);

    expect(sender.sent).toContainEqual({
      channel: 'measurement-event',
      payload: { measurementEnded: true, code: 1 },
    });
  });

  it('does NOT emit measurementEnded after an explicit stop', async () => {
    const proc = fakeProc();
    proc.kill = vi.fn(() => proc.emit('close', 0));
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    await stopMeasurement();

    expect(sender.sent).not.toContainEqual(
      expect.objectContaining({ channel: 'measurement-event', payload: expect.objectContaining({ measurementEnded: true }) }),
    );
  });

  it('logs non-empty stderr and ignores whitespace-only stderr', async () => {
    const { logWarn } = await import('../logger');
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    proc.stderr.emit('data', Buffer.from('numpy warning\n'));
    proc.stderr.emit('data', Buffer.from('   \n'));

    expect(logWarn).toHaveBeenCalledWith('start-measurement stderr: numpy warning');
    expect(vi.mocked(logWarn).mock.calls.filter((c) => String(c[0]).includes('stderr'))).toHaveLength(1);
  });

  it('never sends to a destroyed renderer (stdout tick, error, and close all guarded)', async () => {
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender(true);

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    proc.stdout.emit('data', Buffer.from(JSON.stringify({ window: 1 }) + '\n'));
    proc.emit('error', new Error('boom'));
    proc.emit('close', 1);

    expect(sender.sent).toEqual([]);
  });

  it('kills a prior process before starting a new one', async () => {
    const firstProc = fakeProc();
    const secondProc = fakeProc();
    spawnMock.mockReturnValueOnce(firstProc).mockReturnValueOnce(secondProc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    await startMeasurement({ device: '3', windowSecs: 5 }, sender);

    expect(firstProc.kill).toHaveBeenCalled();
  });
});

describe('onMeasurementLine', () => {
  const LINE = { type: 'meter', ts: 1, channels: [] };
  const emit = (proc: ReturnType<typeof fakeProc>) => proc.stdout.emit('data', Buffer.from(JSON.stringify(LINE) + '\n'));

  async function startWithProc(sender: ReturnType<typeof fakeSender>) {
    const proc = fakeProc();
    spawnMock.mockReturnValueOnce(proc);
    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    return proc;
  }

  it('gives main each line and leaves the renderer event unchanged, until unsubscribed', async () => {
    const listener = vi.fn();
    const unsubscribe = mod.onMeasurementLine(listener);
    const sender = fakeSender();
    const proc = await startWithProc(sender);

    emit(proc);
    unsubscribe();
    emit(proc);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(LINE);
    expect(sender.sent).toEqual(Array(2).fill({ channel: 'measurement-event', payload: LINE }));
  });

  it('still reaches main when the renderer is gone', async () => {
    const listener = vi.fn();
    mod.onMeasurementLine(listener);

    emit(await startWithProc(fakeSender(true)));

    expect(listener).toHaveBeenCalledWith(LINE);
  });

  it('logs a throwing listener and still serves the renderer and the other listeners', async () => {
    const { logWarn } = await import('../logger');
    const other = vi.fn();
    mod.onMeasurementLine(() => {
      throw new Error('listener broke');
    });
    mod.onMeasurementLine(other);
    const sender = fakeSender();

    emit(await startWithProc(sender));

    expect(sender.sent).toHaveLength(1);
    expect(other).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('listener broke'));
  });
});

describe('stop-measurement handler', () => {
  it('resolves success:true when nothing is running', async () => {
    const result = await stopMeasurement();
    expect(result).toEqual({ success: true });
  });

  it('SIGTERMs a running process and resolves success:true', async () => {
    const proc = fakeProc();
    proc.kill = vi.fn(() => proc.emit('close', 0));
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    const result = await stopMeasurement();

    expect(result).toEqual({ success: true });
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith();
  });

  it('does not SIGKILL when the child already exited before the grace timer fires', async () => {
    vi.useFakeTimers();
    const proc = fakeProc();
    proc.kill = vi.fn(() => proc.emit('close', 0)); // SIGTERM exits cleanly at once
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    const result = await stopMeasurement();
    // The grace timer still fires later, but the child is already gone — no SIGKILL.
    await vi.advanceTimersByTimeAsync(2000);

    expect(result).toEqual({ success: true });
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('force-kills an unresponsive child after the grace window', async () => {
    vi.useFakeTimers();
    const proc = fakeProc();
    proc.kill = vi.fn();
    spawnMock.mockReturnValueOnce(proc);
    const sender = fakeSender();

    await startMeasurement({ device: '2', windowSecs: 5 }, sender);
    const stopPromise = stopMeasurement();
    await vi.advanceTimersByTimeAsync(2000);
    const result = await stopPromise;

    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(result).toEqual({ success: true });
  });
});
