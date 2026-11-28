// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import {
  EMPTY_LISTEN_HISTORY,
  extractTickListenFeatures,
  type ListenFeatureResult,
  type ListenFeatures,
  type ListenHistory,
  type ListenTick,
} from '@sound-buddy/audio-engine/dist/analyze/listen-features.js';
import { useSettingsStore } from './settingsStore';
import { useLiveCaptureStore } from './liveCaptureStore';
import { useAnalyzeEntryStore } from './analyzeEntryStore';

export const MIXER_LISTEN_TICK_MS = 1000;

export type MixerListenSource = 'main' | 'room';

export type MixerListenTick = ListenTick & { name?: string };

export type MixerListenExtract = (ticks: readonly ListenTick[], durationSec: number, history: ListenHistory) => ListenFeatureResult;

export interface MixerListenSnapshot {
  source: MixerListenSource;
  position: number;
  name: string;
  at: number;
  features: ListenFeatures;
}

interface ChannelAccumulator {
  name: string;
  ticks: readonly MixerListenTick[];
  history: ListenHistory;
}

interface SourceAccumulator {
  blockStart: number;
  lastTick: readonly MixerListenTick[] | null;
  channels: readonly ChannelAccumulator[];
}

export interface MixerListenTracker {
  main: SourceAccumulator | null;
  room: SourceAccumulator | null;
}

export interface MixerListenState {
  snapshots: Readonly<Record<string, MixerListenSnapshot>>;
}

const MS_PER_SECOND = 1000;

export function createMixerListenTracker(): MixerListenTracker {
  return { main: null, room: null };
}

function flushSource(acc: SourceAccumulator, source: MixerListenSource, now: number, extract: MixerListenExtract) {
  const durationSec = (now - acc.blockStart) / MS_PER_SECOND;
  const snapshots: MixerListenSnapshot[] = [];
  const channels = acc.channels.map((channel, position) => {
    if (channel.ticks.length === 0) return channel;
    const result = extract(channel.ticks, durationSec, channel.history);
    snapshots.push({ source, position, name: channel.name, at: now, features: result.features });
    return { name: channel.name, ticks: [], history: result.history };
  });
  return { channels, snapshots };
}

export function ingestListenTick(
  tracker: MixerListenTracker,
  source: MixerListenSource,
  tick: readonly MixerListenTick[],
  now: number,
  extract: MixerListenExtract,
): { tracker: MixerListenTracker; snapshots: MixerListenSnapshot[] | null } {
  const acc = tracker[source] ?? { blockStart: now, lastTick: null, channels: [] };
  const due = now - acc.blockStart >= MIXER_LISTEN_TICK_MS;
  const flushed = due ? flushSource(acc, source, now, extract) : null;
  const base = flushed?.channels ?? acc.channels;
  const length = Math.max(base.length, tick.length);
  const channels = Array.from({ length }, (_, position) => {
    const prev = base[position] ?? { name: '', ticks: [], history: EMPTY_LISTEN_HISTORY };
    const sample = tick[position];
    if (sample === undefined) return prev;
    return { name: sample.name ?? '', ticks: [...prev.ticks, sample], history: prev.history };
  });
  return {
    tracker: { ...tracker, [source]: { blockStart: due ? now : acc.blockStart, lastTick: tick, channels } },
    snapshots: flushed?.snapshots ?? null,
  };
}

export function retractListenTick(
  tracker: MixerListenTracker,
  source: MixerListenSource,
  tick: readonly MixerListenTick[] | undefined,
): MixerListenTracker {
  const acc = tracker[source];
  if (acc === null || tick === undefined || acc.lastTick !== tick) return tracker;
  const channels = acc.channels.map((channel, position) =>
    position < tick.length ? { ...channel, ticks: channel.ticks.slice(0, -1) } : channel,
  );
  return { ...tracker, [source]: { ...acc, lastTick: null, channels } };
}

export function clearListenSource(tracker: MixerListenTracker, source: MixerListenSource): MixerListenTracker {
  return tracker[source] === null ? tracker : { ...tracker, [source]: null };
}

export function createMixerListenStore(): UseBoundStore<StoreApi<MixerListenState>> {
  return create<MixerListenState>()(() => ({ snapshots: {} }));
}

interface SubscribableStore<T> {
  getState(): T;
  subscribe(listener: (state: T, previous: T) => void): () => void;
}

interface ListenWindow {
  channels?: readonly MixerListenTick[];
}

export interface MixerListenLiveView {
  isCapturing: boolean;
  lastLiveChannels: readonly MixerListenTick[] | null;
  liveWindows: readonly ListenWindow[];
  secondaryMeasurement: { status: string };
  lastMeasurementChannels: readonly MixerListenTick[] | null;
  secondaryWindows: readonly ListenWindow[];
}

export interface MixerListenSources {
  settings: SubscribableStore<{ featureFlags: { mixerListen: boolean } }>;
  liveCapture: SubscribableStore<MixerListenLiveView>;
  analyzeEntry: SubscribableStore<{ listening: boolean }>;
}

export interface MixerListenDeps {
  now(): number;
  extract: MixerListenExtract;
}

const SOURCE_FEEDS: Record<MixerListenSource, { channels: 'lastLiveChannels' | 'lastMeasurementChannels'; windows: 'liveWindows' | 'secondaryWindows' }> = {
  main: { channels: 'lastLiveChannels', windows: 'liveWindows' },
  room: { channels: 'lastMeasurementChannels', windows: 'secondaryWindows' },
};

function withoutSource(snapshots: Readonly<Record<string, MixerListenSnapshot>>, source: MixerListenSource): Record<string, MixerListenSnapshot> {
  return Object.fromEntries(Object.entries(snapshots).filter(([, snap]) => snap.source !== source));
}

export function bindMixerListen(
  store: StoreApi<MixerListenState>,
  sources: MixerListenSources,
  deps: MixerListenDeps,
): () => void {
  let tracker = createMixerListenTracker();
  const flagOn = () => sources.settings.getState().featureFlags.mixerListen;
  const active = (source: MixerListenSource): boolean => {
    const live = sources.liveCapture.getState();
    if (source === 'main') return live.isCapturing;
    return sources.analyzeEntry.getState().listening || live.secondaryMeasurement.status === 'active';
  };
  const listening = (source: MixerListenSource) => flagOn() && active(source);

  const clear = (source: MixerListenSource) => {
    tracker = clearListenSource(tracker, source);
    const { snapshots } = store.getState();
    if (Object.values(snapshots).some((snap) => snap.source === source)) {
      store.setState({ snapshots: withoutSource(snapshots, source) });
    }
  };

  const reconcile = () => {
    for (const source of ['main', 'room'] as const) {
      if (!listening(source)) clear(source);
    }
  };

  const feed = (source: MixerListenSource, next: MixerListenLiveView, prev: MixerListenLiveView) => {
    if (!listening(source)) return;
    const { channels, windows } = SOURCE_FEEDS[source];
    const tick = next[channels];
    if (tick !== prev[channels] && tick !== null) {
      const out = ingestListenTick(tracker, source, tick, deps.now(), deps.extract);
      tracker = out.tracker;
      const fresh = out.snapshots;
      if (fresh !== null) {
        const keyed = Object.fromEntries(fresh.map((snap) => [`${source}:${snap.position}`, snap]));
        store.setState((state) => ({ snapshots: { ...withoutSource(state.snapshots, source), ...keyed } }));
      }
    }
    if (next[windows] !== prev[windows]) {
      tracker = retractListenTick(tracker, source, next[windows][next[windows].length - 1]?.channels);
    }
  };

  const offSettings = sources.settings.subscribe(reconcile);
  const offEntry = sources.analyzeEntry.subscribe(reconcile);
  const offLive = sources.liveCapture.subscribe((next, prev) => {
    reconcile();
    feed('main', next, prev);
    feed('room', next, prev);
  });
  return () => {
    offSettings();
    offEntry();
    offLive();
  };
}

export const useMixerListenStore = createMixerListenStore();

export function installMixerListen(): () => void {
  return bindMixerListen(
    useMixerListenStore,
    { settings: useSettingsStore, liveCapture: useLiveCaptureStore, analyzeEntry: useAnalyzeEntryStore },
    { now: () => Date.now(), extract: extractTickListenFeatures },
  );
}
