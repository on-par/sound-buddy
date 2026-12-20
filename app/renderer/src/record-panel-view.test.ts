// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as view from './record-panel-view';
import {
  addBarView,
  deleteRigPrompt,
  meterLevel,
  promptedRigName,
  rigBarView,
  saveRigPrompt,
  sessionHoldsRecorder,
  trackRows,
  transportView,
  removeTrackLabel,
  trackNameLabel,
  promptSaveRig,
  confirmDeleteRig,
  takeElapsedMs,
  trackListStatus,
  trackInputCount,
  deviceBadgeLabels,
  devicesMixed,
  METER_HOT_DB,
  SESSION_RECORDING_TITLE,
  STEREO_HINT,
} from './record-panel-view';
import {
  defaultTrackName,
  RECORD_SAVING_STATUS,
  RECORD_START_LABEL,
  RECORD_STARTING_STATUS,
  RECORD_STOP_LABEL,
  RECORD_SURFACE_RECORDING_STATUS,
  recordSurfaceStatus,
  type RecordTake,
} from './record-take';
import { formatRecordElapsed as formatElapsedForTest } from './analyze-record';
import { flipStereoBlockedError, FLIP_DEVICE_GONE_ERROR, FLIP_LAST_INPUT_ERROR, type RecordTrack } from './record-tracks';
import { RIG_NAME_REQUIRED_NOTICE, RIG_NO_TRACKS_NOTICE } from './stores/recordTakeStore';
import type { RecordRig } from '../../electron/ipc/api';
import { dbToPercent } from './record-meter';

const DANTE = { index: 2, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 };
const BOARD = { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 };
const DEVICES = [BOARD, DANTE];

function track(channels: string, label = defaultTrackName(channels), dev = DANTE): RecordTrack {
  return { device: String(dev.index), deviceName: dev.name, channels, label };
}

const TAKE: RecordTake = {
  dir: '/Music/Sound Buddy/sound-buddy-20261129-150000-000',
  files: { main: '/t/main/01-main.wav', measurement: '/t/measurement/01-measurement.wav' },
  armed: [],
  playable: true,
  playbackSkipped: [],
};

const IDLE = { phase: 'idle' as const, startedAt: null, lastTake: null, error: null, armedCount: 0, sessionPhase: 'idle' as const, sources: null };

describe('sessionHoldsRecorder', () => {
  it('is true only while a Session capture is starting, recording or stopping', () => {
    expect(sessionHoldsRecorder('starting-record')).toBe(true);
    expect(sessionHoldsRecorder('recording')).toBe(true);
    expect(sessionHoldsRecorder('stopping')).toBe(true);
    expect(sessionHoldsRecorder('idle')).toBe(false);
    expect(sessionHoldsRecorder('monitoring')).toBe(false);
  });
});

describe('transportView', () => {
  it('idle: Start, enabled, a zero elapsed readout, no status', () => {
    const v = transportView(IDLE, 0);
    expect(v).toMatchObject({ action: 'start', label: RECORD_START_LABEL, disabled: false, glyph: 'circle', pressed: false, status: null, title: null });
    expect(v.elapsed).toBe(formatElapsedForTest(0));
    expect(v.saved).toBeNull();
  });

  it('says what the take records, counting the tracks', () => {
    expect(transportView({ ...IDLE, armedCount: 3 }, 0).subject).toContain('3');
    expect(transportView({ ...IDLE, armedCount: 3 }, 0).subject).not.toBe(transportView(IDLE, 0).subject);
  });

  it('starting: no action, disabled, the starting status', () => {
    const v = transportView({ ...IDLE, phase: 'starting' }, 5000);
    expect(v).toMatchObject({ action: null, disabled: true, status: RECORD_STARTING_STATUS });
    expect(v.elapsed).toBe(formatElapsedForTest(0));
  });

  it('recording: Stop, pressed, the square glyph, elapsed from startedAt', () => {
    const startedAt = 1_000;
    const v = transportView({ ...IDLE, phase: 'recording', startedAt }, startedAt + 75_000);
    expect(v).toMatchObject({ action: 'stop', label: RECORD_STOP_LABEL, disabled: false, glyph: 'square', pressed: true, status: RECORD_SURFACE_RECORDING_STATUS });
    expect(v.elapsed).toBe(formatElapsedForTest(75_000));
  });

  it('recording before startedAt lands reads zero, never negative', () => {
    expect(transportView({ ...IDLE, phase: 'recording', startedAt: 9_000 }, 1_000).elapsed).toBe(formatElapsedForTest(0));
    expect(transportView({ ...IDLE, phase: 'recording', startedAt: null }, 1_000).elapsed).toBe(formatElapsedForTest(0));
  });

  it('stopping: no action, disabled, pressed, Saving the take, elapsed frozen on startedAt', () => {
    const v = transportView({ ...IDLE, phase: 'stopping', startedAt: 0 }, 12_000);
    expect(v).toMatchObject({ action: null, disabled: true, pressed: true, glyph: 'square', status: RECORD_SAVING_STATUS });
    expect(v.elapsed).toBe(formatElapsedForTest(12_000));
  });

  it('a Session recording holds the recorder: Start is disabled with a title saying why', () => {
    for (const sessionPhase of ['starting-record', 'recording', 'stopping'] as const) {
      const v = transportView({ ...IDLE, sessionPhase }, 0);
      expect(v).toMatchObject({ action: null, disabled: true, title: SESSION_RECORDING_TITLE });
    }
  });

  it('a running take keeps Stop reachable whatever the Session phase', () => {
    const v = transportView({ ...IDLE, phase: 'recording', startedAt: 0, sessionPhase: 'recording' }, 0);
    expect(v).toMatchObject({ action: 'stop', disabled: false, title: null });
  });

  it('carries the saved take and the error while idle', () => {
    const v = transportView({ ...IDLE, lastTake: TAKE, error: 'boom' }, 0);
    expect(v.saved).toBe(TAKE);
    expect(v.error).toBe('boom');
  });

  it('puts the running sources in a title, one per line', () => {
    const v = transportView({ ...IDLE, phase: 'recording', startedAt: 0, sources: { main: 'X32 USB', measurement: 'UMIK-1' } }, 0);
    expect(v.sourcesTitle).toBe('X32 USB\nUMIK-1');
    expect(transportView(IDLE, 0).sourcesTitle).toBeNull();
  });
});

describe('trackRows', () => {
  it('one row per track, numbered from 1, with device, input label and width', () => {
    const rows = trackRows({ tracks: [track('0', 'Kick'), track('2-3')], devices: DEVICES, takePhase: 'idle' });
    expect(rows.map((r) => r.number)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ key: '2|0', name: 'Kick', deviceName: DANTE.name, inputLabel: defaultTrackName('0'), width: 'mono', status: 'armed', locked: false });
    expect(rows[1]).toMatchObject({ key: '2|2-3', inputLabel: defaultTrackName('2-3'), width: 'stereo' });
  });

  it('carries the short device badge with the full name, and flags default Ch N names', () => {
    const rows = trackRows({ tracks: [track('0', 'Kick'), track('1'), track('2-3')], devices: DEVICES, takePhase: 'idle' });
    expect(rows.map((r) => r.deviceBadge)).toEqual(['Dante', 'Dante', 'Dante']);
    expect(rows.map((r) => r.deviceName)).toEqual([DANTE.name, DANTE.name, DANTE.name]);
    expect(rows.map((r) => r.defaultName)).toEqual([false, true, true]);
  });

  it('mixed devices get distinct badges', () => {
    const rows = trackRows({ tracks: [track('0'), track('0', 'Kick', BOARD)], devices: DEVICES, takePhase: 'idle' });
    expect(rows.map((r) => r.deviceBadge)).toEqual(['Dante', 'Board']);
  });

  it('a 32 input device gives 32 rows', () => {
    const tracks = Array.from({ length: DANTE.channels }, (_, i) => track(String(i)));
    expect(trackRows({ tracks, devices: DEVICES, takePhase: 'idle' })).toHaveLength(DANTE.channels);
  });

  it('mono rows can go stereo when the next input is free or mono, with the stereo hint as title', () => {
    const [row] = trackRows({ tracks: [track('4')], devices: DEVICES, takePhase: 'idle' });
    expect(row.stereo).toEqual({ disabled: false, title: STEREO_HINT });
    expect(row.mono).toEqual({ disabled: false });
  });

  it('the last input cannot go stereo: disabled, title says why', () => {
    const [row] = trackRows({ tracks: [track(String(DANTE.channels - 1))], devices: DEVICES, takePhase: 'idle' });
    expect(row.stereo).toEqual({ disabled: true, title: FLIP_LAST_INPUT_ERROR });
  });

  it('a mono row next to a stereo track is blocked with the stereo block reason', () => {
    const rows = trackRows({ tracks: [track('2'), track('3-4')], devices: DEVICES, takePhase: 'idle' });
    expect(rows[0].stereo).toEqual({ disabled: true, title: flipStereoBlockedError('3-4') });
  });

  it('a stereo row can always go back to mono', () => {
    const [row] = trackRows({ tracks: [track('30-31')], devices: DEVICES, takePhase: 'idle' });
    expect(row.mono).toEqual({ disabled: false });
    expect(row.stereo.disabled).toBe(false);
  });

  it('a track whose device is gone cannot go stereo, and the title says to reconnect it', () => {
    const gone = { device: '9', deviceName: 'Old Interface', channels: '0', label: 'Vox' };
    const [row] = trackRows({ tracks: [gone], devices: DEVICES, takePhase: 'idle' });
    expect(row.stereo).toEqual({ disabled: true, title: FLIP_DEVICE_GONE_ERROR });
    expect(row.deviceName).toBe('Old Interface');
  });

  it('names the system default input for a track with no device name', () => {
    const sys = { device: '', deviceName: '', channels: '0', label: 'Room' };
    const [row] = trackRows({ tracks: [sys], devices: DEVICES, takePhase: 'idle' });
    expect(row.deviceName).not.toBe('');
    // No device at all is the system default too: one input, so no stereo.
    const [bare] = trackRows({ tracks: [{ deviceName: '', channels: '0', label: 'Room' }], devices: DEVICES, takePhase: 'idle' });
    expect(bare).toMatchObject({ key: row.key, deviceName: row.deviceName });
    expect(bare.stereo.disabled).toBe(true);
  });

  it('locks every edit while a take runs and shows the recording status', () => {
    for (const takePhase of ['starting', 'recording', 'stopping'] as const) {
      const [row] = trackRows({ tracks: [track('4')], devices: DEVICES, takePhase });
      expect(row).toMatchObject({ locked: true, status: 'recording' });
      expect(row.mono.disabled).toBe(true);
      expect(row.stereo.disabled).toBe(true);
    }
  });

  it('labels the name field and Remove with the track', () => {
    const [row] = trackRows({ tracks: [track('0', 'Kick')], devices: DEVICES, takePhase: 'idle' });
    expect(trackNameLabel(row)).toContain(DANTE.name);
    expect(trackNameLabel(row)).toContain(row.inputLabel);
    expect(removeTrackLabel(row)).toContain('Kick');
  });
});

describe('trackListStatus', () => {
  it('says what the monitor is doing while monitoring or playing the take', () => {
    expect(trackListStatus('monitoring', 3, true)).toBe(recordSurfaceStatus('monitoring', 3, true));
    expect(trackListStatus('playback', 3, false)).toBe(recordSurfaceStatus('playback', 3, false));
  });

  it('keeps the monitor status while a take runs: the monitor keeps going under the take', () => {
    for (const phase of ['recording', 'stopping'] as const) {
      expect(trackListStatus(phase, 32, false)).toBe(recordSurfaceStatus('monitoring', 32, false));
    }
  });

  it('is empty while idle (the list shows the empty state)', () => {
    expect(trackListStatus('idle', 0, false)).toBeNull();
  });
});

describe('trackInputCount', () => {
  it('counts inputs, not tracks: a stereo track monitors two', () => {
    expect(trackInputCount([])).toBe(0);
    expect(trackInputCount([track('0'), track('8-9'), track('10')])).toBe(4);
  });
});

describe('deviceBadgeLabels', () => {
  it('shortens a device to its first word, the full name stays the key', () => {
    expect(deviceBadgeLabels([DANTE.name, DANTE.name]).get(DANTE.name)).toBe('Dante');
    expect(deviceBadgeLabels([BOARD.name]).get(BOARD.name)).toBe('Board');
  });

  it('keeps mixed devices distinct when they share a first word', () => {
    const labels = deviceBadgeLabels(['Focusrite 2i2', 'Focusrite 18i20', DANTE.name]);
    expect(labels.get('Focusrite 2i2')).toBe('2i2');
    expect(labels.get('Focusrite 18i20')).toBe('18i20');
    expect(labels.get(DANTE.name)).toBe('Dante');
  });

  it('falls back to the full name when no single word tells two devices apart', () => {
    const labels = deviceBadgeLabels(['Mic', 'Mic 2', 'Mic 2 Pro']);
    expect(labels.get('Mic')).toBe('Mic');
    expect(labels.get('Mic 2')).toBe('Mic 2');
    expect(labels.get('Mic 2 Pro')).toBe('Pro');
  });

  it('a name with no words keeps the name', () => {
    expect(deviceBadgeLabels(['  ']).get('  ')).toBe('  ');
  });
});

describe('devicesMixed', () => {
  it('is false for no tracks or tracks on one device, true for two devices', () => {
    expect(devicesMixed([])).toBe(false);
    expect(devicesMixed([track('0'), track('1')])).toBe(false);
    expect(devicesMixed([track('0'), track('1', 'Kick', BOARD)])).toBe(true);
  });
});

describe('addBarView', () => {
  it('offers the free mono inputs of the chosen device and enables both adds', () => {
    const v = addBarView({ devices: DEVICES, tracks: [track('0')], deviceChoice: '2', channelChoice: null, takePhase: 'idle' });
    expect(v.picker.device).toBe('2');
    expect(v.picker.channelOptions).toHaveLength(DANTE.channels - 1);
    expect(v).toMatchObject({ hasDevices: true, locked: false, addDisabled: false, addAllDisabled: false });
  });

  it('disables both adds once every input on the device has a track', () => {
    const tracks = Array.from({ length: BOARD.channels }, (_, i) => track(String(i), undefined, BOARD));
    const v = addBarView({ devices: DEVICES, tracks, deviceChoice: '0', channelChoice: null, takePhase: 'idle' });
    expect(v).toMatchObject({ addDisabled: true, addAllDisabled: true });
  });

  it('has no devices without input devices', () => {
    const v = addBarView({ devices: [], tracks: [], deviceChoice: '', channelChoice: null, takePhase: 'idle' });
    expect(v).toMatchObject({ hasDevices: false, addDisabled: true, addAllDisabled: true });
  });

  it('locks the adds while a take runs', () => {
    const v = addBarView({ devices: DEVICES, tracks: [], deviceChoice: '2', channelChoice: null, takePhase: 'recording' });
    expect(v).toMatchObject({ locked: true, addDisabled: true, addAllDisabled: true });
  });
});

function rig(id: string, name: string): RecordRig {
  return { id, name, tracks: [{ deviceName: DANTE.name, channels: '0', label: 'Kick' }], hear: false, savedAt: '2026-12-01T00:00:00.000Z' };
}

describe('rigBarView', () => {
  const RIGS = [rig('a', 'Sunday'), rig('b', 'Youth')];

  it('with no rigs: nothing to pick, recall and delete disabled', () => {
    const v = rigBarView({ rigs: [], rigId: null, choice: null, takePhase: 'idle', armedCount: 1 });
    expect(v).toMatchObject({ hasRigs: false, options: [], selected: '', recallDisabled: true, deleteDisabled: true, saveDisabled: false, saveTitle: null });
  });

  it('selects the choice, else the active rig, else the first rig', () => {
    expect(rigBarView({ rigs: RIGS, rigId: 'a', choice: 'b', takePhase: 'idle', armedCount: 1 }).selected).toBe('b');
    expect(rigBarView({ rigs: RIGS, rigId: 'b', choice: null, takePhase: 'idle', armedCount: 1 }).selected).toBe('b');
    expect(rigBarView({ rigs: RIGS, rigId: 'gone', choice: 'gone', takePhase: 'idle', armedCount: 1 }).selected).toBe('a');
  });

  it('lists every rig by name', () => {
    const v = rigBarView({ rigs: RIGS, rigId: null, choice: null, takePhase: 'idle', armedCount: 1 });
    expect(v.options).toEqual([{ value: 'a', label: 'Sunday' }, { value: 'b', label: 'Youth' }]);
    expect(v).toMatchObject({ hasRigs: true, recallDisabled: false, deleteDisabled: false });
  });

  it('cannot save an empty track list: disabled with a title saying what to do', () => {
    const v = rigBarView({ rigs: RIGS, rigId: null, choice: null, takePhase: 'idle', armedCount: 0 });
    expect(v).toMatchObject({ saveDisabled: true, saveTitle: RIG_NO_TRACKS_NOTICE });
  });

  it('disables every rig action while a take runs', () => {
    const v = rigBarView({ rigs: RIGS, rigId: null, choice: null, takePhase: 'recording', armedCount: 3 });
    expect(v).toMatchObject({ locked: true, saveDisabled: true, recallDisabled: true, deleteDisabled: true });
  });

  it('names the active rig for the Save prompt', () => {
    expect(rigBarView({ rigs: RIGS, rigId: 'b', choice: null, takePhase: 'idle', armedCount: 1 }).activeName).toBe('Youth');
    expect(rigBarView({ rigs: RIGS, rigId: null, choice: null, takePhase: 'idle', armedCount: 1 }).activeName).toBe('');
  });
});

describe('rig prompts', () => {
  it('Save asks for a name through the shared rig dialog, seeded with the current name', () => {
    expect(saveRigPrompt('Sunday')).toMatchObject({ msg: RIG_NAME_REQUIRED_NOTICE, value: 'Sunday', withInput: true });
  });

  it('Delete confirms without an input, naming the rig', () => {
    const p = deleteRigPrompt('Sunday');
    expect(p.withInput).toBe(false);
    expect(p.msg).toContain('Sunday');
  });

  it('reads a typed name from the dialog result; cancel and confirm are no name', () => {
    expect(promptedRigName('Sunday')).toBe('Sunday');
    expect(promptedRigName(null)).toBeNull();
    expect(promptedRigName(true)).toBeNull();
    expect(promptedRigName(undefined)).toBeNull();
  });
});

describe('promptSaveRig', () => {
  it('saves the typed name and reports it saved', async () => {
    const dialog = vi.fn().mockResolvedValue('Sunday');
    const save = vi.fn().mockResolvedValue(undefined);
    expect(await promptSaveRig(dialog, 'Old', save)).toBe(true);
    expect(dialog).toHaveBeenCalledWith(saveRigPrompt('Old'));
    expect(save).toHaveBeenCalledWith('Sunday');
  });

  it('saves nothing on Cancel', async () => {
    const save = vi.fn();
    expect(await promptSaveRig(vi.fn().mockResolvedValue(null), '', save)).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves nothing and logs when the dialog bridge is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const save = vi.fn();
    expect(await promptSaveRig(undefined, '', save)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('record-rig-dialog', { action: 'save', code: 'no-dialog' });
    warn.mockRestore();
  });
});

describe('confirmDeleteRig', () => {
  const RIG = rig('a', 'Sunday');

  it('deletes the rig once confirmed', async () => {
    const dialog = vi.fn().mockResolvedValue(true);
    const del = vi.fn().mockResolvedValue(undefined);
    expect(await confirmDeleteRig(dialog, RIG, del)).toBe(true);
    expect(dialog).toHaveBeenCalledWith(deleteRigPrompt('Sunday'));
    expect(del).toHaveBeenCalledWith('a');
  });

  it('keeps the rig on Cancel', async () => {
    const del = vi.fn();
    expect(await confirmDeleteRig(vi.fn().mockResolvedValue(null), RIG, del)).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });

  it('does nothing without a rig', async () => {
    const dialog = vi.fn();
    expect(await confirmDeleteRig(dialog, undefined, vi.fn())).toBe(false);
    expect(dialog).not.toHaveBeenCalled();
  });

  it('keeps the rig and logs when the dialog bridge is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const del = vi.fn();
    expect(await confirmDeleteRig(undefined, RIG, del)).toBe(false);
    expect(del).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('record-rig-dialog', { action: 'delete', code: 'no-dialog' });
    warn.mockRestore();
  });
});

describe('takeElapsedMs', () => {
  it('counts from startedAt, zero before it or without it', () => {
    expect(takeElapsedMs(1_000, 4_000)).toBe(3_000);
    expect(takeElapsedMs(5_000, 4_000)).toBe(0);
    expect(takeElapsedMs(null, 4_000)).toBe(0);
  });
});

describe('meterLevel', () => {
  it('is off with no level', () => {
    expect(meterLevel(undefined)).toEqual({ percent: 0, state: 'off' });
  });

  it('is good below the hot threshold and hot at or above it', () => {
    expect(meterLevel({ rms: METER_HOT_DB - 1, peak: 0, clipping: false }).state).toBe('good');
    expect(meterLevel({ rms: METER_HOT_DB, peak: 0, clipping: false }).state).toBe('hot');
  });

  it('is clip while the input clips, whatever the level', () => {
    expect(meterLevel({ rms: -50, peak: 0, clipping: true }).state).toBe('clip');
  });

  it('scales the fill on the calibrated lane scale', () => {
    expect(meterLevel({ rms: 0, peak: 0, clipping: false }).percent).toBeCloseTo(100);
    expect(meterLevel({ rms: -12, peak: 0, clipping: false }).percent).toBeCloseTo(dbToPercent(-12));
    expect(meterLevel({ rms: -120, peak: 0, clipping: false }).percent).toBeCloseTo(0);
  });
});

describe('copy rules', () => {
  it('no exported user facing string in record-panel-view.ts has a dash', () => {
    const strings = (Object.values(view) as unknown[]).filter((v): v is string => typeof v === 'string');
    expect(strings.length).toBeGreaterThan(10);
    for (const s of strings) expect(s).not.toMatch(/[-–—]/);
  });

  it('generated prompts and labels have no dashes', () => {
    const [row] = trackRows({ tracks: [track('0', 'Kick')], devices: DEVICES, takePhase: 'idle' });
    const generated = [
      deleteRigPrompt('Sunday').msg, deleteRigPrompt('Sunday').title, saveRigPrompt('').title,
      trackNameLabel(row), removeTrackLabel(row),
    ];
    for (const s of generated) expect(s).not.toMatch(/[-–—]/);
  });
});
