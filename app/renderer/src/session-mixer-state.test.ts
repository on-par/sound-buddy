// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import type { SessionMixDto } from '../../electron/ipc/api';
import {
  MIN_GAIN_DB,
  FADER_FLOOR_DB,
  SEND_DEFAULT_DB,
  updateTrack,
  addSend,
  updateSend,
  removeSend,
  addBus,
  removeBus,
  updateBus,
  updateMain,
  clampGainDb,
  clampPan,
  formatDb,
  formatPan,
  faderValue,
  dbFromFader,
  channelsToValue,
  valueToChannels,
  outputOptions,
  destinationOptions,
  sendTargets,
  stripViews,
  trackIdAt,
  anySolo,
  meterPercent,
} from './session-mixer-state';

function mix(): SessionMixDto {
  return {
    version: 1,
    tracks: [
      { trackId: 't1', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
      { trackId: 't2', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
    ],
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

describe('track edits', () => {
  it('updateTrack patches one strip and leaves the input untouched', () => {
    const before = mix();
    const after = updateTrack(before, 't2', { gainDb: -6, mute: true });
    expect(after.tracks[1]).toMatchObject({ gainDb: -6, mute: true });
    expect(after.tracks[0]).toBe(before.tracks[0]);
    expect(before.tracks[1].gainDb).toBe(0);
  });

  it('updateTrack clamps gain and pan into the model range', () => {
    const after = updateTrack(mix(), 't1', { gainDb: 40, pan: -3 });
    expect(after.tracks[0]).toMatchObject({ gainDb: 12, pan: -1 });
  });

  it('an unknown track is a no-op', () => {
    const before = mix();
    expect(updateTrack(before, 'nope', { gainDb: -6 })).toBe(before);
  });
});

describe('sends', () => {
  it('addSend adds one post-fader send per aux, never a duplicate', () => {
    const withAux = addBus(mix(), 'aux');
    const busId = withAux.buses[0].id;
    const once = addSend(withAux, 't1', busId);
    expect(once.tracks[0].sends).toEqual([{ busId, levelDb: SEND_DEFAULT_DB, timing: 'post' }]);
    expect(addSend(once, 't1', busId)).toBe(once);
  });

  it('updateSend changes level and timing; removeSend drops it', () => {
    const withAux = addBus(mix(), 'aux');
    const busId = withAux.buses[0].id;
    const sent = addSend(withAux, 't1', busId);
    const pre = updateSend(sent, 't1', busId, { timing: 'pre', levelDb: 99 });
    expect(pre.tracks[0].sends[0]).toEqual({ busId, levelDb: 12, timing: 'pre' });
    expect(removeSend(pre, 't1', busId).tracks[0].sends).toEqual([]);
  });
});

describe('buses', () => {
  it('addBus names and ids buses uniquely per kind', () => {
    const m = addBus(addBus(addBus(mix(), 'group'), 'group'), 'aux');
    expect(m.buses.map((b) => [b.id, b.name, b.kind])).toEqual([
      ['group-1', 'Group 1', 'group'],
      ['group-2', 'Group 2', 'group'],
      ['aux-1', 'Aux 1', 'aux'],
    ]);
    expect(m.buses[0]).toMatchObject({ gainDb: 0, mute: false, output: 'main', inserts: [], print: false });
  });

  it('addBus skips an id still taken after a removal', () => {
    const m = addBus(addBus(mix(), 'group'), 'group');
    const removed = removeBus(m, 'group-1');
    expect(addBus(removed, 'group').buses.map((b) => b.id)).toEqual(['group-2', 'group-3']);
  });

  it('removeBus returns its tracks to main and drops sends to it', () => {
    let m = addBus(addBus(mix(), 'group'), 'aux');
    m = updateTrack(m, 't1', { destination: 'group-1' });
    m = addSend(m, 't2', 'aux-1');
    expect(removeBus(m, 'group-1').tracks[0].destination).toBe('main');
    expect(removeBus(m, 'aux-1').tracks[1].sends).toEqual([]);
  });

  it('updateBus renames, routes, prints and clamps', () => {
    const m = updateBus(addBus(mix(), 'group'), 'group-1', { name: '  Drums ', output: [4, 5], print: true, gainDb: -200 });
    expect(m.buses[0]).toMatchObject({ name: 'Drums', output: [4, 5], print: true, gainDb: MIN_GAIN_DB });
  });

  it('a blank rename keeps the old name', () => {
    const m = updateBus(addBus(mix(), 'aux'), 'aux-1', { name: '   ' });
    expect(m.buses[0].name).toBe('Aux 1');
  });

  it('updateMain patches the main bus', () => {
    expect(updateMain(mix(), { gainDb: -3, mute: true, output: [2, 3] }).main).toEqual({ gainDb: -3, mute: true, output: [2, 3], inserts: [] });
  });
});

describe('fader and display maths', () => {
  it('clamps', () => {
    expect(clampGainDb(Number.NaN)).toBe(MIN_GAIN_DB);
    expect(clampGainDb(-3)).toBe(-3);
    expect(clampPan(Number.NaN)).toBe(0);
    expect(clampPan(2)).toBe(1);
  });

  it('formats dB with the silence floor as -∞', () => {
    expect(formatDb(MIN_GAIN_DB)).toBe('-∞');
    expect(formatDb(0)).toBe('0.0');
    expect(formatDb(3)).toBe('+3.0');
    expect(formatDb(-6.25)).toBe('-6.3');
  });

  it('formats pan as C / Lnn / Rnn', () => {
    expect(formatPan(0)).toBe('C');
    expect(formatPan(0.001)).toBe('C');
    expect(formatPan(-0.5)).toBe('L50');
    expect(formatPan(1)).toBe('R100');
  });

  it('the fader bottom is silence and round-trips above it', () => {
    expect(faderValue(MIN_GAIN_DB)).toBe(FADER_FLOOR_DB);
    expect(dbFromFader(FADER_FLOOR_DB)).toBe(MIN_GAIN_DB);
    expect(dbFromFader(-12)).toBe(-12);
    expect(faderValue(-12)).toBe(-12);
  });
});

describe('meterPercent', () => {
  it('maps -60…0 dBFS onto 0…100 and clamps', () => {
    expect(meterPercent(0)).toBe(100);
    expect(meterPercent(-30)).toBe(50);
    expect(meterPercent(-90)).toBe(0);
    expect(meterPercent(6)).toBe(100);
    expect(meterPercent(undefined)).toBe(0);
  });
});

describe('output options', () => {
  it('encodes channel lists as select values', () => {
    expect(channelsToValue([0, 1])).toBe('0-1');
    expect(channelsToValue([5])).toBe('5');
    expect(channelsToValue(null)).toBe('');
    expect(channelsToValue('main')).toBe('main');
    expect(valueToChannels('0-1')).toEqual([0, 1]);
    expect(valueToChannels('5')).toEqual([5]);
    expect(valueToChannels('')).toBeNull();
    expect(valueToChannels('x')).toBeNull();
  });

  it('lists stereo pairs then mono channels for the device, 1-based labels', () => {
    expect(outputOptions(4, { main: true })).toEqual([
      { value: 'main', label: 'Main' },
      { value: '0-1', label: '1-2' },
      { value: '2-3', label: '3-4' },
      { value: '0', label: '1' },
      { value: '1', label: '2' },
      { value: '2', label: '3' },
      { value: '3', label: '4' },
    ]);
    expect(outputOptions(0, { none: true })[0]).toEqual({ value: '', label: 'Off' });
    // An unknown device still offers a stereo pair.
    expect(outputOptions(0, {}).map((o) => o.value)).toEqual(['0-1', '0', '1']);
  });

  it('keeps a saved channel the current device lacks, so it is not silently lost', () => {
    expect(outputOptions(2, {}, [8, 9]).at(-1)).toEqual({ value: '8-9', label: '9-10 (not on this device)' });
  });

  it('destination options are Main and the groups only', () => {
    const m = addBus(addBus(mix(), 'group'), 'aux');
    expect(destinationOptions(m)).toEqual([{ value: 'main', label: 'Main' }, { value: 'group-1', label: 'Group 1' }]);
  });

  it('send targets are auxes the strip does not already feed', () => {
    let m = addBus(addBus(addBus(mix(), 'aux'), 'aux'), 'group');
    m = addSend(m, 't1', 'aux-1');
    expect(sendTargets(m, m.tracks[0]).map((b) => b.id)).toEqual(['aux-2']);
  });
});

describe('strip views', () => {
  it('pairs strips with manifest labels by track id (t<N> for old manifests)', () => {
    const views = stripViews(mix(), {
      tracks: [{ id: 't1', label: 'Kick', kind: 'mono' }, { label: '', file: 'stems/02-oh.wav', kind: 'stereo' }],
    });
    expect(views.map((v) => [v.strip.trackId, v.label, v.stereo])).toEqual([['t1', 'Kick', false], ['t2', '02-oh', true]]);
  });

  it('falls back to the track id when there is nothing else', () => {
    expect(stripViews(mix(), { tracks: [{ kind: 'mono' }] })[0].label).toBe('t1');
    expect(trackIdAt({ kind: 'mono' }, 4)).toBe('t5');
  });

  it('anySolo', () => {
    expect(anySolo(mix())).toBe(false);
    expect(anySolo(updateTrack(mix(), 't1', { solo: true }))).toBe(true);
  });
});
