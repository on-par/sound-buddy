// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  channelOptions,
  defaultChannels,
  validChannels,
  resolveRecordSources,
  recordSourceRows,
  recordTakeView,
  savedFileNames,
  savedFilePaths,
  takeName,
  armDeviceOptions,
  armedDeviceName,
  defaultTrackName,
  trackName,
  armAllInputs,
  renameArmed,
  armInput,
  disarmInput,
  armedKey,
  recordSurfacePhase,
  meterPercent,
  takePlaybackView,
  armPicker,
  recordSurfaceStatus,
  showRecordInputs,
  showRecordButton,
  ARM_LIMIT_ERROR,
  DEFAULT_TRACK_NAME_PREFIX,
  MAX_TRACK_NAME_LENGTH,
  RECORD_INPUTS_IDLE_STATUS,
  RECORD_MAIN_NOT_FOUND_ERROR,
  RECORD_MEASUREMENT_NOT_FOUND_ERROR,
} from './record-take';

const BOARD = { index: 3, name: 'X32 USB', channels: 32, default_sr: 48000 };
const ROOM = { index: 5, name: 'UMIK-1', channels: 1, default_sr: 48000 };
const STEREO_MIC = { index: 6, name: 'Zoom H2n', channels: 2, default_sr: 48000 };
const DEVICES = [BOARD, ROOM, STEREO_MIC];

describe('channelOptions (#1648)', () => {
  it('offers only mono channel 1 for a one-input device', () => {
    expect(channelOptions(1)).toEqual([{ value: '0', label: 'Ch 1 (mono)' }]);
  });

  it('offers every mono channel then every odd-even stereo pair', () => {
    expect(channelOptions(4)).toEqual([
      { value: '0', label: 'Ch 1 (mono)' },
      { value: '1', label: 'Ch 2 (mono)' },
      { value: '2', label: 'Ch 3 (mono)' },
      { value: '3', label: 'Ch 4 (mono)' },
      { value: '0-1', label: 'Ch 1–2 (stereo)' },
      { value: '2-3', label: 'Ch 3–4 (stereo)' },
    ]);
  });

  it('leaves the odd last channel mono-only', () => {
    expect(channelOptions(3).map((o) => o.value)).toEqual(['0', '1', '2', '0-1']);
  });

  it('treats a zero/unknown input count as one input', () => {
    expect(channelOptions(0)).toEqual([{ value: '0', label: 'Ch 1 (mono)' }]);
  });
});

describe('defaultChannels / validChannels (#1648)', () => {
  it('defaults to mono for one input and the first stereo pair otherwise ("as the device presents")', () => {
    expect(defaultChannels(1)).toBe('0');
    expect(defaultChannels(2)).toBe('0-1');
    expect(defaultChannels(32)).toBe('0-1');
  });

  it('keeps a choice the device offers', () => {
    expect(validChannels('16-17', 32)).toBe('16-17');
  });

  it('falls back to the default for no choice or one the device cannot offer', () => {
    expect(validChannels(null, 2)).toBe('0-1');
    expect(validChannels('16-17', 2)).toBe('0-1');
  });
});

describe('resolveRecordSources (#1648)', () => {
  it('records Main from the Input Device and Measurement from the measurement device, with their channel choices', () => {
    expect(resolveRecordSources({
      devices: DEVICES,
      selectedDevice: '3',
      measurementDeviceName: 'UMIK-1',
      mainChannels: '16-17',
      measurementChannels: null,
    })).toEqual({
      ok: true,
      main: { device: '3', channels: '16-17' },
      measurement: { device: '5', channels: '0' },
      labels: { main: 'X32 USB · Ch 17–18 (stereo)', measurement: 'UMIK-1 · Ch 1 (mono)' },
    });
  });

  it('records a stereo measurement device as stereo by default', () => {
    const result = resolveRecordSources({
      devices: DEVICES, selectedDevice: '3', measurementDeviceName: 'Zoom H2n', mainChannels: null, measurementChannels: null,
    });
    expect(result).toMatchObject({ ok: true, main: { channels: '0-1' }, measurement: { device: '6', channels: '0-1' } });
  });

  it('uses the system default input (mono) for an unset device', () => {
    expect(resolveRecordSources({
      devices: DEVICES, selectedDevice: '', measurementDeviceName: '', mainChannels: '0-1', measurementChannels: null,
    })).toEqual({
      ok: true,
      main: { device: '', channels: '0' },
      measurement: { device: '', channels: '0' },
      labels: { main: 'System default input · Ch 1 (mono)', measurement: 'System default input · Ch 1 (mono)' },
    });
  });

  it('refuses when the chosen Input Device is no longer connected', () => {
    expect(resolveRecordSources({
      devices: [ROOM], selectedDevice: '3', measurementDeviceName: 'UMIK-1', mainChannels: null, measurementChannels: null,
    })).toEqual({ ok: false, error: RECORD_MAIN_NOT_FOUND_ERROR });
  });

  it('refuses when the remembered measurement device is not connected', () => {
    expect(resolveRecordSources({
      devices: [BOARD], selectedDevice: '3', measurementDeviceName: 'UMIK-1', mainChannels: null, measurementChannels: null,
    })).toEqual({ ok: false, error: RECORD_MEASUREMENT_NOT_FOUND_ERROR });
  });

  it('says where to fix a missing device', () => {
    expect(RECORD_MAIN_NOT_FOUND_ERROR).toMatch(/Settings ▸ Audio/);
    expect(RECORD_MEASUREMENT_NOT_FOUND_ERROR).toMatch(/Settings ▸ Audio/);
  });
});

describe('recordTakeView (#1648)', () => {
  const idle = { phase: 'idle' as const, startedAt: null, lastTake: null, error: null };

  it('is an enabled idle Record for Main + Measurement', () => {
    expect(recordTakeView(idle, 0)).toEqual({
      button: { phase: 'idle', disabled: false, ariaLabel: 'Record Main + Measurement — press to start' },
      statusText: null,
      saved: null,
      error: null,
    });
  });

  it('is disabled while starting', () => {
    expect(recordTakeView({ ...idle, phase: 'starting' }, 0)).toMatchObject({
      button: { phase: 'idle', disabled: true, ariaLabel: 'Starting recording' },
      statusText: 'Starting…',
    });
  });

  it('shows elapsed time while recording, with an enabled Stop', () => {
    expect(recordTakeView({ ...idle, phase: 'recording', startedAt: 1_000 }, 66_000)).toMatchObject({
      button: { phase: 'recording', disabled: false, ariaLabel: 'Recording Main + Measurement — press to stop' },
      statusText: 'Recording · 1:05',
    });
  });

  it('counts from zero when the start time is unknown', () => {
    expect(recordTakeView({ ...idle, phase: 'recording' }, 66_000).statusText).toBe('Recording · 0:00');
  });

  it('is a disabled stopping button while the files finalize', () => {
    expect(recordTakeView({ ...idle, phase: 'stopping' }, 0)).toMatchObject({
      button: { phase: 'stopping', disabled: true, ariaLabel: 'Stopping recording' },
      statusText: 'Saving…',
    });
  });

  it('offers the last take once idle again, and hides it while a new take runs', () => {
    const lastTake = { dir: '/m/sound-buddy-20261004-101500-000', files: { main: '/m/sound-buddy-20261004-101500-000/main/01-main.wav', measurement: null } };
    expect(recordTakeView({ ...idle, lastTake }, 0).saved).toEqual(lastTake);
    expect(recordTakeView({ ...idle, phase: 'recording', lastTake }, 0).saved).toBeNull();
  });

  it('carries the error through in every phase', () => {
    expect(recordTakeView({ ...idle, error: 'boom' }, 0).error).toBe('boom');
    expect(recordTakeView({ ...idle, phase: 'recording', error: 'boom' }, 0).error).toBe('boom');
  });
});

describe('takeName / savedFileNames (#1648)', () => {
  it('names the take by its folder', () => {
    expect(takeName('/Music/Sound Buddy/sound-buddy-20261004-101500-000')).toBe('sound-buddy-20261004-101500-000');
    expect(takeName('/a/b/')).toBe('b');
    expect(takeName('/')).toBe('/');
  });

  it('names the saved stems, Main first, and lists their full paths for the tooltip', () => {
    const dir = '/m/take';
    const both = { dir, files: { main: '/m/take/main/01-main.wav', measurement: '/m/take/measurement/01-measurement.wav' } };
    expect(savedFileNames(both)).toBe('01-main.wav · 01-measurement.wav');
    expect(savedFilePaths(both)).toBe('/m/take/main/01-main.wav\n/m/take/measurement/01-measurement.wav');
    expect(savedFileNames({ dir, files: { main: null, measurement: '/m/take/measurement/01-measurement.wav' } }))
      .toBe('01-measurement.wav');
  });
});

describe('recordSourceRows (#1648)', () => {
  it('describes Main and Measurement with their devices, channel options and current choice', () => {
    const rows = recordSourceRows({
      devices: DEVICES, selectedDevice: '3', measurementDeviceName: 'Zoom H2n', mainChannels: '16-17', measurementChannels: null,
    });
    expect(rows.map((r) => [r.key, r.deviceLabel, r.value, r.options.length])).toEqual([
      ['main', 'X32 USB', '16-17', 48],
      ['measurement', 'Zoom H2n', '0-1', 3],
    ]);
    expect(rows.every((r) => r.title.length > 0)).toBe(true);
    expect(rows[0].title).not.toBe(rows[1].title);
  });

  it('marks a device that is not connected and offers mono only', () => {
    const rows = recordSourceRows({
      devices: [], selectedDevice: '3', measurementDeviceName: 'UMIK-1', mainChannels: '16-17', measurementChannels: null,
    });
    expect(rows[0]).toMatchObject({ deviceLabel: 'Input Device (not connected)', value: '0', options: [{ value: '0', label: 'Ch 1 (mono)' }] });
    expect(rows[1]).toMatchObject({ deviceLabel: 'UMIK-1 (not connected)', value: '0' });
  });

  it('labels unset devices as the system default input', () => {
    const rows = recordSourceRows({ devices: [], selectedDevice: '', measurementDeviceName: '', mainChannels: null, measurementChannels: null });
    expect(rows.map((r) => r.deviceLabel)).toEqual(['System default input', 'System default input']);
  });
});

// ─── #1844: armed inputs, monitoring and take playback ────────────────────────

describe('armDeviceOptions (#1844)', () => {
  it('lists every device with inputs, by index', () => {
    expect(armDeviceOptions([...DEVICES, { index: 8, name: 'Speakers', channels: 0, default_sr: 48000 }])).toEqual([
      { value: '3', label: 'X32 USB' },
      { value: '5', label: 'UMIK-1' },
      { value: '6', label: 'Zoom H2n' },
    ]);
  });
});

describe('armedDeviceName / defaultTrackName (#1844)', () => {
  it('names the device a track records from, generic when unknown', () => {
    expect(armedDeviceName(DEVICES, '3')).toBe(BOARD.name);
    expect(armedDeviceName(DEVICES, '99')).not.toBe(BOARD.name);
    expect(armedDeviceName(DEVICES, undefined)).toBe(armedDeviceName(DEVICES, '99'));
  });

  it('defaults a track name to its 1-based channel(s)', () => {
    expect(defaultTrackName('16')).toBe(`${DEFAULT_TRACK_NAME_PREFIX}17`);
    expect(defaultTrackName('16-17')).toBe(`${DEFAULT_TRACK_NAME_PREFIX}17–18`);
  });
});

describe('trackName (#1844)', () => {
  it('trims and single-spaces a typed name and strips control characters', () => {
    expect(trackName('  Kick \t In\n ', 'x')).toBe('Kick In');
    expect(trackName('a\u0000b', 'x')).toBe('a b');
  });

  it('falls back when the name is empty', () => {
    expect(trackName('   ', 'fallback')).toBe('fallback');
  });

  it('caps the length', () => {
    expect(trackName('k'.repeat(MAX_TRACK_NAME_LENGTH + 10), 'x')).toHaveLength(MAX_TRACK_NAME_LENGTH);
  });

  it('strips C1 controls and bidi overrides, which can disguise a name', () => {
    expect(trackName('a\u0085b\u202ec\u2066d', 'x')).toBe('a b c d');
  });

  it('caps the length by character, never splitting an emoji into a lone surrogate', () => {
    const drum = '\u{1F941}';
    const capped = trackName(drum.repeat(MAX_TRACK_NAME_LENGTH + 1), 'x');
    expect(Array.from(capped)).toHaveLength(MAX_TRACK_NAME_LENGTH);
    expect(capped).toBe(drum.repeat(MAX_TRACK_NAME_LENGTH));
  });
});

describe('armInput / disarmInput / renameArmed (#1844)', () => {
  const kick = { device: '3', channels: '0', label: defaultTrackName('0') };
  const keys = { device: '3', channels: '4-5', label: defaultTrackName('4-5') };

  it('adds a new input to the end of the list', () => {
    expect(armInput([kick], keys, BOARD.channels)).toEqual({ ok: true, armed: [kick, keys] });
  });

  it('is a no-op for an input that is already armed', () => {
    expect(armInput([kick], { ...kick, label: 'other' }, BOARD.channels)).toEqual({ ok: true, armed: [kick] });
  });

  it('allows as many tracks as the device has inputs, past the old 16', () => {
    const full = Array.from({ length: BOARD.channels - 1 }, (_, i) => ({ device: '3', channels: String(i), label: 'x' }));
    const result = armInput(full, { device: '3', channels: '31', label: 'x' }, BOARD.channels);
    expect(result.ok && result.armed).toHaveLength(BOARD.channels);
  });

  it('refuses a track past the device input count with an actionable error', () => {
    const result = armInput([{ device: '6', channels: '0', label: 'L' }, { device: '6', channels: '1', label: 'R' }], { device: '6', channels: '0-1', label: 'x' }, STEREO_MIC.channels);
    expect(result).toEqual({ ok: false, error: ARM_LIMIT_ERROR });
  });

  it('counts the limit per device', () => {
    const result = armInput([{ device: '5', channels: '0', label: 'room' }], kick, BOARD.channels);
    expect(result.ok).toBe(true);
  });

  it('removes an input by its key and leaves the rest', () => {
    expect(disarmInput([kick, keys], armedKey(kick))).toEqual([keys]);
    expect(armedKey({ channels: '0' })).toBe('|0');
  });

  it('renames one track, falling back to its default name when cleared', () => {
    expect(renameArmed([kick, keys], armedKey(kick), ' Kick ')).toEqual([{ ...kick, label: 'Kick' }, keys]);
    expect(renameArmed([{ ...kick, label: 'Kick' }], armedKey(kick), '')).toEqual([kick]);
  });
});

describe('armAllInputs (#1844)', () => {
  it('handles a 32-input Dante device: 32 mono tracks with unique default names', () => {
    const DANTE = { index: 4, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 };
    const armed = armAllInputs([], String(DANTE.index), DANTE.channels);
    expect(armed).toHaveLength(DANTE.channels);
    expect(new Set(armed.map((a) => a.label)).size).toBe(DANTE.channels);
    expect(armed.map((a) => a.label)).toEqual(Array.from({ length: DANTE.channels }, (_, i) => defaultTrackName(String(i))));
    expect(armPicker([DANTE], '', null).channelOptions).toHaveLength(DANTE.channels + DANTE.channels / 2);
  });

  it('has no fixed cap below a 64-input device', () => {
    const inputs = 64;
    expect(armAllInputs([], '7', inputs)).toHaveLength(inputs);
  });

  it('adds one mono track per device input', () => {
    const armed = armAllInputs([], '3', BOARD.channels);
    expect(armed).toHaveLength(BOARD.channels);
    expect(armed[BOARD.channels - 1]).toEqual({ device: '3', channels: String(BOARD.channels - 1), label: defaultTrackName(String(BOARD.channels - 1)) });
  });

  it('keeps existing tracks and adds none when every input already has one', () => {
    const pair = { device: '6', channels: '0-1', label: 'Stereo' };
    expect(armAllInputs([pair], '6', STEREO_MIC.channels)).toEqual([pair]);
  });

  it('skips inputs a stereo track already records, so the last inputs still get a track', () => {
    const inputs = 8;
    const pair = { device: '3', channels: '4-5', label: 'Keys' };
    const armed = armAllInputs([pair], '3', inputs);
    expect(armed.map((a) => a.channels)).toEqual(['4-5', '0', '1', '2', '3', '6', '7']);
  });
});

describe('recordSurfacePhase (#1844)', () => {
  const base = { takePhase: 'idle' as const, armedCount: 0, playback: 'stopped' as const };

  it('is idle with nothing armed, recording or playing', () => {
    expect(recordSurfacePhase(base)).toBe('idle');
  });

  it('is monitoring once an input is armed', () => {
    expect(recordSurfacePhase({ ...base, armedCount: 2 })).toBe('monitoring');
  });

  it('is recording while a take starts or runs, even with inputs armed', () => {
    expect(recordSurfacePhase({ ...base, takePhase: 'starting', armedCount: 1 })).toBe('recording');
    expect(recordSurfacePhase({ ...base, takePhase: 'recording' })).toBe('recording');
  });

  it('is stopping while the take finalizes', () => {
    expect(recordSurfacePhase({ ...base, takePhase: 'stopping', armedCount: 1 })).toBe('stopping');
  });

  it('is playback while the finished take plays, armed or not', () => {
    expect(recordSurfacePhase({ ...base, playback: 'playing', armedCount: 3 })).toBe('playback');
    expect(recordSurfacePhase({ ...base, playback: 'starting' })).toBe('playback');
  });
});

describe('meterPercent (#1844)', () => {
  it('maps the meter floor to 0 and 0 dBFS to 100, clamped', () => {
    expect(meterPercent(-60)).toBe(0);
    expect(meterPercent(-90)).toBe(0);
    expect(meterPercent(0)).toBe(100);
    expect(meterPercent(6)).toBe(100);
    expect(meterPercent(-30)).toBeCloseTo(50, 6);
  });

  it('treats a non-finite level as silence', () => {
    expect(meterPercent(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(meterPercent(Number.NaN)).toBe(0);
  });
});

describe('takePlaybackView (#1844)', () => {
  const take = { dir: '/m/take', files: { main: '/m/take/main/01-main.wav', measurement: null }, armed: [], playable: true, playbackSkipped: [] };
  const idle = { takePhase: 'idle' as const, playback: 'stopped' as const, lastTake: take };

  it('offers Play for a playable take while idle', () => {
    expect(takePlaybackView(idle)).toEqual({ visible: true, canPlay: true, playLabel: 'Play take', canStop: false, note: null });
  });

  it('turns Play into Play from start and enables Stop while playing', () => {
    expect(takePlaybackView({ ...idle, playback: 'playing' })).toMatchObject({ canPlay: true, playLabel: 'Play from start', canStop: true });
  });

  it('disables both buttons while playback is starting', () => {
    expect(takePlaybackView({ ...idle, playback: 'starting' })).toMatchObject({ canPlay: false, canStop: false });
  });

  it('cannot play while a take records or stops (playback never starts a recording)', () => {
    expect(takePlaybackView({ ...idle, takePhase: 'recording' })).toMatchObject({ canPlay: false, canStop: false });
    expect(takePlaybackView({ ...idle, takePhase: 'stopping' })).toMatchObject({ canPlay: false });
  });

  it('is hidden without a take, and explains a take that cannot be played', () => {
    expect(takePlaybackView({ ...idle, lastTake: null }).visible).toBe(false);
    expect(takePlaybackView({ ...idle, lastTake: { ...take, playable: false } })).toMatchObject({
      visible: true,
      canPlay: false,
      note: 'This take cannot be played back here — open its folder in Finder.',
    });
    expect(takePlaybackView({ ...idle, lastTake: { dir: '/m/take', files: take.files } })).toMatchObject({ canPlay: false });
  });

  it('names stems left out of playback', () => {
    expect(takePlaybackView({ ...idle, lastTake: { ...take, playbackSkipped: ['Pastor', 'Keys'] } }).note)
      .toBe('Playback leaves out Pastor, Keys (different sample rate).');
  });
});

describe('recordTakeView / saved files with armed inputs (#1844)', () => {
  const idle = { phase: 'idle' as const, startedAt: null, lastTake: null, error: null };

  it('counts the armed inputs in the Record and Stop labels', () => {
    expect(recordTakeView({ ...idle, armedCount: 3 }, 0).button.ariaLabel).toBe('Record Main + Measurement + 3 armed inputs — press to start');
    expect(recordTakeView({ ...idle, phase: 'recording', armedCount: 1 }, 0).button.ariaLabel)
      .toBe('Recording Main + Measurement + 1 armed input — press to stop');
  });

  it('lists the armed stems after Main and Measurement', () => {
    const take = { dir: '/m/take', files: { main: '/m/take/main/01-main.wav', measurement: null }, armed: ['/m/take/inputs-1/01-kick.wav'] };
    expect(savedFileNames(take)).toBe('01-main.wav · 01-kick.wav');
  });
});

describe('armPicker (#1844)', () => {
  it('defaults to the first device with inputs and its mono channel 1', () => {
    expect(armPicker(DEVICES, '', null)).toMatchObject({ device: '3', channels: '0' });
  });

  it('keeps a valid choice and offers that device\'s channels', () => {
    const picker = armPicker(DEVICES, '6', '0-1');
    expect(picker).toMatchObject({ device: '6', channels: '0-1' });
    expect(picker.channelOptions.map((o) => o.value)).toEqual(['0', '1', '0-1']);
    expect(picker.deviceOptions).toHaveLength(3);
  });

  it('falls back when the chosen device or channel is gone', () => {
    expect(armPicker(DEVICES, '99', '40')).toMatchObject({ device: '3', channels: '0' });
    expect(armPicker(DEVICES, '5', '0-1')).toMatchObject({ device: '5', channels: '0' });
  });

  it('has nothing to arm without input devices', () => {
    expect(armPicker([], '', null)).toEqual({ deviceOptions: [], device: '', channelOptions: [], channels: '' });
  });
});

describe('recordSurfaceStatus (#1844)', () => {
  it('describes each phase in plain words', () => {
    expect(recordSurfaceStatus('idle', 0, false)).toBe(RECORD_INPUTS_IDLE_STATUS);
    expect(recordSurfaceStatus('monitoring', 1, false)).toBe('Monitoring 1 input · Hear off');
    expect(recordSurfaceStatus('monitoring', 3, true)).toBe('Monitoring 3 inputs · Hear on');
    expect(recordSurfaceStatus('recording', 3, true)).toBe('Recording — Analyze keeps listening');
    expect(recordSurfaceStatus('stopping', 0, false)).toBe('Saving the take…');
    expect(recordSurfaceStatus('playback', 2, false)).toBe('Playing the take');
  });
});

describe('showRecordInputs (#1844)', () => {
  it('shows in Live mode, or whenever something is armed or a take is waiting', () => {
    expect(showRecordInputs({ enabled: true, live: true, armedCount: 0, hasTake: false })).toBe(true);
    expect(showRecordInputs({ enabled: true, live: false, armedCount: 1, hasTake: false })).toBe(true);
    expect(showRecordInputs({ enabled: true, live: false, armedCount: 0, hasTake: true })).toBe(true);
    expect(showRecordInputs({ enabled: true, live: false, armedCount: 0, hasTake: false })).toBe(false);
  });

  it('hides with the record flag off (the default build) when nothing is armed', () => {
    expect(showRecordInputs({ enabled: false, live: true, armedCount: 0, hasTake: false })).toBe(false);
    expect(showRecordInputs({ enabled: false, live: true, armedCount: 0, hasTake: true })).toBe(false);
  });

  it('stays shown while inputs are armed after the flag turns off, so the open monitor can be disarmed', () => {
    expect(showRecordInputs({ enabled: false, live: false, armedCount: 2, hasTake: false })).toBe(true);
  });
});

describe('showRecordButton — the record flag can turn off mid-take (Settings toggle)', () => {
  it('shows with the flag on, hides with it off while idle', () => {
    expect(showRecordButton({ enabled: true, takePhase: 'idle' })).toBe(true);
    expect(showRecordButton({ enabled: false, takePhase: 'idle' })).toBe(false);
  });

  it('keeps Stop reachable while a take is running even with the flag off', () => {
    expect(showRecordButton({ enabled: false, takePhase: 'starting' })).toBe(true);
    expect(showRecordButton({ enabled: false, takePhase: 'recording' })).toBe(true);
    expect(showRecordButton({ enabled: false, takePhase: 'stopping' })).toBe(true);
  });
});
