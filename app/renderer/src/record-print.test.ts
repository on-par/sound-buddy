// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PRINT_SETUP,
  PRINT_MIXED_DEVICES_ERROR,
  PRINT_NEEDS_TRACKS_ERROR,
  PRINT_OUTPUT_PAIR_COUNT,
  buildPrintMix,
  defaultPrintMix,
  outputPairLabel,
  printBusChoices,
  printMixFitError,
  printStatusLine,
  resolvePrint,
  type PrintSetup,
} from './record-print';
import type { RecordTrack } from './record-tracks';
import type { SessionMixDto } from '../../electron/ipc/api';

const T = (channels: string, deviceName = 'M32 Card', device = '4'): RecordTrack => ({ device, deviceName, channels, label: channels });
const ON: PrintSetup = { ...DEFAULT_PRINT_SETUP, enabled: true };

const LOADED: SessionMixDto = {
  version: 1,
  tracks: [
    { trackId: 't1', gainDb: -3, pan: 0, mute: false, solo: false, destination: 'drums', sends: [], inserts: [], directOut: null },
    { trackId: 't2', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
  ],
  buses: [
    { id: 'drums', name: 'Drums', kind: 'group', gainDb: 0, mute: false, output: 'main', inserts: [], print: false },
    { id: 'verb', name: 'Verb', kind: 'aux', gainDb: 0, mute: false, output: 'main', inserts: [], print: true },
  ],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};

describe('defaultPrintMix', () => {
  it('sends every track to Main at unity, in stream.py track ids', () => {
    const mix = defaultPrintMix(2);
    expect(mix.tracks.map((t) => [t.trackId, t.destination, t.gainDb, t.pan])).toEqual([['t1', 'main', 0, 0], ['t2', 'main', 0, 0]]);
    expect(mix.buses).toEqual([]);
    expect(mix.main.output).toEqual([0, 1]);
  });
});

describe('buildPrintMix', () => {
  it('marks only the chosen buses for print and routes Main to the chosen pair', () => {
    const mix = buildPrintMix({ ...ON, mix: LOADED, printBuses: ['drums'], playOutPair: 30 }, 2);
    expect(mix.buses.map((b) => [b.id, b.print])).toEqual([['drums', true], ['verb', false]]);
    expect(mix.main.output).toEqual([30, 31]);
    expect(LOADED.buses[1].print).toBe(true); // never mutates the loaded mix
  });

  it('keeps the mix Main output when nothing plays out', () => {
    expect(buildPrintMix({ ...ON, mix: { ...LOADED, main: { ...LOADED.main, output: [4, 5] } } }, 2).main.output).toEqual([4, 5]);
    expect(buildPrintMix(ON, 3).tracks).toHaveLength(3);
  });
});

describe('resolvePrint', () => {
  it('is null when Print is off, so the take records exactly as before', () => {
    expect(resolvePrint(DEFAULT_PRINT_SETUP, [T('0')])).toBeNull();
  });

  it('builds the IPC options from the tracks', () => {
    expect(resolvePrint({ ...ON, playOutPair: 0 }, [T('0'), T('2-3')])).toEqual({
      ok: true,
      print: { deviceName: 'M32 Card', mix: buildPrintMix({ ...ON, playOutPair: 0 }, 2), playOut: true },
    });
    expect(resolvePrint(ON, [T('0')])).toMatchObject({ ok: true, print: { playOut: false } });
  });

  it('refuses no tracks, tracks on two interfaces, and a loaded mix for other tracks', () => {
    expect(resolvePrint(ON, [])).toEqual({ ok: false, error: PRINT_NEEDS_TRACKS_ERROR });
    expect(resolvePrint(ON, [T('0'), T('0', 'MacBook Mic', '1')])).toEqual({ ok: false, error: PRINT_MIXED_DEVICES_ERROR });
    expect(resolvePrint({ ...ON, mix: LOADED, mixName: 'sunday.json' }, [T('0')]))
      .toEqual({ ok: false, error: 'sunday.json has 2 track strips but 1 track is armed. Pick a mix saved for these tracks, or use the default mix.' });
  });
});

describe('printMixFitError', () => {
  it('accepts one strip per armed track in t1…tN order', () => {
    expect(printMixFitError(LOADED, 'sunday', 2)).toBeNull();
  });

  it('names the mix and says what to do when it does not fit', () => {
    expect(printMixFitError(LOADED, 'sunday', 1)).toBe('sunday has 2 track strips but 1 track is armed. Pick a mix saved for these tracks, or use the default mix.');
    const renamed = { ...LOADED, tracks: [LOADED.tracks[1], LOADED.tracks[0]] };
    expect(printMixFitError(renamed, null, 2)).toBe('The mix does not list t1, t2 in order. Pick a mix saved for these tracks, or use the default mix.');
  });
});

describe('printBusChoices', () => {
  it('lists the loaded mix buses with whether each prints; none for the default mix', () => {
    expect(printBusChoices({ ...ON, mix: LOADED, printBuses: ['verb'] })).toEqual([
      { id: 'drums', name: 'Drums', checked: false },
      { id: 'verb', name: 'Verb', checked: true },
    ]);
    expect(printBusChoices(ON)).toEqual([]);
  });
});

describe('output pairs and status', () => {
  it('labels pairs 1-based', () => {
    expect(outputPairLabel(0)).toBe('Outputs 1–2');
    expect(outputPairLabel(30)).toBe('Outputs 31–32');
    expect(PRINT_OUTPUT_PAIR_COUNT).toBe(16);
  });

  it('describes the running print: what it prints, latency and trouble', () => {
    expect(printStatusLine({ phase: 'recording', prints: ['main', 'drums'], roundTripMs: 10.54, inputMs: 5, xruns: 0, warning: null }))
      .toBe('Printing Main, drums · 10.5 ms round trip');
    expect(printStatusLine({ phase: 'recording', prints: ['main'], roundTripMs: null, inputMs: 13.75, xruns: 3, warning: null }))
      .toBe('Printing Main · 13.8 ms input latency · 3 dropouts');
    expect(printStatusLine({ phase: 'recording', prints: ['main'], roundTripMs: null, inputMs: 5, xruns: 1, warning: 'Kept the current mix.' }))
      .toBe('Printing Main · 5.0 ms input latency · 1 dropout · Kept the current mix.');
    expect(printStatusLine({ phase: 'idle', prints: [], roundTripMs: null, inputMs: null, xruns: 0, warning: null })).toBeNull();
  });
});
