// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import {
  createRecordTakeStore,
  RECORD_TAKE_START_FAILED_ERROR,
  RECORD_TAKE_STOP_FAILED_ERROR,
  RECORD_TAKE_NO_FILE_ERROR,
  RECORD_MONITOR_FAILED_ERROR,
  TAKE_PLAYBACK_FAILED_ERROR,
  type RecordTakeDeps,
} from './recordTakeStore';
import { RECORD_MEASUREMENT_NOT_FOUND_ERROR, ARM_LIMIT_ERROR, defaultTrackName } from '../record-take';
import type { RecordMonitorEvent, TakePlaybackEvent } from '../../../electron/ipc/api';

const BOARD = { index: 3, name: 'X32 USB', channels: 32, default_sr: 48000 };
const ROOM = { index: 5, name: 'UMIK-1', channels: 1, default_sr: 48000 };
const TAKE = '/Music/Sound Buddy/sound-buddy-20261004-101500-000';
const MAIN_WAV = `${TAKE}/main/01-main.wav`;
const ROOM_WAV = `${TAKE}/measurement/01-measurement.wav`;

function makeDeps(overrides: Partial<RecordTakeDeps> = {}): RecordTakeDeps {
  return {
    startRecordTake: vi.fn().mockResolvedValue({ success: true }),
    stopRecordTake: vi.fn().mockResolvedValue({ success: true, takeDir: TAKE, files: { main: MAIN_WAV, measurement: ROOM_WAV } }),
    revealPath: vi.fn().mockResolvedValue({ success: true }),
    getSources: () => ({ devices: [BOARD, ROOM], selectedDevice: '3', measurementDeviceName: 'UMIK-1' }),
    getCadence: () => ({ windowSecs: 5, meterIntervalMs: 100 }),
    getRecordDir: () => '',
    now: () => 1_000,
    startRecordMonitor: vi.fn().mockResolvedValue({ success: true }),
    stopRecordMonitor: vi.fn().mockResolvedValue({ success: true }),
    onRecordMonitorEvent: vi.fn(),
    startTakePlayback: vi.fn().mockResolvedValue({ success: true }),
    stopTakePlayback: vi.fn().mockResolvedValue({ success: true }),
    onTakePlaybackEvent: vi.fn(),
    ...overrides,
  };
}

describe('recordTakeStore.start (#1648)', () => {
  it('starts a Main + Measurement take from the configured devices and enters recording', async () => {
    const deps = makeDeps({ getRecordDir: () => '/chosen' });
    const store = createRecordTakeStore(deps);
    store.getState().setMainChannels('16-17');

    await store.getState().start();

    expect(deps.startRecordTake).toHaveBeenCalledWith({
      main: { device: '3', channels: '16-17' },
      measurement: { device: '5', channels: '0' },
      windowSecs: 5,
      intervalSecs: 0.1,
      recordDir: '/chosen',
    });
    expect(store.getState()).toMatchObject({
      phase: 'recording',
      startedAt: 1_000,
      error: null,
      sources: { main: 'X32 USB · Ch 17–18 (stereo)', measurement: 'UMIK-1 · Ch 1 (mono)' },
    });
  });

  it('omits an unset record folder so main applies its default', async () => {
    const deps = makeDeps();
    await createRecordTakeStore(deps).getState().start();
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0].recordDir).toBeUndefined();
  });

  it('refuses with the actionable device error, without calling main, when a source is missing', async () => {
    const deps = makeDeps({ getSources: () => ({ devices: [BOARD], selectedDevice: '3', measurementDeviceName: 'UMIK-1' }) });
    const store = createRecordTakeStore(deps);

    await store.getState().start();

    expect(deps.startRecordTake).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ phase: 'idle', error: RECORD_MEASUREMENT_NOT_FOUND_ERROR });
  });

  it('surfaces main\'s error and returns to idle when start fails', async () => {
    const store = createRecordTakeStore(makeDeps({ startRecordTake: vi.fn().mockResolvedValue({ success: false, error: 'Mic denied' }) }));

    await store.getState().start();

    expect(store.getState()).toMatchObject({ phase: 'idle', error: 'Mic denied', sources: null });
  });

  it('falls back to a generic actionable error when start fails silently or throws', async () => {
    const silent = createRecordTakeStore(makeDeps({ startRecordTake: vi.fn().mockResolvedValue({ success: false }) }));
    await silent.getState().start();
    expect(silent.getState().error).toBe(RECORD_TAKE_START_FAILED_ERROR);

    const thrown = createRecordTakeStore(makeDeps({ startRecordTake: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await thrown.getState().start();
    expect(thrown.getState()).toMatchObject({ phase: 'idle', error: RECORD_TAKE_START_FAILED_ERROR });
  });

  it('clears the previous take and error when a new take starts', async () => {
    const store = createRecordTakeStore(makeDeps());
    store.setState({ lastTake: { dir: '/old', files: { main: null, measurement: null } }, error: 'old' });

    await store.getState().start();

    expect(store.getState()).toMatchObject({ lastTake: null, error: null });
  });

  it('ignores a press while not idle', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ phase: 'recording' });

    await store.getState().start();

    expect(deps.startRecordTake).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore.stop (#1648)', () => {
  it('stops and keeps the saved take with both files', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().start();

    await store.getState().stop();

    expect(deps.stopRecordTake).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      phase: 'idle',
      startedAt: null,
      lastTake: { dir: TAKE, files: { main: MAIN_WAV, measurement: ROOM_WAV } },
      error: null,
    });
  });

  it('keeps a partial take but names the source that wrote nothing', async () => {
    const store = createRecordTakeStore(makeDeps({
      stopRecordTake: vi.fn().mockResolvedValue({ success: true, takeDir: TAKE, files: { main: MAIN_WAV, measurement: null } }),
    }));
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().lastTake).toEqual({ dir: TAKE, files: { main: MAIN_WAV, measurement: null }, armed: [], playable: false, playbackSkipped: [] });
    expect(store.getState().error).toMatch(/^Measurement\b.*Settings ▸ Audio/);
  });

  it('names Main when only Measurement was saved', async () => {
    const store = createRecordTakeStore(makeDeps({
      stopRecordTake: vi.fn().mockResolvedValue({ success: true, takeDir: TAKE, files: { main: null, measurement: ROOM_WAV } }),
    }));
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toMatch(/^Main input wrote no audio — /);
  });

  it('reports a take with no files at all', async () => {
    const store = createRecordTakeStore(makeDeps({
      stopRecordTake: vi.fn().mockResolvedValue({ success: true, takeDir: null, files: { main: null, measurement: null } }),
    }));
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState()).toMatchObject({ phase: 'idle', lastTake: null, error: RECORD_TAKE_NO_FILE_ERROR });
  });

  it('stays recording with an actionable error when stop fails or throws', async () => {
    const failed = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockResolvedValue({ success: false, takeDir: null, files: { main: null, measurement: null } }) }));
    await failed.getState().start();
    await failed.getState().stop();
    expect(failed.getState()).toMatchObject({ phase: 'recording', error: RECORD_TAKE_STOP_FAILED_ERROR });

    const thrown = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await thrown.getState().start();
    await thrown.getState().stop();
    expect(thrown.getState()).toMatchObject({ phase: 'recording', error: RECORD_TAKE_STOP_FAILED_ERROR });
  });

  it('ignores stop while not recording', async () => {
    const deps = makeDeps();
    await createRecordTakeStore(deps).getState().stop();
    expect(deps.stopRecordTake).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore.reveal / channel choices (#1648)', () => {
  it('reveals the saved take folder', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ lastTake: { dir: TAKE, files: { main: MAIN_WAV, measurement: ROOM_WAV } } });

    await store.getState().reveal();

    expect(deps.revealPath).toHaveBeenCalledWith(TAKE);
  });

  it('does nothing to reveal without a take', async () => {
    const deps = makeDeps();
    await createRecordTakeStore(deps).getState().reveal();
    expect(deps.revealPath).not.toHaveBeenCalled();
  });

  it('remembers the per-source channel choices', () => {
    const store = createRecordTakeStore(makeDeps());
    store.getState().setMainChannels('2-3');
    store.getState().setMeasurementChannels('1');
    expect(store.getState()).toMatchObject({ mainChannels: '2-3', measurementChannels: '1' });
  });
});

// ─── #1844: arm, monitor, hear, record armed inputs, play the take ───────────

const KICK = { device: '3', channels: '0', label: defaultTrackName('0') };
const KEYS = { device: '3', channels: '4-5', label: defaultTrackName('4-5') };
const KICK_WAV = `${TAKE}/inputs-1/01-x32-usb-ch-1.wav`;
const KEYS_WAV = `${TAKE}/inputs-1/02-x32-usb-ch-5-6.wav`;

function stopResult(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    takeDir: TAKE,
    files: { main: MAIN_WAV, measurement: ROOM_WAV },
    armed: [KICK_WAV, KEYS_WAV],
    playable: true,
    playbackSkipped: [],
    ...overrides,
  };
}

describe('recordTakeStore.arm / disarm (#1844)', () => {
  it('arms an input with a device + channel label and starts monitoring it (meters only)', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);

    await store.getState().arm('3', '0');

    expect(store.getState().armed).toEqual([KICK]);
    expect(deps.startRecordMonitor).toHaveBeenCalledWith({ inputs: [KICK], hear: false, windowSecs: 5, intervalSecs: 0.1 });
  });

  it('re-syncs the monitor with every armed input', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '4-5');

    expect(vi.mocked(deps.startRecordMonitor).mock.calls[1][0].inputs).toEqual([KICK, KEYS]);
  });

  it('disarming the last input stops monitoring and clears the levels', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    store.getState().onMonitorEvent({ type: 'levels', levels: [{ device: '3', channels: '0', rms: -20, peak: -6, clipping: false }] });

    await store.getState().disarm('3|0');

    expect(store.getState().armed).toEqual([]);
    expect(store.getState().levels).toEqual({});
    expect(deps.stopRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('refuses a track past the device input count, without touching the monitor', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ armed: [{ device: '5', channels: '0', label: 'room' }] });

    await store.getState().arm('5', '0-1');

    expect(store.getState().monitorError).toBe(ARM_LIMIT_ERROR);
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
  });

  it('treats an unknown device as one input, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('99', '0');
    await store.getState().arm('99', '1');
    expect(store.getState().armed).toHaveLength(1);
    expect(store.getState().monitorError).toBe(ARM_LIMIT_ERROR);
    expect(warn).toHaveBeenCalledWith('record-track', expect.objectContaining({ device: '99' }));
    warn.mockRestore();
  });

  it('Add all inputs arms one mono track per device input and monitors them once', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);

    await store.getState().armAll('3');

    expect(store.getState().armed).toHaveLength(BOARD.channels);
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('Add all inputs is a no-op when the device is already full or a take records', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().armAll('5');
    await store.getState().armAll('5');
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
    store.setState({ phase: 'recording' });
    await store.getState().armAll('3');
    expect(store.getState().armed).toHaveLength(ROOM.channels);
  });

  it('renames a track without restarting the monitor; the new name is what gets recorded', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');

    store.getState().renameTrack('3|0', 'Kick In');
    await store.getState().start();

    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0].armed).toEqual([{ ...KICK, label: 'Kick In' }]);
  });

  it('cannot rename while a take records', async () => {
    const store = createRecordTakeStore(makeDeps());
    await store.getState().arm('3', '0');
    store.setState({ phase: 'recording' });
    store.getState().renameTrack('3|0', 'Kick');
    expect(store.getState().armed).toEqual([KICK]);
  });

  it('cannot change what is armed while a take records', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().start();

    await store.getState().arm('3', '4-5');
    await store.getState().disarm('3|0');

    expect(store.getState().armed).toEqual([KICK]);
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('surfaces a monitor that will not start, and turns Hear off', async () => {
    const store = createRecordTakeStore(makeDeps({ startRecordMonitor: vi.fn().mockResolvedValue({ success: false, error: 'Mic denied' }) }));
    store.setState({ hear: true });
    await store.getState().arm('3', '0');
    expect(store.getState()).toMatchObject({ monitorError: 'Mic denied', hear: false });

    const thrown = createRecordTakeStore(makeDeps({ startRecordMonitor: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await thrown.getState().arm('3', '0');
    expect(thrown.getState().monitorError).toBe(RECORD_MONITOR_FAILED_ERROR);
  });

  it('a successful re-sync clears an old monitor error', async () => {
    const store = createRecordTakeStore(makeDeps());
    store.setState({ monitorError: 'old' });
    await store.getState().arm('3', '0');
    expect(store.getState().monitorError).toBeNull();
  });
});

describe('recordTakeStore.setHear (#1844)', () => {
  it('restarts the monitor with speaker output on, then off', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');

    await store.getState().setHear(true);
    expect(vi.mocked(deps.startRecordMonitor).mock.calls[1][0].hear).toBe(true);

    await store.getState().setHear(false);
    expect(vi.mocked(deps.startRecordMonitor).mock.calls[2][0].hear).toBe(false);
  });

  it('with nothing armed only remembers the choice', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().setHear(true);
    expect(store.getState().hear).toBe(true);
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
  });

  it('turning Hear on stops take playback (the speakers carry one thing at a time)', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ playback: 'playing' });

    await store.getState().setHear(true);

    expect(deps.stopTakePlayback).toHaveBeenCalledTimes(1);
    expect(store.getState().playback).toBe('stopped');
  });
});

describe('recordTakeStore.onMonitorEvent (#1844)', () => {
  it('keeps the latest level per armed input', () => {
    const store = createRecordTakeStore(makeDeps());
    store.getState().onMonitorEvent({ type: 'levels', levels: [{ device: '3', channels: '0', rms: -20, peak: -6, clipping: false }] });
    store.getState().onMonitorEvent({ type: 'levels', levels: [{ device: '3', channels: '4-5', rms: -12, peak: -1, clipping: true }] });

    expect(store.getState().levels).toEqual({
      '3|0': { rms: -20, peak: -6, clipping: false },
      '3|4-5': { rms: -12, peak: -1, clipping: true },
    });
  });

  it('turns Hear off with an actionable error when the speaker output will not open', () => {
    const store = createRecordTakeStore(makeDeps());
    store.setState({ hear: true });
    store.getState().onMonitorEvent({ type: 'hear', device: '3', active: false, error: 'no device' });
    expect(store.getState().hear).toBe(false);
    expect(store.getState().monitorError).toMatch(/^Could not open the speaker output \(no device\) — .*turn Hear on again/);
  });

  it('ignores a hear event that is fine', () => {
    const store = createRecordTakeStore(makeDeps());
    store.setState({ hear: true });
    store.getState().onMonitorEvent({ type: 'hear', device: '3', active: true });
    store.getState().onMonitorEvent({ type: 'hear', device: '3', active: false });
    expect(store.getState()).toMatchObject({ hear: true, monitorError: null });
  });

  it('stores a monitor process error', () => {
    const store = createRecordTakeStore(makeDeps());
    store.getState().onMonitorEvent({ type: 'error', device: '3', error: 'Monitoring stopped' });
    expect(store.getState().monitorError).toBe('Monitoring stopped');
  });
});

describe('recordTakeStore.start / stop with armed inputs (#1844)', () => {
  it('records the armed inputs alongside Main + Measurement', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '4-5');

    await store.getState().start();

    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0].armed).toEqual([KICK, KEYS]);
  });

  it('sends the unchanged Main + Measurement request when nothing is armed', async () => {
    const deps = makeDeps();
    await createRecordTakeStore(deps).getState().start();
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0]).not.toHaveProperty('armed');
  });

  it('recording leaves monitoring alone (no monitor restart, no monitor stop)', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().start();
    await store.getState().stop();

    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
    expect(deps.stopRecordMonitor).not.toHaveBeenCalled();
  });

  it('stops take playback before recording', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ playback: 'playing' });

    await store.getState().start();

    expect(deps.stopTakePlayback).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ playback: 'stopped', phase: 'recording' });
  });

  it('keeps the armed stems and playability of the finished take', async () => {
    const store = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult()) }));
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '4-5');
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState()).toMatchObject({
      phase: 'idle',
      error: null,
      lastTake: { dir: TAKE, armed: [KICK_WAV, KEYS_WAV], playable: true, playbackSkipped: [] },
    });
  });

  it('names how many armed inputs wrote nothing', async () => {
    const store = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult({ armed: [KICK_WAV] })) }));
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '4-5');
    await store.getState().arm('5', '0');
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toMatch(/^2 armed inputs wrote no audio — /);
  });

  it('uses the singular for one missing armed input', async () => {
    const store = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult({ armed: [] })) }));
    await store.getState().arm('3', '0');
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toMatch(/^1 armed input wrote no audio — /);
  });
});

describe('recordTakeStore take playback (#1844)', () => {
  async function storeWithTake(overrides: Partial<RecordTakeDeps> = {}) {
    const deps = makeDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult()), ...overrides });
    const store = createRecordTakeStore(deps);
    await store.getState().start();
    await store.getState().stop();
    return { deps, store };
  }

  it('plays the last take as one, from the start', async () => {
    const { deps, store } = await storeWithTake();

    await store.getState().playTake();

    expect(deps.startTakePlayback).toHaveBeenCalledWith(TAKE);
    expect(store.getState()).toMatchObject({ playback: 'playing', playbackError: null });
  });

  it('playing never starts a recording', async () => {
    const { deps, store } = await storeWithTake();
    await store.getState().playTake();
    expect(deps.startRecordTake).toHaveBeenCalledTimes(1);
    expect(store.getState().phase).toBe('idle');
  });

  it('turns Hear off first so the take plays alone, keeping the meters', async () => {
    const { deps, store } = await storeWithTake();
    await store.getState().arm('3', '0');
    await store.getState().setHear(true);

    await store.getState().playTake();

    expect(store.getState().hear).toBe(false);
    const calls = vi.mocked(deps.startRecordMonitor).mock.calls;
    expect(calls[calls.length - 1][0].hear).toBe(false);
  });

  it('does nothing without a playable take or while recording', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().playTake();
    store.setState({ lastTake: { dir: TAKE, files: { main: MAIN_WAV, measurement: null }, playable: false } });
    await store.getState().playTake();
    store.setState({ lastTake: { dir: TAKE, files: { main: MAIN_WAV, measurement: null }, playable: true }, phase: 'recording' });
    await store.getState().playTake();
    expect(deps.startTakePlayback).not.toHaveBeenCalled();
  });

  it('surfaces a playback that will not start', async () => {
    const { store } = await storeWithTake({ startTakePlayback: vi.fn().mockResolvedValue({ success: false, error: 'Pro only' }) });
    await store.getState().playTake();
    expect(store.getState()).toMatchObject({ playback: 'stopped', playbackError: 'Pro only' });

    const { store: thrown } = await storeWithTake({ startTakePlayback: vi.fn().mockRejectedValue(new Error('ipc')) });
    await thrown.getState().playTake();
    expect(thrown.getState()).toMatchObject({ playback: 'stopped', playbackError: TAKE_PLAYBACK_FAILED_ERROR });
  });

  it('stop ends playback', async () => {
    const { deps, store } = await storeWithTake();
    await store.getState().playTake();

    await store.getState().stopPlayback();

    expect(deps.stopTakePlayback).toHaveBeenCalledTimes(1);
    expect(store.getState().playback).toBe('stopped');
  });

  it('returns to stopped when the take ends or playback fails', async () => {
    const { store } = await storeWithTake();
    await store.getState().playTake();
    store.getState().onPlaybackEvent({ type: 'progress', elapsed: 1, duration: 4 });
    expect(store.getState().playback).toBe('playing');
    store.getState().onPlaybackEvent({ type: 'ended' });
    expect(store.getState().playback).toBe('stopped');

    await store.getState().playTake();
    store.getState().onPlaybackEvent({ type: 'error', error: 'stem not found' });
    expect(store.getState()).toMatchObject({ playback: 'stopped', playbackError: 'stem not found' });
  });
});

describe('recordTakeStore.bindIpcEvents (#1844)', () => {
  it('routes monitor and playback events into the store', () => {
    let monitorCb: (e: RecordMonitorEvent) => void = () => {};
    let playbackCb: (e: TakePlaybackEvent) => void = () => {};
    const store = createRecordTakeStore(makeDeps({
      onRecordMonitorEvent: (cb) => { monitorCb = cb; },
      onTakePlaybackEvent: (cb) => { playbackCb = cb; },
    }));
    store.setState({ playback: 'playing' });

    store.getState().bindIpcEvents();
    monitorCb({ type: 'error', device: '3', error: 'gone' });
    playbackCb({ type: 'ended' });

    expect(store.getState()).toMatchObject({ monitorError: 'gone', playback: 'stopped' });
  });
});
