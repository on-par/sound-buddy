// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { createRecordPrintStore, PRINT_LOAD_FAILED_ERROR, PRINT_NO_SAVED_MIX_ERROR, type RecordPrintDeps } from './recordPrintStore';
import { buildPrintMix, DEFAULT_PRINT_SETUP } from '../record-print';
import type { LivePrintEvent } from '../../../electron/ipc/api';
import type { RecordTrack } from '../record-tracks';
import type { SessionMixDto } from '../../../electron/ipc/api';

const TRACKS: RecordTrack[] = [
  { device: '4', deviceName: 'M32 Card', channels: '0', label: 'Kick' },
  { device: '4', deviceName: 'M32 Card', channels: '2-3', label: 'Keys' },
];
const LOADED: SessionMixDto = {
  version: 1,
  tracks: [
    { trackId: 't1', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
    { trackId: 't2', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
  ],
  buses: [{ id: 'verb', name: 'Verb', kind: 'aux', gainDb: 0, mute: false, output: 'main', inserts: [], print: true }],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};
const STARTED: LivePrintEvent = {
  type: 'started', device: 'M32 Card', sampleRate: 48000, bufferFrames: 256, playOut: true, stems: [],
  prints: [{ id: 'main', path: '/t/print/main.wav' }, { id: 'verb', path: '/t/print/bus-verb.wav' }],
  latency: { inputMs: 6, outputMs: 6, pluginMs: 1, roundTripMs: 13 },
};

function makeDeps(over: Partial<RecordPrintDeps> = {}): RecordPrintDeps {
  return {
    pickSessionDir: vi.fn().mockResolvedValue('/Music/Sound Buddy/sunday/inputs-1'),
    loadSessionMix: vi.fn().mockResolvedValue({ success: true, saved: true, mix: LOADED }),
    setRecordPrintMix: vi.fn().mockResolvedValue({ success: true }),
    onRecordPrintEvent: vi.fn(),
    ...over,
  };
}

describe('recordPrintStore setup', () => {
  it('starts off, so the take records exactly as before', () => {
    const store = createRecordPrintStore(makeDeps());
    expect(store.getState().setup).toEqual(DEFAULT_PRINT_SETUP);
    expect(store.getState().printForTake(TRACKS)).toBeNull();
  });

  it('turns on with the default mix and picks a play-out pair', () => {
    const store = createRecordPrintStore(makeDeps());
    store.getState().setEnabled(true);
    void store.getState().setPlayOutPair(2);
    expect(store.getState().printForTake(TRACKS)).toEqual({
      ok: true,
      print: { deviceName: 'M32 Card', mix: buildPrintMix({ ...DEFAULT_PRINT_SETUP, enabled: true, playOutPair: 2 }, 2), playOut: true },
    });
  });

  it('loads a session\'s saved mix (load-session-mix), keeping the buses it prints, and toggles buses', async () => {
    const deps = makeDeps();
    const store = createRecordPrintStore(deps);
    await store.getState().loadMix(2);
    expect(deps.loadSessionMix).toHaveBeenCalledWith('/Music/Sound Buddy/sunday/inputs-1');
    expect(store.getState().setup).toMatchObject({ mix: LOADED, mixName: 'sunday/inputs-1', printBuses: ['verb'] });
    store.getState().toggleBus('verb');
    expect(store.getState().setup.printBuses).toEqual([]);
    store.getState().toggleBus('verb');
    expect(store.getState().setup.printBuses).toEqual(['verb']);
    store.getState().useDefaultMix();
    expect(store.getState().setup).toMatchObject({ mix: null, mixName: null, printBuses: [] });
  });

  it('keeps the current mix when the picker is cancelled, and shows why a session cannot be used', async () => {
    const store = createRecordPrintStore(makeDeps({ pickSessionDir: vi.fn().mockResolvedValue(null) }));
    await store.getState().loadMix(2);
    expect(store.getState()).toMatchObject({ setup: { mix: null }, error: null });

    const bad = createRecordPrintStore(makeDeps({ loadSessionMix: vi.fn().mockResolvedValue({ success: false, error: 'No session.json.' }) }));
    await bad.getState().loadMix(2);
    expect(bad.getState().error).toBe('No session.json.');

    const unsaved = createRecordPrintStore(makeDeps({ loadSessionMix: vi.fn().mockResolvedValue({ success: true, saved: false, mix: LOADED }) }));
    await unsaved.getState().loadMix(2);
    expect(unsaved.getState()).toMatchObject({ setup: { mix: null }, error: PRINT_NO_SAVED_MIX_ERROR });

    const other = createRecordPrintStore(makeDeps());
    await other.getState().loadMix(3);
    expect(other.getState()).toMatchObject({ setup: { mix: null }, error: expect.stringMatching(/2 track strips but 3 tracks are armed/) });

    const thrown = createRecordPrintStore(makeDeps({ loadSessionMix: vi.fn().mockRejectedValue(new Error('ipc')) }));
    await thrown.getState().loadMix(2);
    expect(thrown.getState().error).toBe(PRINT_LOAD_FAILED_ERROR);
  });
});

describe('recordPrintStore while recording', () => {
  it('tracks what prints, latency, dropouts and warnings from engine events', () => {
    const store = createRecordPrintStore(makeDeps());
    store.getState().onEvent(STARTED);
    expect(store.getState().status).toMatchObject({ phase: 'recording', prints: ['main', 'verb'], roundTripMs: 13, inputMs: 6 });
    store.getState().onEvent({ type: 'xrun', overloads: 1, renderErrors: 1, droppedFrames: 256 });
    expect(store.getState().status.xruns).toBe(3);
    store.getState().onEvent({ type: 'warning', message: 'Kept the current mix.' });
    expect(store.getState().status.warning).toBe('Kept the current mix.');
    store.getState().onEvent({ type: 'mix-applied', rebuilt: true });
    expect(store.getState().status.warning).toBeNull();
    store.getState().onEvent({ type: 'error', code: 'output', message: 'Disk full.' });
    expect(store.getState().status.warning).toBe('Disk full.');
    store.getState().onEvent({ type: 'meters', tracks: [], buses: [], load: { average: 0, peak: 0 } });
    store.getState().onEvent({
      type: 'stopped', stems: [], prints: [], sessionJson: '', frames: 0, seconds: 0,
      xruns: { overloads: 0, renderErrors: 0, droppedFrames: 0 }, load: { average: 0, peak: 0 }, cpuPercent: 0,
    });
    expect(store.getState().status.phase).toBe('idle');
  });

  it('hot-swaps Main to a new output pair while printing', async () => {
    const deps = makeDeps();
    const store = createRecordPrintStore(deps);
    store.getState().setEnabled(true);
    store.getState().printForTake(TRACKS);
    store.getState().onEvent(STARTED);
    await store.getState().setPlayOutPair(4);
    expect(deps.setRecordPrintMix).toHaveBeenCalledWith(buildPrintMix(store.getState().setup, 2));
    expect(vi.mocked(deps.setRecordPrintMix).mock.calls[0][0].main.output).toEqual([4, 5]);
  });

  it('does not send a mix when idle, and shows a failed hot-swap', async () => {
    const deps = makeDeps({ setRecordPrintMix: vi.fn().mockResolvedValue({ success: false, error: 'No processed print is recording.' }) });
    const store = createRecordPrintStore(deps);
    await store.getState().setPlayOutPair(0);
    expect(deps.setRecordPrintMix).not.toHaveBeenCalled();
    store.getState().setEnabled(true);
    store.getState().printForTake(TRACKS);
    store.getState().onEvent(STARTED);
    await store.getState().setPlayOutPair(null);
    expect(store.getState().status.warning).toBe('No processed print is recording.');
  });

  it('binds the record-print-event channel once', () => {
    const deps = makeDeps();
    const store = createRecordPrintStore(deps);
    store.getState().bindIpcEvents();
    const cb = vi.mocked(deps.onRecordPrintEvent).mock.calls[0][0];
    cb(STARTED);
    expect(store.getState().status.phase).toBe('recording');
  });
});
