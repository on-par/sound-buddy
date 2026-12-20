// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach } from 'vitest';
import { create } from 'zustand';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import { extractTickListenFeatures } from '@sound-buddy/audio-engine/dist/analyze/listen-features.js';
import {
  MIXER_LISTEN_TICK_MS,
  bindMixerListen,
  clearListenSource,
  createMixerListenStore,
  createMixerListenTracker,
  ingestListenTick,
  installMixerListen,
  retractListenTick,
  useMixerListenStore,
  type MixerListenExtract,
  type MixerListenTick,
} from './mixerListenStore';
import { useSettingsStore } from './settingsStore';
import { useLiveCaptureStore } from './liveCaptureStore';
import { ALL_FEATURE_FLAGS_OFF } from '../../../electron/feature-flags';

const FLAT = GRID_FREQS.map(() => -50);

function ch(peak: number, rms = -18, name = 'Main L'): MixerListenTick {
  return { name, peak, rms, curve: FLAT };
}

interface Recorder {
  extractCalls: number[];
  actions: string[];
}

function recordingExtract(rec: Recorder): MixerListenExtract {
  return (ticks, durationSec, history) => {
    rec.extractCalls.push(ticks.length);
    return extractTickListenFeatures(ticks, durationSec, history);
  };
}

function harness(flagOn: boolean) {
  const rec: Recorder = { extractCalls: [], actions: [] };
  let clock = 0;
  const settings = create<{ featureFlags: { mixerListen: boolean } }>()(() => ({ featureFlags: { mixerListen: flagOn } }));
  const liveCapture = create<{
    isCapturing: boolean;
    lastLiveChannels: MixerListenTick[] | null;
    liveWindows: { channels: MixerListenTick[] }[];
    secondaryMeasurement: { status: string };
    lastMeasurementChannels: MixerListenTick[] | null;
    secondaryWindows: { channels?: MixerListenTick[] }[];
    startCapture(): void;
    startSecondaryMeasurement(): void;
  }>()(() => ({
    isCapturing: false,
    lastLiveChannels: null,
    liveWindows: [],
    secondaryMeasurement: { status: 'off' },
    lastMeasurementChannels: null,
    secondaryWindows: [],
    startCapture: () => rec.actions.push('startCapture'),
    startSecondaryMeasurement: () => rec.actions.push('startSecondaryMeasurement'),
  }));
  const analyzeEntry = create<{ listening: boolean; listenLive(): void; startListening(): void }>()(() => ({
    listening: false,
    listenLive: () => rec.actions.push('listenLive'),
    startListening: () => rec.actions.push('startListening'),
  }));
  const store = createMixerListenStore();
  const unbind = bindMixerListen(store, { settings, liveCapture, analyzeEntry }, { now: () => clock, extract: recordingExtract(rec) });
  const advance = (ms: number) => {
    clock += ms;
  };
  const mainTick = (peak: number, ms = 100) => {
    advance(ms);
    liveCapture.setState({ lastLiveChannels: [ch(peak)] });
  };
  const roomTick = (peak: number, ms = 100) => {
    advance(ms);
    liveCapture.setState({ lastMeasurementChannels: [ch(peak, -20, 'Room')] });
  };
  return { rec, settings, liveCapture, analyzeEntry, store, unbind, mainTick, roomTick };
}

describe('mixer listen tracker (pure)', () => {
  const extract: MixerListenExtract = extractTickListenFeatures;

  it('accumulates ticks and flushes one snapshot per position once a second has passed, excluding the new tick', () => {
    let tracker = createMixerListenTracker();
    let out = ingestListenTick(tracker, 'main', [ch(-10), ch(-12, -20, 'Main R')], 0, extract);
    expect(out.snapshots).toBeNull();
    tracker = out.tracker;
    out = ingestListenTick(tracker, 'main', [ch(-10), ch(-12, -20, 'Main R')], MIXER_LISTEN_TICK_MS - 1, extract);
    expect(out.snapshots).toBeNull();
    out = ingestListenTick(out.tracker, 'main', [ch(-4), ch(-12, -20, 'Main R')], MIXER_LISTEN_TICK_MS, extract);
    expect(out.snapshots!.map((s) => [s.source, s.position, s.name, s.at])).toEqual([
      ['main', 0, 'Main L', MIXER_LISTEN_TICK_MS],
      ['main', 1, 'Main R', MIXER_LISTEN_TICK_MS],
    ]);
    expect(out.snapshots![0].features.crestDb).toBeCloseTo(8, 10);
    expect(out.tracker.main!.blockStart).toBe(MIXER_LISTEN_TICK_MS);
    expect(out.tracker.main!.channels[0].ticks.map((t) => t.peak)).toEqual([-4]);
    expect(out.tracker.main!.channels[0].history.blocks.length).toBe(1);
  });

  it('snapshots only positions that ticked in the block and names a missing label with an empty string', () => {
    let out = ingestListenTick(createMixerListenTracker(), 'room', [ch(-10), ch(-10)], 0, extract);
    out = ingestListenTick(out.tracker, 'room', [{ peak: -10, rms: -18 }], MIXER_LISTEN_TICK_MS, extract);
    out = ingestListenTick(out.tracker, 'room', [{ peak: -10, rms: -18 }], 2 * MIXER_LISTEN_TICK_MS, extract);
    expect(out.snapshots!.map((s) => [s.position, s.name])).toEqual([[0, '']]);
  });

  it('retracts the last ingested tick only when the window tick is that same channels array', () => {
    const first = [ch(-10)];
    const windowTick = [ch(-1)];
    let tracker = ingestListenTick(createMixerListenTracker(), 'main', first, 0, extract).tracker;
    tracker = ingestListenTick(tracker, 'main', windowTick, 10, extract).tracker;
    expect(retractListenTick(tracker, 'main', [ch(-1)])).toBe(tracker);
    expect(retractListenTick(tracker, 'room', windowTick)).toBe(tracker);
    expect(retractListenTick(tracker, 'main', undefined)).toBe(tracker);
    const retracted = retractListenTick(tracker, 'main', windowTick);
    expect(retracted.main!.channels[0].ticks.map((t) => t.peak)).toEqual([-10]);
    expect(retractListenTick(retracted, 'main', windowTick)).toBe(retracted);
  });

  it('retracting a narrower window tick leaves the other positions alone', () => {
    const windowTick = [ch(-1)];
    let tracker = ingestListenTick(createMixerListenTracker(), 'room', [ch(-10), ch(-11)], 0, extract).tracker;
    tracker = ingestListenTick(tracker, 'room', windowTick, 10, extract).tracker;
    const retracted = retractListenTick(tracker, 'room', windowTick);
    expect(retracted.room!.channels.map((c) => c.ticks.map((t) => t.peak))).toEqual([[-10], [-11]]);
  });

  it('clears one source and leaves the other', () => {
    let tracker = ingestListenTick(createMixerListenTracker(), 'main', [ch(-10)], 0, extract).tracker;
    tracker = ingestListenTick(tracker, 'room', [ch(-10)], 0, extract).tracker;
    const cleared = clearListenSource(tracker, 'main');
    expect(cleared.main).toBeNull();
    expect(cleared.room).toBe(tracker.room);
    expect(clearListenSource(cleared, 'main')).toBe(cleared);
  });
});

describe('mixer listen binding (flag-gated, listen-gated)', () => {
  it('flag off with an active main listen: no snapshot and no extract work', () => {
    const h = harness(false);
    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 25; i++) h.mainTick(-10);
    expect(h.store.getState().snapshots).toEqual({});
    expect(h.rec.extractCalls).toEqual([]);
  });

  it('flag on with no listen: no snapshot, no extract work, and no capture or listen is ever started', () => {
    const h = harness(true);
    for (let i = 0; i < 25; i++) {
      h.mainTick(-10);
      h.roomTick(-10);
    }
    expect(h.store.getState().snapshots).toEqual({});
    expect(h.rec.extractCalls).toEqual([]);
    expect(h.rec.actions).toEqual([]);
  });

  it('flag on with an active main listen: publishes a finite per-source snapshot about once a second', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 10; i++) h.mainTick(i === 5 ? -4 : -14);
    expect(h.store.getState().snapshots).toEqual({});
    h.mainTick(-14);
    const snap = h.store.getState().snapshots['main:0'];
    expect(snap.name).toBe('Main L');
    for (const value of Object.values(snap.features)) expect(Number.isFinite(value)).toBe(true);
    expect(snap.features.crestDb).toBeCloseTo(14, 10);
    expect(h.rec.extractCalls).toEqual([10]);
    expect(h.rec.actions).toEqual([]);
  });

  it('flag on with an active Analyze room listen: publishes a room snapshot', () => {
    const h = harness(true);
    h.analyzeEntry.setState({ listening: true });
    for (let i = 0; i < 11; i++) h.roomTick(-10);
    expect(Object.keys(h.store.getState().snapshots)).toEqual(['room:0']);
    expect(h.store.getState().snapshots['room:0'].name).toBe('Room');
  });

  it('an already-active secondary room mic also counts as an existing listen', () => {
    const h = harness(true);
    h.liveCapture.setState({ secondaryMeasurement: { status: 'active' } });
    for (let i = 0; i < 11; i++) h.roomTick(-10);
    expect(Object.keys(h.store.getState().snapshots)).toEqual(['room:0']);
  });

  it('drops window ticks so only meter ticks feed the block', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    h.analyzeEntry.setState({ listening: true });
    for (let i = 0; i < 5; i++) h.mainTick(-14);
    const mainWindow = [ch(0)];
    h.liveCapture.setState({ lastLiveChannels: mainWindow });
    h.liveCapture.setState({ liveWindows: [{ channels: mainWindow }] });
    for (let i = 0; i < 5; i++) h.roomTick(-14);
    const roomWindow = [ch(0, -20, 'Room')];
    h.liveCapture.setState({ lastMeasurementChannels: roomWindow });
    h.liveCapture.setState({ secondaryWindows: [{ channels: roomWindow }] });
    h.liveCapture.setState({ secondaryWindows: [] });
    for (let i = 0; i < 10; i++) {
      h.mainTick(-14);
      h.roomTick(-14, 0);
    }
    const snaps = h.store.getState().snapshots;
    expect(snaps['main:0'].features.crestDb).toBeCloseTo(4, 10);
    expect(snaps['room:0'].features.crestDb).toBeCloseTo(6, 10);
  });

  it('ignores a null tick and leaves the snapshot alone', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 11; i++) h.mainTick(-10);
    const before = h.store.getState().snapshots;
    h.liveCapture.setState({ lastLiveChannels: null });
    expect(h.store.getState().snapshots).toBe(before);
  });

  it('listen stop clears that source only; flag off clears everything', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    h.analyzeEntry.setState({ listening: true });
    for (let i = 0; i < 11; i++) {
      h.mainTick(-10);
      h.roomTick(-10, 0);
    }
    expect(Object.keys(h.store.getState().snapshots).sort()).toEqual(['main:0', 'room:0']);
    h.liveCapture.setState({ isCapturing: false });
    expect(Object.keys(h.store.getState().snapshots)).toEqual(['room:0']);
    h.analyzeEntry.setState({ listening: false });
    expect(h.store.getState().snapshots).toEqual({});

    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 11; i++) h.mainTick(-10);
    expect(Object.keys(h.store.getState().snapshots)).toEqual(['main:0']);
    h.settings.setState({ featureFlags: { mixerListen: false } });
    expect(h.store.getState().snapshots).toEqual({});
    const calls = h.rec.extractCalls.length;
    for (let i = 0; i < 25; i++) h.mainTick(-10);
    expect(h.rec.extractCalls.length).toBe(calls);
    expect(h.store.getState().snapshots).toEqual({});
  });

  it('a stopped listen restarts its block from scratch', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 5; i++) h.mainTick(-10);
    h.liveCapture.setState({ isCapturing: false });
    h.liveCapture.setState({ isCapturing: true });
    for (let i = 0; i < 11; i++) h.mainTick(-10);
    expect(h.rec.extractCalls).toEqual([10]);
  });

  it('unbinding stops all further work', () => {
    const h = harness(true);
    h.liveCapture.setState({ isCapturing: true });
    h.unbind();
    for (let i = 0; i < 25; i++) h.mainTick(-10);
    h.settings.setState({ featureFlags: { mixerListen: false } });
    h.analyzeEntry.setState({ listening: true });
    expect(h.rec.extractCalls).toEqual([]);
    expect(h.store.getState().snapshots).toEqual({});
  });
});

describe('mixer listen production wiring', () => {
  beforeEach(() => {
    useMixerListenStore.setState({ snapshots: {} });
  });

  it('reads the real settings and live-capture stores and stays empty with the flag off', () => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
    const unbind = installMixerListen();
    useLiveCaptureStore.setState({ isCapturing: true });
    for (let i = 0; i < 12; i++) useLiveCaptureStore.setState({ lastLiveChannels: [{ ...ch(-10), bands: {} }] });
    expect(useMixerListenStore.getState().snapshots).toEqual({});
    unbind();
    useLiveCaptureStore.setState({ isCapturing: false, lastLiveChannels: null });
  });
});
