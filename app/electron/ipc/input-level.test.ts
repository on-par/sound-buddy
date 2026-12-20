// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
}));
const logWarn = vi.fn();
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: (...a: unknown[]) => logWarn(...a), logError: vi.fn() }));
const isEntitledMock = vi.fn();
vi.mock('../license', () => ({ isEntitled: (...a: unknown[]) => isEntitledMock(...a) }));
vi.mock('./shared', () => ({
  pythonBin: () => 'python3',
  childEnv: () => ({ PATH: '/bin' }),
  INPUT_VOLUME_SCRIPT: '/fake/input_volume.py',
}));
const execFileMock = vi.fn();
vi.mock('child_process', () => ({ execFile: (...a: unknown[]) => execFileMock(...a) }));
const measurementTrimSet = vi.fn((db: number) => db);
vi.mock('./measurement-source', () => ({ measurementTrim: { set: (db: number) => measurementTrimSet(db) } }));

import {
  parseInputVolumeOutput,
  createInputLevelService,
  runInputVolumeScript,
  registerInputLevelHandlers,
  INPUT_LEVEL_CHANGE_FAILED,
  INPUT_LEVEL_READ_FAILED,
  type InputVolumeRun,
} from './input-level';

const USB = { name: 'USB Audio Device', id: 94, settable: true, volume: 0.8 };

function runner(stdout: string, code: number | string | null = 0) {
  return vi.fn<InputVolumeRun>(async () => ({ stdout, code }));
}

beforeEach(() => {
  handlers.clear();
  logWarn.mockReset();
  isEntitledMock.mockReset();
  isEntitledMock.mockReturnValue(true);
  execFileMock.mockReset();
  measurementTrimSet.mockClear();
});

describe('parseInputVolumeOutput', () => {
  it('reads a device state line', () => {
    expect(parseInputVolumeOutput(`${JSON.stringify(USB)}\n`)).toEqual({ success: true, state: USB });
  });

  it('keeps a device with no hardware volume as not settable', () => {
    const out = parseInputVolumeOutput(JSON.stringify({ name: 'Mic', id: 3, settable: false, volume: null }));
    expect(out).toEqual({ success: true, state: { name: 'Mic', id: 3, settable: false, volume: null } });
  });

  it('carries the script error with its device id and OSStatus', () => {
    const out = parseInputVolumeOutput(JSON.stringify({ error: 'CoreAudio could not set', id: 94, status: -50 }));
    expect(out).toEqual({ success: false, error: 'CoreAudio could not set', id: 94, status: -50 });
  });

  it('rejects output that is not a device state', () => {
    for (const bad of ['', 'garbage', '[]', JSON.stringify({ name: 'x' })]) {
      expect(parseInputVolumeOutput(bad).success).toBe(false);
    }
  });
});

describe('input level failure messages', () => {
  it('input_volume.py shows the same read and change lines for a CoreAudio failure', () => {
    const py = readFileSync(path.join(__dirname, '../../../packages/audio-engine/scripts/input_volume.py'), 'utf8');
    expect(py).toContain(`READ_FAILED = "${INPUT_LEVEL_READ_FAILED}"`);
    expect(py).toContain(`CHANGE_FAILED = "${INPUT_LEVEL_CHANGE_FAILED}"`);
  });
});

describe('createInputLevelService', () => {
  it('reads the volume for a named device through the script', async () => {
    const run = runner(JSON.stringify(USB));
    const svc = createInputLevelService({ run, logWarn });
    expect(await svc.get('USB Audio Device')).toEqual({ success: true, state: USB });
    expect(run).toHaveBeenCalledWith(['get', 'USB Audio Device']);
  });

  it('sets the volume, clamped to 0..1, and returns the read-back state', async () => {
    const run = runner(JSON.stringify({ ...USB, volume: 1 }));
    const svc = createInputLevelService({ run, logWarn });
    const out = await svc.set('', 3);
    expect(out).toEqual({ success: true, state: { ...USB, volume: 1 } });
    expect(run).toHaveBeenCalledWith(['set', '1', '']);
  });

  it('refuses a non-numeric volume without running the script', async () => {
    const run = runner('');
    const svc = createInputLevelService({ run, logWarn });
    expect((await svc.set('USB Audio Device', Number.NaN)).success).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith('input-level: set refused device="USB Audio Device" id=unknown type=number');
  });

  it('never shows the range refusal: the UI gets the change failed message', async () => {
    const svc = createInputLevelService({ run: runner(''), logWarn });
    const out = await svc.set('USB Audio Device', 'loud' as unknown as number);
    expect(out).toEqual({ success: false, error: INPUT_LEVEL_CHANGE_FAILED });
    // The type, never the value.
    expect(logWarn.mock.calls[0][0]).toContain('type=string');
    expect(logWarn.mock.calls[0][0]).not.toContain('loud');
  });

  it('logs one warn line with the device id and OSStatus when a set fails', async () => {
    const run = runner(JSON.stringify({ error: INPUT_LEVEL_CHANGE_FAILED, id: 94, status: -50 }));
    const svc = createInputLevelService({ run, logWarn });
    const out = await svc.set('USB Audio Device', 0.5);
    // The OSStatus reaches the status field and the log, never the message.
    expect(out).toEqual({ success: false, error: INPUT_LEVEL_CHANGE_FAILED, id: 94, status: -50 });
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn.mock.calls[0][0]).toContain('id=94');
    expect(logWarn.mock.calls[0][0]).toContain('status=-50');
  });

  it('logs the exit code when the script dies without output', async () => {
    const run = runner('', 1);
    const svc = createInputLevelService({ run, logWarn });
    const out = await svc.get('USB Audio Device');
    expect(out).toEqual({ success: false, error: INPUT_LEVEL_READ_FAILED });
    expect(logWarn.mock.calls[0][0]).toContain('code=1');
  });

  it('logs the spawn error code when the helper cannot start', async () => {
    const run = runner('', 'ENOENT');
    const svc = createInputLevelService({ run, logWarn });
    await svc.set('USB Audio Device', 0.5);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn.mock.calls[0][0]).toContain('code=ENOENT');
  });
});

describe('runInputVolumeScript', () => {
  it('runs the bundled script with the app python and a timeout', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(null, '{"ok":1}', ''));
    const out = await runInputVolumeScript(['get', 'Mic']);
    expect(out).toEqual({ stdout: '{"ok":1}', code: 0 });
    const [cmd, args, opts] = execFileMock.mock.calls[0];
    expect(cmd).toBe('python3');
    expect(args).toEqual(['/fake/input_volume.py', 'get', 'Mic']);
    expect(opts.timeout).toBeGreaterThan(0);
  });

  it('reports a failed run with its exit code instead of throwing', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(Object.assign(new Error('boom'), { code: 2 }), '', 'bad'));
    expect(await runInputVolumeScript(['get'])).toEqual({ stdout: '', code: 2 });
  });

  it('keeps a spawn failure error code so the warn line names it', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(Object.assign(new Error('nope'), { code: 'ENOENT' }), '', ''));
    expect((await runInputVolumeScript(['get'])).code).toBe('ENOENT');
  });

  it('reports a timed out run by the signal that killed it', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null }), '', ''));
    expect((await runInputVolumeScript(['get'])).code).toBe('SIGTERM');
  });

  it('reports an error with neither code nor signal as a null code', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(new Error('odd'), '', ''));
    expect((await runInputVolumeScript(['get'])).code).toBeNull();
  });
});

describe('registerInputLevelHandlers', () => {
  it('get-input-level and set-input-level delegate to the service', async () => {
    const run = runner(JSON.stringify(USB));
    registerInputLevelHandlers({ run, logWarn });
    expect(await handlers.get('get-input-level')!({}, 'USB Audio Device')).toEqual({ success: true, state: USB });
    await handlers.get('set-input-level')!({}, 'USB Audio Device', 0.5);
    expect(run).toHaveBeenLastCalledWith(['set', '0.5', 'USB Audio Device']);
  });

  it('set-input-trim routes the trim to the measurement stream', async () => {
    registerInputLevelHandlers({ run: runner(''), logWarn });
    expect(await handlers.get('set-input-trim')!({}, -6)).toEqual({ success: true, db: -6 });
    expect(measurementTrimSet).toHaveBeenCalledWith(-6);
  });

  it('set-input-trim logs a trim that is not a number (the stream trim clamps it to 0 dB)', async () => {
    registerInputLevelHandlers({ run: runner(''), logWarn });
    await handlers.get('set-input-trim')!({}, Number.NaN);
    expect(measurementTrimSet).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith('input-level: trim refused device=measurement-stream code=nan; using 0 dB');
  });

  it('is a Pro feature: every channel refuses without the live entitlement', async () => {
    isEntitledMock.mockReturnValue(false);
    const run = runner(JSON.stringify(USB));
    registerInputLevelHandlers({ run, logWarn });
    for (const [ch, args] of [['get-input-level', ['']], ['set-input-level', ['', 0.5]], ['set-input-trim', [-6]]] as const) {
      const out = (await handlers.get(ch)!({}, ...args)) as { success: boolean };
      expect(out.success).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect(measurementTrimSet).not.toHaveBeenCalled();
  });
});
