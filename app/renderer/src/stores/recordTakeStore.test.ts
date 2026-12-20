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
  RECORD_DEFAULT_DIR_NOTE,
  ARM_DEVICE_GONE_ERROR,
  RIG_NAME_REQUIRED_NOTICE,
  RIG_NO_TRACKS_NOTICE,
  RIG_LIST_FULL_NOTICE,
  RIG_SAVE_FAILED_NOTICE,
  RIG_DELETE_FAILED_NOTICE,
  RIG_GONE_NOTICE,
  MAX_RECORD_RIGS,
  missingSourceError,
  missingArmedError,
  hearFailedError,
  consoleMarkFor,
  type RecordTakeDeps,
} from './recordTakeStore';
import { RECORD_MEASUREMENT_NOT_FOUND_ERROR, ARM_INPUT_MISSING_ERROR, ARM_OVERLAP_ERROR, defaultTrackName } from '../record-take';
import { restoreNotice, flipStereoBlockedError, FLIP_DEVICE_GONE_ERROR, FLIP_LAST_INPUT_ERROR, FLIP_TRACK_GONE_ERROR } from '../record-tracks';
import type { RecordMonitorEvent, RecordRig, RecordTrackSet, TakePlaybackEvent } from '../../../electron/ipc/api';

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
    now: () => 1_000,
    saveRecordRigs: vi.fn(async (rigs: RecordRig[]) => ({ recordRigs: rigs })),
    updateSettings: vi.fn().mockResolvedValue(undefined),
    getSettings: () => ({ recordRigs: [], recordTracks: { tracks: [], rigId: null } }),
    newId: () => 'rig-1',
    startRecordMonitor: vi.fn().mockResolvedValue({ success: true }),
    stopRecordMonitor: vi.fn().mockResolvedValue({ success: true }),
    onRecordMonitorEvent: vi.fn(),
    startTakePlayback: vi.fn().mockResolvedValue({ success: true }),
    stopTakePlayback: vi.fn().mockResolvedValue({ success: true }),
    onTakePlaybackEvent: vi.fn(),
    ...overrides,
  };
}

describe('recordTakeStore print hook (ADR-0174)', () => {
  const PRINT = { deviceName: 'X32 USB', mix: { version: 1 as const, tracks: [], buses: [], main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] } }, playOut: false };

  it('passes the print options to start-record-take when Print is on', async () => {
    const getPrint = vi.fn(() => ({ ok: true as const, print: PRINT }));
    const deps = makeDeps({ getPrint });
    const store = createRecordTakeStore(deps);
    store.setState({ armed: [{ device: '3', deviceName: 'X32 USB', channels: '0', label: 'Kick' }] });

    await store.getState().start();

    expect(getPrint).toHaveBeenCalledWith(store.getState().armed);
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0]).toMatchObject({ print: PRINT });
  });

  it('refuses with the print error and calls nothing', async () => {
    const deps = makeDeps({ getPrint: () => ({ ok: false as const, error: 'Add a track.' }) });
    const store = createRecordTakeStore(deps);

    await store.getState().start();

    expect(deps.startRecordTake).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ phase: 'idle', error: 'Add a track.' });
  });

  it('sends no print when Print is off, and keeps the print files of the last take', async () => {
    const deps = makeDeps({
      getPrint: () => null,
      stopRecordTake: vi.fn().mockResolvedValue({
        success: true, takeDir: TAKE, files: { main: MAIN_WAV, measurement: ROOM_WAV }, prints: [`${TAKE}/print/main.wav`],
      }),
    });
    const store = createRecordTakeStore(deps);
    await store.getState().start();
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0]).not.toHaveProperty('print');
    await store.getState().stop();
    expect(store.getState().lastTake?.prints).toEqual([`${TAKE}/print/main.wav`]);
  });
});

describe('recordTakeStore.start (#1648)', () => {
  it('starts a Main + Measurement take from the configured devices and enters recording', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.getState().setMainChannels('16-17');

    await store.getState().start();

    expect(deps.startRecordTake).toHaveBeenCalledWith({
      main: { device: '3', channels: '16-17' },
      measurement: { device: '5', channels: '0' },
      windowSecs: 5,
      intervalSecs: 0.1,
    });
    expect(store.getState()).toMatchObject({ phase: 'recording', startedAt: 1_000, error: null });
    expect(store.getState().sources?.main).toContain(BOARD.name);
    expect(store.getState().sources?.measurement).toContain(ROOM.name);
  });

  it('never sends a record folder: main uses the recording folder (storageDir)', async () => {
    const deps = makeDeps();
    await createRecordTakeStore(deps).getState().start();
    expect(vi.mocked(deps.startRecordTake).mock.calls[0][0]).not.toHaveProperty('recordDir');
  });

  it('keeps where the take is going and whether it fell back to the default folder', async () => {
    const deps = makeDeps({ startRecordTake: vi.fn().mockResolvedValue({ success: true, recordDir: '/Users/x/Music/Sound Buddy', usedDefaultDir: true }) });
    const store = createRecordTakeStore(deps);
    await store.getState().start();
    expect(store.getState()).toMatchObject({ recordDir: '/Users/x/Music/Sound Buddy', usedDefaultDir: true });
    expect(RECORD_DEFAULT_DIR_NOTE.length).toBeGreaterThan(0);
  });

  it('resets the folder state for the next take, and when main reports none', async () => {
    const store = createRecordTakeStore(makeDeps());
    store.setState({ recordDir: '/old', usedDefaultDir: true });
    await store.getState().start();
    expect(store.getState()).toMatchObject({ recordDir: null, usedDefaultDir: false });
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
    expect(store.getState().error).toBe(missingSourceError('Measurement Input'));
  });

  it('names Main when only Measurement was saved', async () => {
    const store = createRecordTakeStore(makeDeps({
      stopRecordTake: vi.fn().mockResolvedValue({ success: true, takeDir: TAKE, files: { main: null, measurement: ROOM_WAV } }),
    }));
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toBe(missingSourceError('Main input'));
    expect(missingSourceError('Main input')).not.toBe(missingSourceError('Measurement Input'));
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

// IPC payload shape, and the store's track shape (plus the device name).
const KICK = { device: '3', channels: '0', label: defaultTrackName('0') };
const KEYS = { device: '3', channels: '4-5', label: defaultTrackName('4-5') };
const KICK_TRACK = { ...KICK, deviceName: BOARD.name };
const ROOM_TRACK = { device: '5', deviceName: ROOM.name, channels: '0', label: 'room' };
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

describe('recordTakeStore console names (#1942)', () => {
  const MAIN_LR = { label: 'Main L/R', resolution: 'routed' as const };
  const byChannels = (names: Record<string, { label: string; resolution: 'routed' | 'assumed' }>) =>
    (_device: string, channels: string) => names[channels] ?? null;

  it('fills default-named tracks from the console, marks them, and persists the list', async () => {
    const deps = makeDeps({ consoleName: byChannels({ '0': { label: 'Kick', resolution: 'routed' }, '30-31': MAIN_LR }) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '30-31');
    vi.mocked(deps.updateSettings).mockClear();

    expect(store.getState().applyConsoleNames({ onlyBlank: true })).toBe(2);

    expect(store.getState().armed.map((t) => t.label)).toEqual(['Kick', 'Main L/R']);
    expect(store.getState().armed.map((t) => consoleMarkFor(store.getState(), t))).toEqual(['routed', 'routed']);
    expect(deps.updateSettings).toHaveBeenCalledTimes(1);
  });

  it('never overwrites a typed track name automatically, but the explicit action does', async () => {
    const store = createRecordTakeStore(makeDeps({ consoleName: byChannels({ '0': { label: 'Kick', resolution: 'assumed' } }) }));
    await store.getState().arm('3', '0');
    store.getState().renameTrack('3|0', 'Kick In');

    expect(store.getState().applyConsoleNames({ onlyBlank: true })).toBe(0);
    expect(store.getState().armed[0].label).toBe('Kick In');

    expect(store.getState().applyConsoleNames({ onlyBlank: false })).toBe(1);
    expect(store.getState().armed[0].label).toBe('Kick');
    expect(consoleMarkFor(store.getState(), store.getState().armed[0])).toBe('assumed');
  });

  it('refreshes a name it wrote itself, and a rename clears the mark', async () => {
    let names: Record<string, { label: string; resolution: 'routed' | 'assumed' }> = { '0': { label: 'Kick', resolution: 'routed' } };
    const store = createRecordTakeStore(makeDeps({ consoleName: (_d, c) => names[c] ?? null }));
    await store.getState().arm('3', '0');
    store.getState().applyConsoleNames({ onlyBlank: true });
    names = { '0': { label: 'Kick Out', resolution: 'routed' } };

    expect(store.getState().applyConsoleNames({ onlyBlank: true })).toBe(1);
    expect(store.getState().applyConsoleNames({ onlyBlank: true })).toBe(0);
    expect(store.getState().armed[0].label).toBe('Kick Out');

    store.getState().renameTrack('3|0', 'Mine');
    expect(consoleMarkFor(store.getState(), store.getState().armed[0])).toBeNull();
  });

  it('changes nothing without a console, while a take runs, or for tracks it cannot name', async () => {
    const noConsole = createRecordTakeStore(makeDeps());
    await noConsole.getState().arm('3', '0');
    expect(noConsole.getState().applyConsoleNames({ onlyBlank: false })).toBe(0);

    const store = createRecordTakeStore(makeDeps({ consoleName: byChannels({ '0': MAIN_LR }) }));
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '1');
    store.setState({ phase: 'recording' });
    expect(store.getState().applyConsoleNames({ onlyBlank: false })).toBe(0);
    store.setState({ phase: 'idle' });
    expect(store.getState().applyConsoleNames({ onlyBlank: false })).toBe(1);
    expect(store.getState().armed[1].label).toBe(defaultTrackName('1'));
  });

  it('forgets the mark of a removed track, so a re-added one is not marked', async () => {
    const store = createRecordTakeStore(makeDeps({ consoleName: byChannels({ '30-31': MAIN_LR }) }));
    await store.getState().arm('3', '30-31');
    store.getState().applyConsoleNames({ onlyBlank: true });

    await store.getState().disarm('3|30-31');
    await store.getState().arm('3', '30-31');

    expect(store.getState().armedConsoleNamed).toEqual({});
    expect(consoleMarkFor(store.getState(), store.getState().armed[0])).toBeNull();
  });
});

describe('recordTakeStore.arm / disarm (#1844)', () => {
  it('arms an input with a device + channel label and starts monitoring it (meters only)', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);

    await store.getState().arm('3', '0');

    expect(store.getState().armed).toEqual([KICK_TRACK]);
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

  it('refuses an input the device does not have, without touching the monitor', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ armed: [ROOM_TRACK] });

    await store.getState().arm('5', '0-1');

    expect(store.getState().monitorError).toBe(ARM_INPUT_MISSING_ERROR);
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });

  it('refuses an input another track already uses (one input, one track)', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().flipWidth('3|0');

    await store.getState().arm('3', '1');

    expect(store.getState().monitorError).toBe(ARM_OVERLAP_ERROR);
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['0-1']);
  });

  it('refuses a device that is gone, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('99', '0');
    expect(store.getState().armed).toHaveLength(0);
    expect(store.getState().monitorError).toBe(ARM_DEVICE_GONE_ERROR);
    expect(warn).toHaveBeenCalledWith('record-track', expect.objectContaining({ device: '99', code: 'device-not-found' }));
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

  it('Add all inputs ignores a device that is gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().armAll('99');
    expect(store.getState()).toMatchObject({ armed: [], monitorError: ARM_DEVICE_GONE_ERROR });
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('cannot rename while a take records', async () => {
    const store = createRecordTakeStore(makeDeps());
    await store.getState().arm('3', '0');
    store.setState({ phase: 'recording' });
    store.getState().renameTrack('3|0', 'Kick');
    expect(store.getState().armed).toEqual([KICK_TRACK]);
  });

  it('cannot change what is armed while a take records', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().start();

    await store.getState().arm('3', '4-5');
    await store.getState().disarm('3|0');
    await store.getState().flipWidth('3|0');

    expect(store.getState().armed).toEqual([KICK_TRACK]);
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
    expect(store.getState().monitorError).toBe(hearFailedError('no device'));
    expect(hearFailedError('no device')).toContain('no device');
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
  it('records the armed inputs alongside Main + Measurement, as the exact IPC payload', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '0');
    await store.getState().arm('3', '4');
    await store.getState().flipWidth('3|4');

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
    await store.getState().arm('3', '4');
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
    await store.getState().arm('3', '4');
    await store.getState().arm('5', '0');
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toBe(missingArmedError(2));
    expect(missingArmedError(2)).toContain('2');
  });

  it('uses the singular for one missing armed input', async () => {
    const store = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult({ armed: [] })) }));
    await store.getState().arm('3', '0');
    await store.getState().start();

    await store.getState().stop();

    expect(store.getState().error).toBe(missingArmedError(1));
    expect(missingArmedError(1)).not.toBe(missingArmedError(2).replace('2', '1'));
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

// ─── Record tab: track list edits, flip, rigs, restore, monitor lifecycle ────

const DANTE = { index: 4, name: 'Dante Virtual Soundcard', channels: 8, default_sr: 48000 };

function danteDeps(overrides: Partial<RecordTakeDeps> = {}): RecordTakeDeps {
  return makeDeps({
    getSources: () => ({ devices: [BOARD, ROOM, DANTE], selectedDevice: '3', measurementDeviceName: 'UMIK-1' }),
    ...overrides,
  });
}

function lastPersisted(deps: RecordTakeDeps): RecordTrackSet | undefined {
  const calls = vi.mocked(deps.updateSettings).mock.calls;
  return calls[calls.length - 1]?.[0].recordTracks;
}

function rigTrack(deviceName: string, channels: string, label = defaultTrackName(channels)) {
  return { deviceName, channels, label };
}

describe('recordTakeStore: the track list is persisted after every user edit', () => {
  it('writes recordTracks by device name after arm, Add all inputs, rename, flip and disarm', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);

    await store.getState().arm('4', '0');
    expect(lastPersisted(deps)).toEqual({ tracks: [rigTrack(DANTE.name, '0')], rigId: null });

    await store.getState().armAll('4');
    expect(lastPersisted(deps)?.tracks).toHaveLength(DANTE.channels);

    store.getState().renameTrack('4|0', 'Pastor');
    expect(lastPersisted(deps)?.tracks[0]).toEqual(rigTrack(DANTE.name, '0', 'Pastor'));

    await store.getState().flipWidth('4|0');
    expect(lastPersisted(deps)?.tracks[0]).toEqual(rigTrack(DANTE.name, '0-1', 'Pastor'));

    await store.getState().disarm('4|0-1');
    expect(lastPersisted(deps)?.tracks).toHaveLength(DANTE.channels - 2);
    expect(deps.updateSettings).toHaveBeenCalledTimes(5);
  });

  it('logs and keeps going when the write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = danteDeps({ updateSettings: vi.fn().mockRejectedValue(new TypeError('ipc')) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    expect(store.getState().armed).toHaveLength(1);
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('record-tracks', { action: 'persist', code: 'TypeError' });
    warn.mockRestore();
  });

  it('a rename that changes nothing is not an edit', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.getState().renameTrack('4|0', 'x');
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore.flipWidth', () => {
  it('pairs a mono track with the next input, re-keys its meter and re-syncs the monitor', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '1');
    store.getState().onMonitorEvent({ type: 'levels', levels: [{ device: '4', channels: '1', rms: -20, peak: -6, clipping: false }] });

    await store.getState().flipWidth('4|1');

    expect(store.getState().armed).toEqual([{ device: '4', deviceName: DANTE.name, channels: '1-2', label: defaultTrackName('1-2') }]);
    expect(store.getState().levels).toEqual({});
    expect(vi.mocked(deps.startRecordMonitor).mock.calls[1][0].inputs).toEqual([{ device: '4', channels: '1-2', label: defaultTrackName('1-2') }]);
  });

  it('merges the next mono track and drops its meter, keeping the others', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().arm('4', '1');
    await store.getState().arm('4', '5');
    store.getState().onMonitorEvent({ type: 'levels', levels: [
      { device: '4', channels: '1', rms: -20, peak: -6, clipping: false },
      { device: '4', channels: '5', rms: -30, peak: -9, clipping: false },
    ] });

    await store.getState().flipWidth('4|0');

    expect(store.getState().armed.map((t) => t.channels)).toEqual(['0-1', '5']);
    expect(Object.keys(store.getState().levels)).toEqual(['4|5']);
  });

  it('flips a stereo track to mono on its left input, dropping the right input and adding no track', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '2-3');
    store.setState({ levels: { '4|2-3': { rms: -20, peak: -10, clipping: false } } });
    await store.getState().flipWidth('4|2-3');
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['2']);
    expect(Object.keys(store.getState().levels)).toEqual([]);
    const lastPatch = vi.mocked(deps.updateSettings).mock.calls.at(-1)?.[0];
    expect(lastPatch?.recordTracks?.tracks.map((t) => t.channels)).toEqual(['2']);
  });

  it('blocks with a notice when the next input starts a stereo track, changing nothing', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '1');
    await store.getState().arm('4', '2-3');
    vi.mocked(deps.updateSettings).mockClear();

    await store.getState().flipWidth('4|1');

    expect(store.getState().notice).toBe(flipStereoBlockedError('2-3'));
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['1', '2-3']);
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(2);
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });

  it('blocks the last input, and a successful flip clears an old notice', async () => {
    const store = createRecordTakeStore(danteDeps());
    await store.getState().arm('4', '7');
    await store.getState().flipWidth('4|7');
    expect(store.getState().notice).toBe(FLIP_LAST_INPUT_ERROR);
    await store.getState().arm('4', '0');
    await store.getState().flipWidth('4|0');
    expect(store.getState().notice).toBeNull();
  });

  it('a merged take still counts its stems right at Stop', async () => {
    const deps = danteDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult({ armed: [KICK_WAV] })) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().arm('4', '1');
    await store.getState().flipWidth('4|0');
    await store.getState().start();
    await store.getState().stop();
    expect(store.getState().error).toBeNull();
  });

  it('counts missing stems against the tracks the take started with', async () => {
    const deps = danteDeps({ stopRecordTake: vi.fn().mockResolvedValue(stopResult({ armed: [] })) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().start();
    store.setState({ armed: [] });
    await store.getState().stop();
    expect(store.getState().error).toBe(missingArmedError(1));
  });
});

describe('recordTakeStore.flipWidth edge cases', () => {
  it('a track whose device is gone can still go mono, but not pair', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createRecordTakeStore(danteDeps());
    store.setState({ armed: [
      { device: '42', deviceName: 'Gone', channels: '0-1', label: 'Keys' },
      { device: '42', deviceName: 'Gone', channels: '4', label: 'Vox' },
    ] });
    await store.getState().flipWidth('42|0-1');
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['0', '4']);
    await store.getState().flipWidth('42|4');
    expect(store.getState().notice).toBe(FLIP_DEVICE_GONE_ERROR);
    expect(warn).toHaveBeenCalledWith('record-track', { device: '42', code: 'device-not-found' });
    warn.mockRestore();
  });

  it('a key no track has leaves the list alone with a notice', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().flipWidth('4|0');
    expect(store.getState().notice).toBe(FLIP_TRACK_GONE_ERROR);
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore rigs: save', () => {
  it('saves the track list, Hear and time as a new rig through the full list replace', async () => {
    const deps = danteDeps({ now: () => Date.UTC(2026, 11, 20, 9, 0, 0) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().setHear(true);

    await store.getState().saveRig('  Sunday   AM ');

    const rig: RecordRig = { id: 'rig-1', name: 'Sunday AM', tracks: [rigTrack(DANTE.name, '0')], hear: true, savedAt: '2026-12-20T09:00:00.000Z' };
    expect(deps.saveRecordRigs).toHaveBeenCalledWith([rig]);
    expect(store.getState()).toMatchObject({ rigs: [rig], rigId: 'rig-1', notice: null });
    expect(lastPersisted(deps)?.rigId).toBe('rig-1');
  });

  it('replaces a rig saved under the same name, in place and keeping its id', async () => {
    const old: RecordRig = { id: 'a', name: 'Sunday', tracks: [], hear: false, savedAt: '' };
    const other: RecordRig = { id: 'b', name: 'Youth', tracks: [], hear: false, savedAt: '' };
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [old, other] });
    await store.getState().arm('4', '0');

    await store.getState().saveRig('sunday');

    const saved = vi.mocked(deps.saveRecordRigs).mock.calls[0][0];
    expect(saved.map((r) => r.id)).toEqual(['a', 'b']);
    expect(saved[0]).toMatchObject({ name: 'sunday', tracks: [rigTrack(DANTE.name, '0')] });
  });

  it('asks for a name, and for a track, before saving', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().saveRig('x');
    expect(store.getState().notice).toBe(RIG_NO_TRACKS_NOTICE);
    await store.getState().arm('4', '0');
    await store.getState().saveRig('   ');
    expect(store.getState().notice).toBe(RIG_NAME_REQUIRED_NOTICE);
    expect(deps.saveRecordRigs).not.toHaveBeenCalled();
  });

  it('asks to delete a rig first when the list is full', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: Array.from({ length: MAX_RECORD_RIGS }, (_, i) => ({ id: `r${i}`, name: `Rig ${i}`, tracks: [], hear: false, savedAt: '' })) });
    await store.getState().arm('4', '0');
    await store.getState().saveRig('One more');
    expect(store.getState().notice).toBe(RIG_LIST_FULL_NOTICE);
    await store.getState().saveRig('Rig 3');
    expect(deps.saveRecordRigs).toHaveBeenCalledTimes(1);
  });

  it('a refused save (no Pro) leaves the rigs alone with a plain notice and one log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = danteDeps({ saveRecordRigs: vi.fn().mockRejectedValue(new Error('requires a Pro license')) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().saveRig('Sunday');
    expect(store.getState()).toMatchObject({ rigs: [], rigId: null, notice: RIG_SAVE_FAILED_NOTICE });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('record-rigs', { action: 'save', code: 'Error' });
    warn.mockRestore();
  });

  it('a save that main dropped does not point at a rig that is not there', async () => {
    const deps = danteDeps({ saveRecordRigs: vi.fn().mockResolvedValue({ recordRigs: [] }) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('4', '0');
    await store.getState().saveRig('Sunday');
    expect(store.getState().rigId).toBeNull();
  });
});

describe('recordTakeStore rigs: recall', () => {
  const RIG: RecordRig = {
    id: 'sun',
    name: 'Sunday',
    tracks: [rigTrack(DANTE.name, '2-3', 'Keys'), rigTrack(BOARD.name, '0', 'Kick'), rigTrack(DANTE.name, '0', 'Pastor')],
    hear: true,
    savedAt: '2026-12-20T09:00:00.000Z',
  };

  it('restores devices by name, names, widths and order, with Hear off, and monitors them', async () => {
    const replugged = { ...DANTE, index: 12 };
    const deps = makeDeps({ getSources: () => ({ devices: [BOARD, ROOM, replugged], selectedDevice: '3', measurementDeviceName: 'UMIK-1' }) });
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [RIG], hear: true, notice: 'old' });

    await store.getState().recallRig('sun');

    expect(store.getState().armed).toEqual([
      { device: '12', deviceName: DANTE.name, channels: '2-3', label: 'Keys' },
      { device: '3', deviceName: BOARD.name, channels: '0', label: 'Kick' },
      { device: '12', deviceName: DANTE.name, channels: '0', label: 'Pastor' },
    ]);
    expect(store.getState()).toMatchObject({ hear: false, rigId: 'sun', notice: null });
    const monitor = vi.mocked(deps.startRecordMonitor).mock.calls[0][0];
    expect(monitor.hear).toBe(false);
    expect(monitor.inputs.map((i) => i.device)).toEqual(['12', '3', '12']);
    expect(lastPersisted(deps)).toEqual({ tracks: RIG.tracks, rigId: 'sun' });
  });

  it('a partial recall skips the missing device with a notice, and never rewrites the rig or the saved list', async () => {
    const deps = makeDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [RIG] });

    await store.getState().recallRig('sun');

    expect(store.getState().armed.map((t) => t.label)).toEqual(['Kick']);
    expect(store.getState().notice).toBe(restoreNotice(
      { tracks: store.getState().armed, skipped: 2, missingDevices: [DANTE.name], shortDevices: [] }, 3, 'recall',
    ));
    expect(deps.saveRecordRigs).not.toHaveBeenCalled();
    expect(store.getState().rigs).toEqual([RIG]);
    expect(lastPersisted(deps)).toEqual({ tracks: RIG.tracks, rigId: 'sun' });
  });

  it('a recall that restores nothing stops the monitor', async () => {
    const deps = makeDeps({ getSources: () => ({ devices: [ROOM], selectedDevice: '', measurementDeviceName: 'UMIK-1' }) });
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [RIG], armed: [ROOM_TRACK] });
    await store.getState().recallRig('sun');
    expect(store.getState().armed).toEqual([]);
    expect(deps.stopRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('does nothing while a take runs, and says so for a rig that is gone', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [RIG], phase: 'recording' });
    await store.getState().recallRig('sun');
    expect(store.getState().armed).toEqual([]);
    store.setState({ phase: 'idle' });
    await store.getState().recallRig('nope');
    expect(store.getState().notice).toBe(RIG_GONE_NOTICE);
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore rigs: delete', () => {
  const A: RecordRig = { id: 'a', name: 'A', tracks: [], hear: false, savedAt: '' };
  const B: RecordRig = { id: 'b', name: 'B', tracks: [], hear: false, savedAt: '' };

  it('removes the rig through the full list replace and forgets it as the current rig', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [A, B], rigId: 'a' });
    await store.getState().deleteRig('a');
    expect(deps.saveRecordRigs).toHaveBeenCalledWith([B]);
    expect(store.getState()).toMatchObject({ rigs: [B], rigId: null });
    expect(lastPersisted(deps)).toEqual({ tracks: [], rigId: null });
  });

  it('deleting another rig keeps the current one and writes no track list', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [A, B], rigId: 'a' });
    await store.getState().deleteRig('b');
    expect(store.getState()).toMatchObject({ rigs: [A], rigId: 'a' });
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });

  it('a refused delete keeps the rigs, with a notice and one log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = danteDeps({ saveRecordRigs: vi.fn().mockRejectedValue(new RangeError('x')) });
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [A] });
    await store.getState().deleteRig('a');
    expect(store.getState()).toMatchObject({ rigs: [A], notice: RIG_DELETE_FAILED_NOTICE });
    expect(warn).toHaveBeenCalledWith('record-rigs', { action: 'delete', code: 'RangeError' });
    warn.mockRestore();
  });

  it('logs a non Error rejection with a generic code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createRecordTakeStore(danteDeps({ saveRecordRigs: vi.fn().mockRejectedValue('nope') }));
    store.setState({ rigs: [A] });
    await store.getState().deleteRig('a');
    expect(warn).toHaveBeenCalledWith('record-rigs', { action: 'delete', code: 'unknown' });
    warn.mockRestore();
  });

  it('ignores a rig that is not in the list', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ rigs: [A] });
    await store.getState().deleteRig('zzz');
    expect(deps.saveRecordRigs).not.toHaveBeenCalled();
  });
});

describe('recordTakeStore.hydrate (launch restore)', () => {
  const SAVED: RecordTrackSet = { tracks: [rigTrack(DANTE.name, '0-1', 'Keys'), rigTrack(BOARD.name, '4')], rigId: 'sun' };
  const RIG: RecordRig = { id: 'sun', name: 'Sunday', tracks: SAVED.tracks, hear: true, savedAt: '' };
  const settings = () => ({ recordRigs: [RIG], recordTracks: SAVED });

  it('loads the rigs and restores the track list with Hear off, without writing it back or starting the monitor', async () => {
    const deps = danteDeps({ getSettings: settings });
    const store = createRecordTakeStore(deps);
    store.setState({ hear: true });

    await store.getState().hydrate();

    expect(store.getState()).toMatchObject({ rigs: [RIG], rigId: 'sun', hear: false, notice: null });
    expect(store.getState().armed.map((t) => [t.device, t.channels, t.label])).toEqual([['4', '0-1', 'Keys'], ['3', '4', defaultTrackName('4')]]);
    expect(deps.updateSettings).not.toHaveBeenCalled();
    expect(deps.saveRecordRigs).not.toHaveBeenCalled();
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
  });

  it('restores what it can with a notice when a device is missing, and leaves the saved list alone', async () => {
    const deps = makeDeps({ getSettings: settings });
    const store = createRecordTakeStore(deps);
    await store.getState().hydrate();
    expect(store.getState().armed).toHaveLength(1);
    expect(store.getState().notice).toBe(restoreNotice(
      { tracks: store.getState().armed, skipped: 1, missingDevices: [DANTE.name], shortDevices: [] }, 2, 'restore',
    ));
    expect(deps.updateSettings).not.toHaveBeenCalled();
  });

  it('waits for the device list when it is still empty, then restores and starts a wanted monitor', async () => {
    let devices: typeof BOARD[] = [];
    const deps = makeDeps({
      getSettings: settings,
      getSources: () => ({ devices, selectedDevice: '3', measurementDeviceName: 'UMIK-1' }),
    });
    const store = createRecordTakeStore(deps);

    await store.getState().hydrate();
    await store.getState().ensureMonitor();
    expect(store.getState().armed).toEqual([]);
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();

    await store.getState().onDevicesChanged();
    expect(store.getState().armed).toEqual([]);

    devices = [BOARD, DANTE];
    await store.getState().onDevicesChanged();
    expect(store.getState().armed).toHaveLength(2);
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);

    await store.getState().onDevicesChanged();
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('a pending restore resolves on Record tab entry once devices are there, monitor or not', async () => {
    let devices: typeof BOARD[] = [];
    const deps = makeDeps({ getSettings: settings, getSources: () => ({ devices, selectedDevice: '3', measurementDeviceName: 'UMIK-1' }) });
    const store = createRecordTakeStore(deps);
    await store.getState().hydrate();
    devices = [BOARD, DANTE];
    await store.getState().onDevicesChanged();
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
    await store.getState().ensureMonitor();
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
  });

  it('a user edit before the devices arrive wins over the pending restore', async () => {
    let devices: typeof BOARD[] = [];
    const deps = makeDeps({ getSettings: settings, getSources: () => ({ devices, selectedDevice: '3', measurementDeviceName: 'UMIK-1' }) });
    const store = createRecordTakeStore(deps);
    await store.getState().hydrate();
    devices = [BOARD, DANTE];
    await store.getState().arm('3', '9');
    await store.getState().onDevicesChanged();
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['9']);
  });

  it('runs once, never over a list the user already built, and copes with no settings yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const empty = createRecordTakeStore(makeDeps({ getSettings: () => null }));
    await empty.getState().hydrate();
    expect(empty.getState()).toMatchObject({ rigs: [], armed: [] });
    expect(warn).toHaveBeenCalledWith('record-tracks', { action: 'hydrate', code: 'no-settings' });
    warn.mockRestore();

    const deps = danteDeps({ getSettings: settings });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('3', '9');
    await store.getState().hydrate();
    expect(store.getState().armed.map((t) => t.channels)).toEqual(['9']);
    expect(store.getState().rigs).toEqual([RIG]);
  });

  it('a second hydrate refreshes the rigs but never restores the list again', async () => {
    const deps = danteDeps({ getSettings: settings });
    const store = createRecordTakeStore(deps);
    await store.getState().hydrate();
    await store.getState().disarm('4|0-1');
    await store.getState().hydrate();
    expect(store.getState().armed).toHaveLength(1);
  });

  it('an empty saved list restores nothing', async () => {
    const store = createRecordTakeStore(danteDeps());
    await store.getState().hydrate();
    await store.getState().onDevicesChanged();
    expect(store.getState().armed).toEqual([]);
  });
});

describe('recordTakeStore.ensureMonitor / suspendMonitor', () => {
  it('starts the monitor once for the tracks, and is idempotent', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    store.setState({ armed: [ROOM_TRACK] });

    await store.getState().ensureMonitor();
    await store.getState().ensureMonitor();

    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(1);
    expect(store.getState().monitorRunning).toBe(true);
  });

  it('starts nothing without tracks', async () => {
    const deps = danteDeps();
    await createRecordTakeStore(deps).getState().ensureMonitor();
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
    expect(deps.stopRecordMonitor).not.toHaveBeenCalled();
  });

  it('retries a monitor that failed to start', async () => {
    const deps = danteDeps({ startRecordMonitor: vi.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true }) });
    const store = createRecordTakeStore(deps);
    store.setState({ armed: [ROOM_TRACK] });
    await store.getState().ensureMonitor();
    expect(store.getState().monitorRunning).toBe(false);
    await store.getState().ensureMonitor();
    expect(store.getState().monitorRunning).toBe(true);
  });

  it('suspend stops the monitor and Hear but keeps the track list; ensure brings it back', async () => {
    const deps = danteDeps();
    const store = createRecordTakeStore(deps);
    await store.getState().arm('5', '0');
    await store.getState().setHear(true);
    store.getState().onMonitorEvent({ type: 'levels', levels: [{ device: '5', channels: '0', rms: -20, peak: -6, clipping: false }] });

    await store.getState().suspendMonitor();

    expect(deps.stopRecordMonitor).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ monitorRunning: false, hear: false, levels: {} });
    expect(store.getState().armed).toHaveLength(1);

    await store.getState().suspendMonitor();
    expect(deps.stopRecordMonitor).toHaveBeenCalledTimes(1);

    await store.getState().ensureMonitor();
    expect(store.getState().monitorRunning).toBe(true);
  });

  it('a pending restore that resolves after suspend does not start the monitor', async () => {
    let devices: typeof BOARD[] = [];
    const deps = makeDeps({
      getSettings: () => ({ recordRigs: [], recordTracks: { tracks: [rigTrack(BOARD.name, '0')], rigId: null } }),
      getSources: () => ({ devices, selectedDevice: '3', measurementDeviceName: 'UMIK-1' }),
    });
    const store = createRecordTakeStore(deps);
    await store.getState().hydrate();
    await store.getState().ensureMonitor();
    await store.getState().suspendMonitor();
    devices = [BOARD];
    await store.getState().onDevicesChanged();
    expect(store.getState().armed).toHaveLength(1);
    expect(deps.startRecordMonitor).not.toHaveBeenCalled();
  });

  it('logs a stop that throws and still marks the monitor stopped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = danteDeps({ stopRecordMonitor: vi.fn().mockRejectedValue(new Error('ipc')) });
    const store = createRecordTakeStore(deps);
    await store.getState().arm('5', '0');
    await store.getState().suspendMonitor();
    expect(store.getState().monitorRunning).toBe(false);
    expect(warn).toHaveBeenCalledWith('record-monitor', { action: 'suspend', code: 'Error' });
    warn.mockRestore();
  });

  it('removing the last track marks the monitor stopped', async () => {
    const store = createRecordTakeStore(danteDeps());
    await store.getState().arm('5', '0');
    await store.getState().disarm('5|0');
    expect(store.getState().monitorRunning).toBe(false);
  });

  it('a suspend while a monitor start is in flight stops it, and the late start never marks it running', async () => {
    let finishStart: (r: { success: boolean }) => void = () => {};
    const deps = danteDeps({
      startRecordMonitor: vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { finishStart = resolve; }))
        .mockResolvedValue({ success: true }),
    });
    const store = createRecordTakeStore(deps);
    const arming = store.getState().arm('5', '0');

    await store.getState().suspendMonitor();
    expect(deps.stopRecordMonitor).toHaveBeenCalledTimes(1);

    finishStart({ success: true });
    await arming;
    expect(store.getState().monitorRunning).toBe(false);

    await store.getState().ensureMonitor();
    expect(deps.startRecordMonitor).toHaveBeenCalledTimes(2);
    expect(store.getState().monitorRunning).toBe(true);
  });

  it('a newer monitor sync wins over an older one that resolves later', async () => {
    let finishFirst: (r: { success: boolean; error?: string }) => void = () => {};
    const deps = danteDeps({
      startRecordMonitor: vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
        .mockResolvedValue({ success: true }),
    });
    const store = createRecordTakeStore(deps);
    const arming = store.getState().arm('5', '0');
    await store.getState().setHear(true);
    expect(store.getState()).toMatchObject({ hear: true, monitorRunning: true });

    finishFirst({ success: false, error: 'stale' });
    await arming;
    expect(store.getState()).toMatchObject({ hear: true, monitorRunning: true, monitorError: null });
  });

  it('logs a monitor start that throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createRecordTakeStore(danteDeps({ startRecordMonitor: vi.fn().mockRejectedValue(new TypeError('ipc')) }));
    await store.getState().arm('5', '0');
    expect(store.getState().monitorError).toBe(RECORD_MONITOR_FAILED_ERROR);
    expect(warn).toHaveBeenCalledWith('record-monitor', { action: 'start', code: 'TypeError' });
    warn.mockRestore();
  });

  it('logs a stop that throws when the last track is removed, without rejecting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createRecordTakeStore(danteDeps({ stopRecordMonitor: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await store.getState().arm('5', '0');
    await expect(store.getState().disarm('5|0')).resolves.toBeUndefined();
    expect(store.getState().monitorRunning).toBe(false);
    expect(warn).toHaveBeenCalledWith('record-monitor', { action: 'stop', code: 'Error' });
    warn.mockRestore();
  });
});

describe('recordTakeStore: take and playback IPC failures are logged', () => {
  it('logs a start, stop or playback call that throws, with the action and error class only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startThrows = createRecordTakeStore(makeDeps({ startRecordTake: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await startThrows.getState().start();
    expect(warn).toHaveBeenCalledWith('record-take', { action: 'start', code: 'Error' });

    const stopThrows = createRecordTakeStore(makeDeps({ stopRecordTake: vi.fn().mockRejectedValue(new RangeError('ipc')) }));
    await stopThrows.getState().start();
    await stopThrows.getState().stop();
    expect(warn).toHaveBeenCalledWith('record-take', { action: 'stop', code: 'RangeError' });

    const playThrows = createRecordTakeStore(makeDeps({ startTakePlayback: vi.fn().mockRejectedValue(new TypeError('ipc')) }));
    playThrows.setState({ lastTake: { dir: TAKE, files: { main: MAIN_WAV, measurement: ROOM_WAV }, armed: [], playable: true, playbackSkipped: [] } });
    await playThrows.getState().playTake();
    expect(playThrows.getState().playbackError).toBe(TAKE_PLAYBACK_FAILED_ERROR);
    expect(warn).toHaveBeenCalledWith('take-playback', { action: 'start', code: 'TypeError' });
    warn.mockRestore();
  });
});

describe('recordTakeStore.dismissNotice', () => {
  it('clears the notice', async () => {
    const store = createRecordTakeStore(danteDeps());
    await store.getState().recallRig('nope');
    store.getState().dismissNotice();
    expect(store.getState().notice).toBeNull();
  });
});
