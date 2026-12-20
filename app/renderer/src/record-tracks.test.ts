// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  isTrackToken,
  trackWidth,
  flipTrack,
  canFlip,
  flipBlocker,
  toRigTracks,
  toArmedInputs,
  resolveRigTracks,
  restoreNotice,
  freeMonoInputs,
  addTrack,
  addAllTracks,
  addTrackPicker,
  FLIP_LAST_INPUT_ERROR,
  FLIP_TRACK_GONE_ERROR,
  FLIP_DEVICE_GONE_ERROR,
  DEVICE_GONE_INPUTS,
  flipStereoBlockedError,
  trackDeviceInputs,
  type RecordTrack,
} from './record-tracks';
import { secondaryDeviceLabel } from './measurement-device-state';
import { armedKey, defaultTrackName, ARM_INPUT_MISSING_ERROR, ARM_LIMIT_ERROR, ARM_OVERLAP_ERROR, MAX_TRACK_NAME_LENGTH } from './record-take';

const DANTE = { index: 4, name: 'Dante Virtual Soundcard', channels: 8, default_sr: 48000 };
const X32 = { index: 3, name: 'X32 USB', channels: 32, default_sr: 48000 };
const SPEAKERS = { index: 9, name: 'Speakers', channels: 0, default_sr: 48000 };

function track(channels: string, label = defaultTrackName(channels), dev = DANTE): RecordTrack {
  return { device: String(dev.index), deviceName: dev.name, channels, label };
}

const key = (t: RecordTrack) => armedKey(t);

describe('isTrackToken', () => {
  it('accepts every mono input on the device', () => {
    expect(isTrackToken('0', 8)).toBe(true);
    expect(isTrackToken('7', 8)).toBe(true);
  });

  it('accepts adjacent stereo pairs at any parity, inside the device', () => {
    expect(isTrackToken('0-1', 8)).toBe(true);
    expect(isTrackToken('1-2', 8)).toBe(true);
    expect(isTrackToken('6-7', 8)).toBe(true);
  });

  it('refuses inputs past the device, non adjacent pairs, reversed pairs and junk', () => {
    expect(isTrackToken('8', 8)).toBe(false);
    expect(isTrackToken('7-8', 8)).toBe(false);
    expect(isTrackToken('0-2', 8)).toBe(false);
    expect(isTrackToken('1-0', 8)).toBe(false);
    expect(isTrackToken('01', 8)).toBe(false);
    expect(isTrackToken('-1', 8)).toBe(false);
    expect(isTrackToken('a', 8)).toBe(false);
    expect(isTrackToken('', 8)).toBe(false);
    expect(isTrackToken('0', 0)).toBe(false);
  });
});

describe('trackWidth', () => {
  it('is stereo for a pair token and mono otherwise', () => {
    expect(trackWidth('2-3')).toBe('stereo');
    expect(trackWidth('2')).toBe('mono');
  });
});

describe('flipTrack: mono to stereo', () => {
  it('pairs an odd mono input with the next one, keeping a custom name and the row position', () => {
    const tracks = [track('4'), track('0', 'Kick'), track('6')];
    const result = flipTrack(tracks, key(tracks[1]), DANTE.channels);
    expect(result).toEqual({ ok: true, tracks: [track('4'), track('0-1', 'Kick'), track('6')] });
  });

  it('pairs at any parity, e.g. Ch 2 with Ch 3', () => {
    const tracks = [track('1')];
    expect(flipTrack(tracks, key(tracks[0]), DANTE.channels)).toEqual({ ok: true, tracks: [track('1-2')] });
  });

  it('turns a default mono name into the stereo default name', () => {
    const result = flipTrack([track('2')], key(track('2')), DANTE.channels);
    expect(result.ok && result.tracks[0].label).toBe(defaultTrackName('2-3'));
  });

  it('blocks the device\'s last input, and canFlip says so', () => {
    const tracks = [track('7')];
    expect(flipTrack(tracks, key(tracks[0]), DANTE.channels)).toEqual({ ok: false, error: FLIP_LAST_INPUT_ERROR });
    expect(canFlip(tracks, key(tracks[0]), DANTE.channels)).toBe(false);
    expect(flipBlocker(tracks, key(tracks[0]), DANTE.channels)).toBe(FLIP_LAST_INPUT_ERROR);
  });

  it('refuses mono to stereo on an unplugged device with the reconnect step, not the last input reason', () => {
    const tracks = [track('2')];
    expect(flipTrack(tracks, key(tracks[0]), DEVICE_GONE_INPUTS)).toEqual({ ok: false, error: FLIP_DEVICE_GONE_ERROR });
  });

  it('still flips stereo to mono on an unplugged device, keeping one track on the left input', () => {
    const tracks = [track('2-3')];
    const result = flipTrack(tracks, key(tracks[0]), DEVICE_GONE_INPUTS);
    expect(result.ok && result.tracks.map((t) => t.channels)).toEqual(['2']);
  });

  it('merges a mono track on the next input into the flipped track', () => {
    const tracks = [track('0', 'Kick'), track('5'), track('1', 'Snare')];
    const result = flipTrack(tracks, key(tracks[0]), DANTE.channels);
    expect(result).toEqual({ ok: true, tracks: [track('0-1', 'Kick'), track('5')] });
  });

  it('merges with a default name becoming the stereo default', () => {
    const tracks = [track('2'), track('3', 'Keys R')];
    const result = flipTrack(tracks, key(tracks[0]), DANTE.channels);
    expect(result).toEqual({ ok: true, tracks: [track('2-3')] });
  });

  it('blocks when the next input is the left side of a stereo track, naming that track\'s first channel', () => {
    const tracks = [track('1'), track('2-3', 'Keys')];
    const result = flipTrack(tracks, key(tracks[0]), DANTE.channels);
    expect(result).toEqual({ ok: false, error: flipStereoBlockedError('2') });
    expect(canFlip(tracks, key(tracks[0]), DANTE.channels)).toBe(false);
    expect(flipStereoBlockedError('2')).toContain(defaultTrackName('2'));
  });

  it('only looks at tracks on the same device', () => {
    const tracks = [track('0'), track('1', 'Other', X32)];
    expect(flipTrack(tracks, key(tracks[0]), DANTE.channels)).toEqual({ ok: true, tracks: [track('0-1'), track('1', 'Other', X32)] });
  });
});

describe('flipTrack: stereo to mono (keeps one track, frees the right input)', () => {
  it('keeps the track on the left input with its position and name, and adds no track', () => {
    const tracks = [track('0'), track('2-3', 'Keys'), track('6')];
    const result = flipTrack(tracks, key(tracks[1]), DANTE.channels);
    expect(result).toEqual({ ok: true, tracks: [track('0'), track('2', 'Keys'), track('6')] });
    if (!result.ok) throw new Error('flip refused');
    expect(result.tracks).toHaveLength(tracks.length);
  });

  it('frees the right input so the add picker offers it again', () => {
    const tracks = [track('2-3', 'Keys')];
    expect(freeMonoInputs(tracks, String(DANTE.index), DANTE.channels)).not.toContain(3);
    const result = flipTrack(tracks, key(tracks[0]), DANTE.channels);
    if (!result.ok) throw new Error('flip refused');
    expect(freeMonoInputs(result.tracks, String(DANTE.index), DANTE.channels)).toContain(3);
  });

  it('turns a default stereo name into the left mono default', () => {
    const result = flipTrack([track('1-2')], key(track('1-2')), DANTE.channels);
    expect(result).toEqual({ ok: true, tracks: [track('1')] });
  });

  it('a flip to mono then back is the original stereo track', () => {
    const start = [track('4-5')];
    const mono = flipTrack(start, key(start[0]), DANTE.channels);
    if (!mono.ok) throw new Error('flip refused');
    const back = flipTrack(mono.tracks, key(mono.tracks[0]), DANTE.channels);
    expect(back).toEqual({ ok: true, tracks: start });
  });

  it('can always go mono, and the flip blocker is null when it can flip', () => {
    expect(canFlip([track('6-7')], key(track('6-7')), DANTE.channels)).toBe(true);
    expect(flipBlocker([track('0')], key(track('0')), DANTE.channels)).toBeNull();
  });
});

describe('flipTrack: unknown track', () => {
  it('refuses a key no track has', () => {
    expect(flipTrack([track('0')], 'nope', DANTE.channels)).toEqual({ ok: false, error: FLIP_TRACK_GONE_ERROR });
  });
});

describe('toRigTracks / toArmedInputs', () => {
  it('maps to the device by name shape and to the exact IPC payload shape', () => {
    const t = track('0-1', 'Keys');
    expect(toRigTracks([t])).toEqual([{ deviceName: DANTE.name, channels: '0-1', label: 'Keys' }]);
    expect(toArmedInputs([t])).toEqual([{ device: '4', channels: '0-1', label: 'Keys' }]);
    expect(Object.keys(toArmedInputs([t])[0]).sort()).toEqual(['channels', 'device', 'label']);
  });
});

describe('resolveRigTracks', () => {
  const rig = (deviceName: string, channels: string, label = 'x') => ({ deviceName, channels, label });

  it('resolves devices by name onto today\'s indexes, keeping names, widths and order', () => {
    const replugged = { ...DANTE, index: 11 };
    const result = resolveRigTracks([rig(DANTE.name, '2-3', 'Keys'), rig(X32.name, '0', 'Kick'), rig(DANTE.name, '0', 'Vox')], [X32, replugged]);
    expect(result).toEqual({
      tracks: [
        { device: '11', deviceName: DANTE.name, channels: '2-3', label: 'Keys' },
        { device: '3', deviceName: X32.name, channels: '0', label: 'Kick' },
        { device: '11', deviceName: DANTE.name, channels: '0', label: 'Vox' },
      ],
      skipped: 0,
      missingDevices: [],
      shortDevices: [],
    });
  });

  it('skips tracks on a missing device and names each missing device once', () => {
    const result = resolveRigTracks([rig(DANTE.name, '0'), rig('Gone', '0'), rig('Gone', '1'), rig('Also gone', '0')], [DANTE]);
    expect(result.tracks).toHaveLength(1);
    expect(result).toMatchObject({ skipped: 3, missingDevices: ['Gone', 'Also gone'], shortDevices: [] });
  });

  it('skips tracks past a smaller device\'s inputs', () => {
    const small = { ...DANTE, channels: 2 };
    const result = resolveRigTracks([rig(DANTE.name, '0-1'), rig(DANTE.name, '2'), rig(DANTE.name, '1-2')], [small]);
    expect(result.tracks.map((t) => t.channels)).toEqual(['0-1']);
    expect(result).toMatchObject({ skipped: 2, missingDevices: [], shortDevices: [DANTE.name] });
  });

  it('ignores output only devices with the same name', () => {
    const result = resolveRigTracks([rig(SPEAKERS.name, '0')], [SPEAKERS]);
    expect(result).toMatchObject({ skipped: 1, missingDevices: [SPEAKERS.name] });
  });

  it('resolves the system default input (empty name) as a one input device', () => {
    const result = resolveRigTracks([rig('', '0', 'Room'), rig('', '1')], []);
    expect(result.tracks).toEqual([{ device: '', deviceName: '', channels: '0', label: 'Room' }]);
    expect(result).toMatchObject({ skipped: 1, shortDevices: [''] });
  });

  it('skips a saved track that overlaps one already restored, and cleans saved names', () => {
    const result = resolveRigTracks([rig(DANTE.name, '0-1', '  Keys  '), rig(DANTE.name, '1'), rig(DANTE.name, '2', '')], [DANTE]);
    expect(result.tracks.map((t) => [t.channels, t.label])).toEqual([['0-1', 'Keys'], ['2', defaultTrackName('2')]]);
    expect(result.skipped).toBe(1);
  });
});

describe('restoreNotice', () => {
  const none = { tracks: [], skipped: 0, missingDevices: [], shortDevices: [] };

  it('is null when every track came back', () => {
    expect(restoreNotice(none, 4, 'recall')).toBeNull();
  });

  it('counts what came back and names the missing devices', () => {
    const notice = restoreNotice({ ...none, tracks: [track('0')], skipped: 3, missingDevices: [DANTE.name] }, 4, 'recall');
    expect(notice).toContain('1');
    expect(notice).toContain('4');
    expect(notice).toContain(DANTE.name);
    const two = restoreNotice({ ...none, skipped: 2, missingDevices: [DANTE.name, X32.name] }, 2, 'restore');
    expect(two).toContain(DANTE.name);
    expect(two).toContain(X32.name);
    const three = restoreNotice({ ...none, skipped: 3, missingDevices: ['A', 'B', 'C'] }, 3, 'recall');
    expect(three).toMatch(/A.*B.*C/);
  });

  it('names a present but smaller device, alone or with missing ones', () => {
    const short = restoreNotice({ ...none, skipped: 1, shortDevices: [DANTE.name] }, 2, 'recall');
    expect(short).toContain(DANTE.name);
    const both = restoreNotice({ ...none, skipped: 2, missingDevices: [X32.name], shortDevices: [DANTE.name] }, 3, 'recall');
    expect(both).toContain(DANTE.name);
    expect(both).toContain(X32.name);
  });

  it('words recall and launch restore differently, and has no dashes', () => {
    const result = { ...none, skipped: 1, missingDevices: [DANTE.name] };
    const recall = restoreNotice(result, 1, 'recall');
    const restore = restoreNotice(result, 1, 'restore');
    expect(recall).not.toBe(restore);
    for (const s of [recall, restore]) expect(s).not.toMatch(/[-–—]/);
  });

  it('still counts tracks skipped for overlap alone', () => {
    expect(restoreNotice({ ...none, tracks: [track('0')], skipped: 1 }, 2, 'restore')).toContain('2');
  });

  it('names the system default input in words', () => {
    const notice = restoreNotice({ ...none, skipped: 1, shortDevices: [''] }, 2, 'restore');
    expect(notice).toContain(secondaryDeviceLabel(''));
  });
});

describe('freeMonoInputs / addTrack / addAllTracks', () => {
  it('lists the inputs no track on the device uses', () => {
    const tracks = [track('0'), track('2-3'), track('5', 'x', X32)];
    expect(freeMonoInputs(tracks, '4', DANTE.channels)).toEqual([1, 4, 5, 6, 7]);
  });

  it('adds a free mono input with its default name and device name', () => {
    expect(addTrack([], { device: '4', deviceName: DANTE.name, channels: '1' }, DANTE.channels)).toEqual({ ok: true, tracks: [track('1')] });
  });

  it('refuses an input that overlaps a track (a mono Ch 1 and a stereo Ch 1+2 overlap)', () => {
    expect(addTrack([track('0-1')], { device: '4', deviceName: DANTE.name, channels: '0' }, DANTE.channels))
      .toEqual({ ok: false, error: ARM_OVERLAP_ERROR });
    expect(addTrack([track('1')], { device: '4', deviceName: DANTE.name, channels: '0-1' }, DANTE.channels))
      .toEqual({ ok: false, error: ARM_OVERLAP_ERROR });
  });

  it('is a no op for the exact track already in the list', () => {
    expect(addTrack([track('3')], { device: '4', deviceName: DANTE.name, channels: '3' }, DANTE.channels)).toEqual({ ok: true, tracks: [track('3')] });
  });

  it('refuses an input the device does not have', () => {
    expect(addTrack([], { device: '4', deviceName: DANTE.name, channels: '8' }, DANTE.channels)).toEqual({ ok: false, error: ARM_INPUT_MISSING_ERROR });
  });

  it('adds every free input as a mono track, after the existing ones', () => {
    const tracks = addAllTracks([track('2-3', 'Keys')], '4', DANTE.name, DANTE.channels);
    expect(tracks.map((t) => t.channels)).toEqual(['2-3', '0', '1', '4', '5', '6', '7']);
    expect(tracks.every((t) => t.deviceName === DANTE.name)).toBe(true);
  });

  it('keeps the error constants distinct and short enough to read', () => {
    expect(new Set([ARM_OVERLAP_ERROR, ARM_INPUT_MISSING_ERROR, ARM_LIMIT_ERROR]).size).toBe(3);
    expect(MAX_TRACK_NAME_LENGTH).toBeGreaterThan(0);
  });
});

describe('addTrackPicker', () => {
  it('defaults to the first device with inputs and its first free mono input', () => {
    const picker = addTrackPicker([SPEAKERS, DANTE, X32], [track('0'), track('1-2')], '', null);
    expect(picker.device).toBe('4');
    expect(picker.deviceName).toBe(DANTE.name);
    expect(picker.deviceOptions.map((o) => o.value)).toEqual(['4', '3']);
    expect(picker.channelOptions.map((o) => o.value)).toEqual(['3', '4', '5', '6', '7']);
    expect(picker.channels).toBe('3');
    expect(picker.inputs).toBe(DANTE.channels);
  });

  it('offers mono inputs only, labelled with their default track name', () => {
    const picker = addTrackPicker([DANTE], [], '4', null);
    expect(picker.channelOptions.every((o) => !o.value.includes('-'))).toBe(true);
    expect(picker.channelOptions[0].label).toBe(defaultTrackName('0'));
  });

  it('keeps a valid free choice and drops a taken one', () => {
    expect(addTrackPicker([DANTE, X32], [], '3', '5')).toMatchObject({ device: '3', channels: '5' });
    expect(addTrackPicker([DANTE], [track('5')], '4', '5').channels).toBe('0');
  });

  describe('device order', () => {
    const IPHONE = { index: 0, name: "Pat's iPhone Microphone", channels: 1, default_sr: 48000 };
    const BLACKHOLE = { index: 1, name: 'BlackHole 2ch', channels: 2, default_sr: 48000 };
    const MACBOOK = { index: 2, name: 'MacBook Pro Microphone', channels: 1, default_sr: 48000 };
    const LIST = [IPHONE, BLACKHOLE, MACBOOK, X32];

    it('puts the built in MacBook microphone first and selects it with no tracks', () => {
      const picker = addTrackPicker(LIST, [], '', null);
      expect(picker.deviceOptions.map((o) => o.label)).toEqual([MACBOOK.name, IPHONE.name, BLACKHOLE.name, X32.name]);
      expect(picker.device).toBe(String(MACBOOK.index));
    });

    it('recognizes the older Built-in Microphone name too', () => {
      const BUILT_IN = { ...MACBOOK, name: 'Built-in Microphone' };
      expect(addTrackPicker([IPHONE, BUILT_IN], [], '', null).device).toBe(String(BUILT_IN.index));
    });

    it('puts the last used device (the newest track) first, ahead of the MacBook mic', () => {
      const picker = addTrackPicker(LIST, [track('0', 'Ch 1', IPHONE), track('0', 'Ch 1', X32)], '', null);
      expect(picker.deviceOptions.map((o) => o.label)).toEqual([X32.name, MACBOOK.name, IPHONE.name, BLACKHOLE.name]);
      expect(picker.device).toBe(String(X32.index));
    });

    it('keeps the device order when no MacBook mic or track device is present', () => {
      expect(addTrackPicker([DANTE, X32], [], '', null).deviceOptions.map((o) => o.value)).toEqual(['4', '3']);
    });

    it('ignores a last used device that is no longer connected', () => {
      const picker = addTrackPicker([IPHONE, MACBOOK], [track('0')], '', null);
      expect(picker.device).toBe(String(MACBOOK.index));
    });
  });

  it('has nothing to offer on a full device or with no devices', () => {
    const full = addAllTracks([], '4', DANTE.name, DANTE.channels);
    expect(addTrackPicker([DANTE], full, '4', null)).toMatchObject({ channelOptions: [], channels: '' });
    expect(addTrackPicker([], [], '', null)).toEqual({ deviceOptions: [], device: '', deviceName: '', inputs: 0, channelOptions: [], channels: '' });
  });
});

describe('trackDeviceInputs', () => {
  it('counts the inputs of the connected device the track names by index', () => {
    expect(trackDeviceInputs([DANTE, X32], String(X32.index))).toBe(X32.channels);
  });

  it('counts one input for the system default input, which records mono', () => {
    expect(trackDeviceInputs([DANTE], '')).toBe(1);
    expect(trackDeviceInputs([DANTE], undefined)).toBe(1);
  });

  it('counts no inputs for a device that is gone', () => {
    expect(trackDeviceInputs([DANTE], '42')).toBe(DEVICE_GONE_INPUTS);
  });
});
