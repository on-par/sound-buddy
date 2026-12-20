// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  addInsert,
  busOwner,
  groupPlugins,
  insertsOf,
  mixHasInserts,
  moveInsert,
  parseInsertOwner,
  removeInsert,
  toggleInsertBypass,
  trackOwner,
  MAIN_OWNER,
} from './session-mixer-inserts';
import type { MixInsertDto, MixPluginDto, SessionMixDto } from '../../electron/ipc/api';

const COMP: MixInsertDto = { kind: 'au', componentId: 'aufx:dcmp:appl', name: 'AUDynamicsProcessor', bypass: false };
const DELAY: MixInsertDto = { kind: 'au', componentId: 'aufx:dely:appl', name: 'AUDelay', bypass: false };
const VERB: MixInsertDto = { kind: 'au', componentId: 'aufx:rvb2:appl', name: 'AUReverb2', bypass: false };

function mix(): SessionMixDto {
  return {
    version: 1,
    tracks: [
      { trackId: 't1', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
      { trackId: 'kick:in', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
    ],
    buses: [{ id: 'aux-1', name: 'Verb', kind: 'aux', gainDb: 0, mute: false, output: 'main', inserts: [], print: false }],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

describe('insert owners', () => {
  it('round-trips track, bus and main owners, keeping colons in ids', () => {
    expect(parseInsertOwner(trackOwner('kick:in'))).toEqual({ kind: 'track', id: 'kick:in' });
    expect(parseInsertOwner(busOwner('aux-1'))).toEqual({ kind: 'bus', id: 'aux-1' });
    expect(parseInsertOwner(MAIN_OWNER)).toEqual({ kind: 'main' });
  });

  it('rejects anything else', () => {
    expect(parseInsertOwner(undefined)).toBeNull();
    expect(parseInsertOwner('')).toBeNull();
    expect(parseInsertOwner('track:')).toBeNull();
    expect(parseInsertOwner('strip:t1')).toBeNull();
    expect(parseInsertOwner('mainx')).toBeNull();
  });
});

describe('insert edits', () => {
  it('adds an un-bypassed AU insert to a track, a bus and Main without touching the input', () => {
    const before = mix();
    let m = addInsert(before, trackOwner('kick:in'), { componentId: COMP.componentId, name: COMP.name });
    m = addInsert(m, busOwner('aux-1'), { componentId: VERB.componentId, name: VERB.name });
    m = addInsert(m, MAIN_OWNER, { componentId: COMP.componentId, name: COMP.name });
    expect(insertsOf(m, trackOwner('kick:in'))).toEqual([COMP]);
    expect(insertsOf(m, busOwner('aux-1'))).toEqual([VERB]);
    expect(insertsOf(m, MAIN_OWNER)).toEqual([COMP]);
    expect(insertsOf(m, trackOwner('t1'))).toEqual([]);
    expect(before).toEqual(mix());
  });

  it('refuses an id that is not type:subtype:manufacturer, and unknown owners', () => {
    const m = mix();
    expect(addInsert(m, MAIN_OWNER, { componentId: 'not-an-au', name: 'x' })).toBe(m);
    expect(addInsert(m, trackOwner('nope'), { componentId: COMP.componentId, name: COMP.name })).toBe(m);
    expect(addInsert(m, busOwner('nope'), { componentId: COMP.componentId, name: COMP.name })).toBe(m);
    expect(addInsert(m, 'bogus', { componentId: COMP.componentId, name: COMP.name })).toBe(m);
    expect(insertsOf(m, 'bogus')).toEqual([]);
    expect(insertsOf(m, busOwner('nope'))).toEqual([]);
  });

  it('falls back to the component id when the plugin has no name', () => {
    const m = addInsert(mix(), MAIN_OWNER, { componentId: COMP.componentId, name: '  ' });
    expect(insertsOf(m, MAIN_OWNER)[0].name).toBe(COMP.componentId);
  });

  it('toggles bypass, keeping any saved plugin state', () => {
    let m = mix();
    m = { ...m, main: { ...m.main, inserts: [{ ...COMP, state: 'b64' }] } };
    m = toggleInsertBypass(m, MAIN_OWNER, 0);
    expect(insertsOf(m, MAIN_OWNER)).toEqual([{ ...COMP, state: 'b64', bypass: true }]);
    expect(insertsOf(toggleInsertBypass(m, MAIN_OWNER, 0), MAIN_OWNER)[0].bypass).toBe(false);
    expect(toggleInsertBypass(m, MAIN_OWNER, 5)).toBe(m);
  });

  it('moves an insert up or down and ignores a move past either end', () => {
    let m = mix();
    m = { ...m, tracks: [{ ...m.tracks[0], inserts: [COMP, DELAY, VERB] }, m.tracks[1]] };
    const owner = trackOwner('t1');
    expect(insertsOf(moveInsert(m, owner, 2, -1), owner)).toEqual([COMP, VERB, DELAY]);
    expect(insertsOf(moveInsert(m, owner, 0, 1), owner)).toEqual([DELAY, COMP, VERB]);
    expect(moveInsert(m, owner, 0, -1)).toBe(m);
    expect(moveInsert(m, owner, 2, 1)).toBe(m);
    expect(moveInsert(m, owner, 9, -1)).toBe(m);
  });

  it('removes an insert by position', () => {
    let m = mix();
    m = { ...m, buses: [{ ...m.buses[0], inserts: [COMP, VERB] }] };
    expect(insertsOf(removeInsert(m, busOwner('aux-1'), 0), busOwner('aux-1'))).toEqual([VERB]);
    expect(removeInsert(m, busOwner('aux-1'), -1)).toBe(m);
  });

  it('mixHasInserts looks at tracks, buses and Main, bypassed or not', () => {
    const m = mix();
    expect(mixHasInserts(m)).toBe(false);
    expect(mixHasInserts(null)).toBe(false);
    expect(mixHasInserts(addInsert(m, trackOwner('t1'), COMP))).toBe(true);
    expect(mixHasInserts(addInsert(m, busOwner('aux-1'), COMP))).toBe(true);
    expect(mixHasInserts(toggleInsertBypass(addInsert(m, MAIN_OWNER, COMP), MAIN_OWNER, 0))).toBe(true);
  });
});

describe('groupPlugins', () => {
  const plugins: MixPluginDto[] = [
    { componentId: 'aufx:pro1:FabF', name: 'Pro-Q 3', manufacturer: 'FabFilter', hasCustomView: true },
    { componentId: 'aufx:rvb2:appl', name: 'AUReverb2', manufacturer: 'Apple', hasCustomView: false },
    { componentId: 'aufx:dcmp:appl', name: 'AUDynamicsProcessor', manufacturer: 'Apple', hasCustomView: false },
    { componentId: 'aufx:ttl1:Wave', name: 'C4', manufacturer: 'Waves', hasCustomView: true },
    { componentId: 'aufx:abcd:Acme', name: 'Gate', manufacturer: '', hasCustomView: false },
  ];

  it('puts Apple first, then manufacturers A–Z, with plugins sorted by name', () => {
    expect(groupPlugins(plugins, '').map((g) => [g.manufacturer, g.plugins.map((p) => p.name)])).toEqual([
      ['Apple', ['AUDynamicsProcessor', 'AUReverb2']],
      ['FabFilter', ['Pro-Q 3']],
      ['Other', ['Gate']],
      ['Waves', ['C4']],
    ]);
  });

  it('treats an appl manufacturer code as Apple even when the name differs', () => {
    const groups = groupPlugins([{ componentId: 'aumf:xxxx:appl', name: 'AUMatrix', manufacturer: 'Apple Inc.', hasCustomView: false }, plugins[0]], '');
    expect(groups[0].manufacturer).toBe('Apple Inc.');
  });

  it('filters by name or manufacturer, case-insensitively, dropping empty groups', () => {
    expect(groupPlugins(plugins, '  reverb ').map((g) => g.manufacturer)).toEqual(['Apple']);
    expect(groupPlugins(plugins, 'fabfilter').flatMap((g) => g.plugins.map((p) => p.name))).toEqual(['Pro-Q 3']);
    expect(groupPlugins(plugins, 'zzz')).toEqual([]);
  });
});
