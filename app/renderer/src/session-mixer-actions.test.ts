// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { SessionMixDto } from '../../electron/ipc/api';
import {
  parseMixerAction,
  applyMixerAction,
  runMixerCommand,
  dispatchMixerEvent,
  type MixerCommandTarget,
} from './session-mixer-actions';
import { MIN_GAIN_DB, FADER_FLOOR_DB, SEND_DEFAULT_DB, addBus, addSend } from './session-mixer-state';

function mix(): SessionMixDto {
  return {
    version: 1,
    tracks: [{ trackId: 't1', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null }],
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

function act(m: SessionMixDto, data: Record<string, string>, value = ''): SessionMixDto {
  const action = parseMixerAction(data, value);
  if (!action) throw new Error(`no action for ${JSON.stringify(data)}`);
  return applyMixerAction(m, action);
}

describe('parseMixerAction', () => {
  it('returns null for unknown or incomplete targets', () => {
    expect(parseMixerAction({}, '')).toBeNull();
    expect(parseMixerAction({ action: 'nope' }, '')).toBeNull();
    expect(parseMixerAction({ action: 'track-gain' }, '-6')).toBeNull(); // no track
    expect(parseMixerAction({ action: 'bus-gain' }, '-6')).toBeNull(); // no bus
    expect(parseMixerAction({ action: 'send-level', track: 't1' }, '-6')).toBeNull(); // no bus
    expect(parseMixerAction({ action: 'send-add', track: 't1' }, '')).toBeNull(); // empty pick
    expect(parseMixerAction({ action: 'track-gain', track: 't1' }, 'abc')).toBeNull();
    expect(parseMixerAction({ action: 'track-gain', track: 't1' }, '  ')).toBeNull();
    expect(parseMixerAction({ action: 'track-pan', track: 't1' }, 'x')).toBeNull();
    expect(parseMixerAction({ action: 'track-warp', track: 't1' }, '')).toBeNull();
    expect(parseMixerAction({ action: 'send-level', track: 't1', bus: 'a' }, 'x')).toBeNull();
    expect(parseMixerAction({ action: 'send-warp', track: 't1', bus: 'a' }, '')).toBeNull();
    expect(parseMixerAction({ action: 'bus-gain', bus: 'a' }, 'x')).toBeNull();
    expect(parseMixerAction({ action: 'bus-warp', bus: 'a' }, '')).toBeNull();
    expect(parseMixerAction({ action: 'main-gain' }, 'x')).toBeNull();
  });
});

describe('applyMixerAction — tracks', () => {
  it('fader, pan, destination and direct out', () => {
    let m = act(mix(), { action: 'track-gain', track: 't1' }, '-6');
    expect(m.tracks[0].gainDb).toBe(-6);
    m = act(m, { action: 'track-gain', track: 't1' }, String(FADER_FLOOR_DB));
    expect(m.tracks[0].gainDb).toBe(MIN_GAIN_DB);
    m = act(m, { action: 'track-pan', track: 't1' }, '-50');
    expect(m.tracks[0].pan).toBeCloseTo(-0.5, 9);
    m = act(addBus(m, 'group'), { action: 'track-dest', track: 't1' }, 'group-1');
    expect(m.tracks[0].destination).toBe('group-1');
    m = act(m, { action: 'track-direct', track: 't1' }, '4-5');
    expect(m.tracks[0].directOut).toEqual([4, 5]);
    m = act(m, { action: 'track-direct', track: 't1' }, '');
    expect(m.tracks[0].directOut).toBeNull();
  });

  it('mute and solo toggle', () => {
    let m = act(mix(), { action: 'track-mute', track: 't1' });
    m = act(m, { action: 'track-solo', track: 't1' });
    expect(m.tracks[0]).toMatchObject({ mute: true, solo: true });
    m = act(act(m, { action: 'track-mute', track: 't1' }), { action: 'track-solo', track: 't1' });
    expect(m.tracks[0]).toMatchObject({ mute: false, solo: false });
  });

  it('toggles on a missing track are no-ops', () => {
    const m = mix();
    expect(act(m, { action: 'track-mute', track: 'nope' })).toBe(m);
  });
});

describe('applyMixerAction — sends', () => {
  it('add, level, timing toggle, remove', () => {
    let m = act(addBus(mix(), 'aux'), { action: 'send-add', track: 't1' }, 'aux-1');
    expect(m.tracks[0].sends).toEqual([{ busId: 'aux-1', levelDb: SEND_DEFAULT_DB, timing: 'post' }]);
    m = act(m, { action: 'send-level', track: 't1', bus: 'aux-1' }, '-3');
    m = act(m, { action: 'send-timing', track: 't1', bus: 'aux-1' });
    expect(m.tracks[0].sends[0]).toEqual({ busId: 'aux-1', levelDb: -3, timing: 'pre' });
    m = act(m, { action: 'send-timing', track: 't1', bus: 'aux-1' });
    expect(m.tracks[0].sends[0].timing).toBe('post');
    m = act(m, { action: 'send-remove', track: 't1', bus: 'aux-1' });
    expect(m.tracks[0].sends).toEqual([]);
  });

  it('a timing toggle for a missing send is a no-op', () => {
    const m = addSend(addBus(mix(), 'aux'), 't1', 'aux-1');
    expect(act(m, { action: 'send-timing', track: 't1', bus: 'aux-9' })).toBe(m);
  });
});

describe('applyMixerAction — buses and main', () => {
  it('add, rename, fader, mute, output, print, remove', () => {
    let m = act(mix(), { action: 'bus-add', kind: 'group' });
    m = act(m, { action: 'bus-add', kind: 'aux' });
    expect(m.buses.map((b) => b.id)).toEqual(['group-1', 'aux-1']);
    m = act(m, { action: 'bus-name', bus: 'group-1' }, 'Drums');
    m = act(m, { action: 'bus-gain', bus: 'group-1' }, '-4');
    m = act(m, { action: 'bus-mute', bus: 'group-1' });
    m = act(m, { action: 'bus-output', bus: 'group-1' }, '6-7');
    m = act(m, { action: 'bus-print', bus: 'group-1' });
    expect(m.buses[0]).toMatchObject({ name: 'Drums', gainDb: -4, mute: true, output: [6, 7], print: true });
    m = act(m, { action: 'bus-output', bus: 'group-1' }, 'main');
    expect(m.buses[0].output).toBe('main');
    m = act(m, { action: 'bus-remove', bus: 'group-1' });
    expect(m.buses.map((b) => b.id)).toEqual(['aux-1']);
  });

  it('an unknown bus kind or bus toggle is a no-op', () => {
    expect(parseMixerAction({ action: 'bus-add', kind: 'vca' }, '')).toBeNull();
    const m = mix();
    expect(act(m, { action: 'bus-mute', bus: 'x' })).toBe(m);
    expect(act(m, { action: 'bus-print', bus: 'x' })).toBe(m);
  });

  it('an unparseable bus output leaves it alone', () => {
    const m = addBus(mix(), 'aux');
    expect(act(m, { action: 'bus-output', bus: 'aux-1' }, 'junk').buses[0].output).toBe('main');
  });

  it('main fader, mute and output', () => {
    let m = act(mix(), { action: 'main-gain' }, '-2');
    m = act(m, { action: 'main-mute' });
    m = act(m, { action: 'main-output' }, '2-3');
    expect(m.main).toMatchObject({ gainDb: -2, mute: true, output: [2, 3] });
    expect(act(m, { action: 'main-output' }, '').main.output).toEqual([2, 3]); // main always has an output
  });
});

describe('runMixerCommand', () => {
  function target(): MixerCommandTarget & Record<string, ReturnType<typeof vi.fn>> {
    return {
      enable: vi.fn(async () => {}),
      disable: vi.fn(async () => {}),
      bounce: vi.fn(async () => {}),
      cancelBounce: vi.fn(async () => {}),
      revealBounce: vi.fn(async () => {}),
    };
  }

  it('dispatches each command to the store', () => {
    const t = target();
    for (const cmd of ['enable', 'disable', 'bounce', 'cancel-bounce', 'reveal-bounce']) {
      expect(runMixerCommand(cmd, t)).toBe(true);
    }
    for (const fn of ['enable', 'disable', 'bounce', 'cancelBounce', 'revealBounce']) {
      expect(t[fn]).toHaveBeenCalledTimes(1);
    }
  });

  it('ignores an unknown command', () => {
    expect(runMixerCommand('explode', target())).toBe(false);
  });

  it('toggle-collapse folds the panel', () => {
    const t = { ...target(), toggleCollapsed: vi.fn() };
    expect(runMixerCommand('toggle-collapse', t)).toBe(true);
    expect(t.toggleCollapsed).toHaveBeenCalledTimes(1);
  });
});

describe('dispatchMixerEvent', () => {
  function store(m: SessionMixDto) {
    const t = {
      enable: vi.fn(async () => {}),
      disable: vi.fn(async () => {}),
      bounce: vi.fn(async () => {}),
      cancelBounce: vi.fn(async () => {}),
      revealBounce: vi.fn(async () => {}),
      toggleCollapsed: vi.fn(),
      current: m,
      edit(fn: (x: SessionMixDto) => SessionMixDto) { this.current = fn(this.current); },
    };
    return t;
  }

  it('applies a data-action edit through the store', () => {
    const s = store(mix());
    expect(dispatchMixerEvent({ action: 'track-gain', track: 't1' }, '-9', s)).toBe(true);
    expect(s.current.tracks[0].gainDb).toBe(-9);
  });

  it('runs a data-command', () => {
    const s = store(mix());
    expect(dispatchMixerEvent({ command: 'bounce' }, '', s)).toBe(true);
    expect(s.bounce).toHaveBeenCalled();
  });

  it('ignores elements with neither', () => {
    const s = store(mix());
    expect(dispatchMixerEvent({}, '', s)).toBe(false);
    expect(dispatchMixerEvent({ action: 'track-gain' }, '-9', s)).toBe(false);
  });
});
