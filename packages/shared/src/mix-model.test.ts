import { describe, expect, it } from 'vitest';
import {
  MIX_MODEL_VERSION,
  MIX_FILENAME,
  MAIN_BUS_ID,
  defaultSessionMix,
  validateSessionMix,
  effectiveTrackMutes,
  dbToGain,
  panGains,
  type SessionMix,
} from './mix-model.js';

const TRACKS = [
  { id: 'kick', kind: 'mono' as const },
  { id: 'keys', kind: 'stereo' as const },
];

function mix(overrides: Partial<SessionMix> = {}): SessionMix {
  return { ...defaultSessionMix(TRACKS), ...overrides };
}

describe('constants', () => {
  it('pins the on-disk contract', () => {
    expect(MIX_MODEL_VERSION).toBe(1);
    expect(MIX_FILENAME).toBe('mix.json');
    expect(MAIN_BUS_ID).toBe('main');
  });
});

describe('defaultSessionMix', () => {
  it('gives every track a unity, centred, unmuted strip feeding main', () => {
    const m = defaultSessionMix(TRACKS);
    expect(m.version).toBe(1);
    expect(m.buses).toEqual([]);
    expect(m.main).toEqual({ gainDb: 0, mute: false, output: [0, 1], inserts: [] });
    expect(m.tracks).toEqual([
      { trackId: 'kick', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
      { trackId: 'keys', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
    ]);
  });
});

describe('validateSessionMix', () => {
  it('accepts the default mix', () => {
    expect(validateSessionMix(mix(), TRACKS)).toEqual([]);
  });

  it('rejects a non-object or wrong version', () => {
    expect(validateSessionMix(null, TRACKS)).toEqual(['mix.json must be an object with "version": 1 — re-save the mix from the Session tab.']);
    expect(validateSessionMix({ ...mix(), version: 2 }, TRACKS)[0]).toMatch(/version/);
  });

  it('rejects missing arrays', () => {
    expect(validateSessionMix({ version: 1 }, TRACKS)).toEqual(['mix.json needs "tracks", "buses" and "main" — re-save the mix from the Session tab.']);
  });

  it('requires one strip per session track', () => {
    const m = mix({ tracks: [mix().tracks[0]] });
    expect(validateSessionMix(m, TRACKS)).toContain('Track "keys" has no mixer strip — add it or re-save the mix.');
    const extra = mix({ tracks: [...mix().tracks, { ...mix().tracks[0], trackId: 'ghost' }] });
    expect(validateSessionMix(extra, TRACKS)).toContain('Mixer strip "ghost" does not match any track in the session — remove it.');
  });

  it('rejects out-of-range gain and pan', () => {
    const [a, b] = mix().tracks;
    const errs = validateSessionMix(mix({ tracks: [{ ...a, gainDb: 99 }, { ...b, pan: 2 }] }), TRACKS);
    expect(errs).toContain('Track "kick" gain 99 dB is outside -144…12 dB — pull the fader into range.');
    expect(errs).toContain('Track "keys" pan 2 is outside -1…1 — re-centre the pan.');
    const nan = validateSessionMix(mix({ tracks: [{ ...a, gainDb: Number.NaN }, b] }), TRACKS);
    expect(nan[0]).toMatch(/gain/);
  });

  it('rejects destinations and sends to unknown or wrong-kind buses', () => {
    const [a, b] = mix().tracks;
    const buses = [
      { id: 'drums', name: 'Drums', kind: 'group' as const, gainDb: 0, mute: false, output: 'main' as const, inserts: [], print: true },
      { id: 'verb', name: 'Verb', kind: 'aux' as const, gainDb: 0, mute: false, output: 'main' as const, inserts: [], print: false },
    ];
    const errs = validateSessionMix(mix({
      buses,
      tracks: [
        { ...a, destination: 'nope' },
        { ...b, destination: 'verb', sends: [{ busId: 'drums', levelDb: 0, timing: 'post' }, { busId: 'zzz', levelDb: 0, timing: 'pre' }] },
      ],
    }), TRACKS);
    expect(errs).toContain('Track "kick" feeds bus "nope", which does not exist — pick Main or a group.');
    expect(errs).toContain('Track "keys" feeds "verb", an aux bus — tracks feed Main or a group; reach an aux with a send.');
    expect(errs).toContain('Track "keys" sends to "drums", a group — sends go to aux buses only.');
    expect(errs).toContain('Track "keys" sends to bus "zzz", which does not exist — remove the send.');
  });

  it('accepts a track feeding a group and sending to an aux', () => {
    const [a, b] = mix().tracks;
    const buses = [
      { id: 'drums', name: 'Drums', kind: 'group' as const, gainDb: -3, mute: false, output: [2, 3], inserts: [], print: true },
      { id: 'verb', name: 'Verb', kind: 'aux' as const, gainDb: 0, mute: false, output: 'main' as const, inserts: [], print: false },
    ];
    const m = mix({ buses, tracks: [{ ...a, destination: 'drums', sends: [{ busId: 'verb', levelDb: -10, timing: 'pre' }] }, b] });
    expect(validateSessionMix(m, TRACKS)).toEqual([]);
  });

  it('rejects a bad send level or timing', () => {
    const [a, b] = mix().tracks;
    const buses = [{ id: 'mon', name: 'Mon', kind: 'aux' as const, gainDb: 0, mute: false, output: [4, 5], inserts: [], print: false }];
    const errs = validateSessionMix(mix({
      buses,
      tracks: [{ ...a, sends: [{ busId: 'mon', levelDb: 50, timing: 'post' }] }, { ...b, sends: [{ busId: 'mon', levelDb: 0, timing: 'sideways' as never }] }],
    }), TRACKS);
    expect(errs).toContain('Track "kick" send to "mon" level 50 dB is outside -144…12 dB.');
    expect(errs).toContain('Track "keys" send to "mon" timing must be "pre" or "post".');
  });

  it('rejects duplicate or reserved bus ids and bad bus fields', () => {
    const bus = { id: 'g', name: 'G', kind: 'group' as const, gainDb: 0, mute: false, output: 'main' as const, inserts: [], print: false };
    const errs = validateSessionMix(mix({
      buses: [bus, bus, { ...bus, id: 'main' }, { ...bus, id: 'x', kind: 'weird' as never }, { ...bus, id: 'y', gainDb: 20 }, { ...bus, id: 'z', output: [-1] }],
    }), TRACKS);
    expect(errs).toContain('Bus id "g" is used twice — rename one of them.');
    expect(errs).toContain('Bus id "main" is reserved for the main mix — rename the bus.');
    expect(errs).toContain('Bus "x" kind must be "group" or "aux".');
    expect(errs).toContain('Bus "y" gain 20 dB is outside -144…12 dB — pull the fader into range.');
    expect(errs).toContain('Bus "z" output must be "main" or a list of 1–2 device channels (0-based).');
  });

  it('validates direct outs and the main output', () => {
    const [a, b] = mix().tracks;
    const errs = validateSessionMix(mix({
      tracks: [{ ...a, directOut: [3] }, { ...b, directOut: [1.5] }],
      main: { gainDb: 0, mute: false, output: [], inserts: [] },
    }), TRACKS);
    expect(errs).toContain('Track "keys" direct out must be 1–2 device channels (0-based).');
    expect(errs).toContain('Main output must be 1–2 device channels (0-based).');
    expect(errs).not.toContain('Track "kick" direct out must be 1–2 device channels (0-based).');
  });

  it('validates inserts', () => {
    const [a, b] = mix().tracks;
    const errs = validateSessionMix(mix({
      tracks: [
        { ...a, inserts: [{ kind: 'au', componentId: 'aufx:dcmp:appl', name: 'Dynamics', bypass: false }] },
        { ...b, inserts: [{ kind: 'au', componentId: 'bad', name: 'X', bypass: false }, { kind: 'vst' as never, componentId: '', name: '', bypass: false }] },
      ],
    }), TRACKS);
    expect(errs).toEqual([
      'Track "keys" insert "X" has an invalid Audio Unit id "bad" — expected type:subtype:manufacturer.',
      'Track "keys" insert 2 kind must be "au".',
    ]);
  });
});

describe('effectiveTrackMutes', () => {
  it('honours mute when nothing is soloed', () => {
    const [a, b] = mix().tracks;
    expect(effectiveTrackMutes([{ ...a, mute: true }, b])).toEqual([true, false]);
  });

  it('solo-in-place silences every unsoloed track, and a soloed muted track stays muted', () => {
    const [a, b] = mix().tracks;
    expect(effectiveTrackMutes([{ ...a, solo: true }, b])).toEqual([false, true]);
    expect(effectiveTrackMutes([{ ...a, solo: true, mute: true }, b])).toEqual([true, true]);
  });
});

describe('dbToGain', () => {
  it('maps dB to linear gain with -inf at the floor', () => {
    expect(dbToGain(0)).toBe(1);
    expect(Math.abs(dbToGain(-6) - 0.501187)).toBeLessThan(1e-6);
    expect(dbToGain(-144)).toBe(0);
    expect(dbToGain(-Infinity)).toBe(0);
  });
});

describe('panGains', () => {
  it('is constant-power: centre is -3 dB each side, hard left/right is full one side', () => {
    const [l, r] = panGains(0);
    expect(Math.abs(l - Math.SQRT1_2)).toBeLessThan(1e-9);
    expect(Math.abs(r - Math.SQRT1_2)).toBeLessThan(1e-9);
    const [hl, hr] = panGains(-1);
    expect(Math.abs(hl - 1)).toBeLessThan(1e-9);
    expect(Math.abs(hr)).toBeLessThan(1e-9);
  });

  it('clamps out-of-range pans', () => {
    expect(panGains(5)).toEqual(panGains(1));
  });
});
