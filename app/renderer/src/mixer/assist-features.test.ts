// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import type { ListenFeatures } from '@sound-buddy/audio-engine/dist/analyze/listen-features.js';
import { LISTEN_STALE_MS, MAX_SUMMARY_CHANNELS, MAX_SUMMARY_LABELS, MAX_SUMMARY_LISTEN, buildFeatureSummary } from './assist-features';
import { EMPTY_PEAK_AVG, appendPeakAvgFrame, peakToAverageDb, type PeakAvgHistory } from './peak-average';
import type { MixerListenSnapshot } from '../stores/mixerListenStore';

const NOW = 100_000;

const FEATURES: ListenFeatures = {
  crestDb: 12,
  psrDb: 9,
  plrDb: 14,
  lraDb: 5,
  spectralFlatness: 0.2,
  presenceToBodyDb: -3,
  lowToBodyDb: 2,
  mudToBodyDb: 1,
  transientDensityPerSec: 2,
};

function snap(source: 'main' | 'room', position: number, at = NOW - 1000, features: Partial<ListenFeatures> = {}): MixerListenSnapshot {
  return { source, position, name: `Pastor lav /Users/op/${source}${position}.wav`, at, features: { ...FEATURES, ...features } };
}

function named(source: 'main' | 'room', position: number, name: string, features: Partial<ListenFeatures>): MixerListenSnapshot {
  return { source, position, name, at: NOW - 1000, features: { ...FEATURES, ...features } };
}

function keyed(...snaps: MixerListenSnapshot[]): Record<string, MixerListenSnapshot> {
  return Object.fromEntries(snaps.map((s) => [`${s.source}:${s.position}`, s]));
}

function peaky(): PeakAvgHistory {
  let h = EMPTY_PEAK_AVG;
  for (let i = 0; i < 9; i++) h = appendPeakAvgFrame(h, [i % 2 === 0 ? 0.8 : 0.1, 0.2, 0.3], NOW - 2000 + i * 250);
  return h;
}

describe('buildFeatureSummary', () => {
  it('returns null when there is nothing: no channels and no listen data, or only unavailable meter numbers', () => {
    expect(buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen: {}, now: NOW })).toBeNull();
    expect(buildFeatureSummary({ channels: [1, 2], peakAvg: EMPTY_PEAK_AVG, listen: {}, now: NOW })).toBeNull();
  });

  it('carries the input-meter peak-to-average for each channel, null where a channel has no history, and no labels', () => {
    const history = peaky();
    const summary = buildFeatureSummary({ channels: [1, 2, 9], peakAvg: history, listen: {}, now: NOW });
    expect(summary).toEqual({
      channels: [
        { channel: 1, peakToAverageDb: peakToAverageDb(history, 1, NOW) },
        { channel: 2, peakToAverageDb: peakToAverageDb(history, 2, NOW) },
        { channel: 9, peakToAverageDb: null },
      ],
      listen: [],
      labels: [],
    });
    expect(summary?.channels[0].peakToAverageDb).toBeGreaterThan(3);
  });

  it('dedupes channels and caps them at 8', () => {
    const channels = [3, 3, ...Array.from({ length: MAX_SUMMARY_CHANNELS + 4 }, (_, i) => i + 1)];
    const summary = buildFeatureSummary({ channels, peakAvg: peaky(), listen: {}, now: NOW });
    expect(MAX_SUMMARY_CHANNELS).toBe(8);
    expect(summary?.channels.map((c) => c.channel)).toEqual([3, 1, 2, 4, 5, 6, 7, 8]);
  });

  it('copies capture-input listen numbers keyed by source, position and role only, never a name and never a console channel', () => {
    const summary = buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen: keyed(snap('room', 0), snap('main', 1)), now: NOW });
    expect(summary).toEqual({
      channels: [],
      listen: [
        { source: 'main', position: 1, role: 'speech', ...FEATURES },
        { source: 'room', position: 0, role: null, ...FEATURES },
      ],
      labels: [{ channel: null, source: 'main', position: 1, role: 'speech', label: 'harsh', confidence: 'low' }],
    });
    expect(JSON.stringify(summary)).not.toMatch(/Pastor|Users|wav|name|channel":\s*\d/);
  });

  it('picks the role from the capture name and labels by role, with the name never in the summary', () => {
    const listen = keyed(
      named('main', 0, 'Pastor lav', { plrDb: 9.5, presenceToBodyDb: -5 }),
      named('main', 1, 'Kick', { plrDb: 9.5, presenceToBodyDb: -5 }),
      named('main', 2, 'Vocal Keys', { plrDb: 1, presenceToBodyDb: 30 }),
      named('main', 3, '', { plrDb: 1, presenceToBodyDb: 30 }),
      named('room', 0, 'Pastor lav', { plrDb: 1, presenceToBodyDb: 30 })
    );
    const summary = buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen, now: NOW });
    expect(summary?.listen.map((l) => [l.source, l.position, l.role])).toEqual([
      ['main', 0, 'speech'],
      ['main', 1, 'music'],
      ['main', 2, null],
      ['main', 3, null],
      ['room', 0, null],
    ]);
    expect(summary?.labels).toEqual([
      { channel: null, source: 'main', position: 0, role: 'speech', label: 'harsh', confidence: 'low' },
      { channel: null, source: 'main', position: 1, role: 'music', label: 'over-compressed', confidence: 'low' },
    ]);
    expect(JSON.stringify(summary)).not.toMatch(/Pastor|lav|Kick|Keys|name/i);
  });

  it('routes harsh on a low-crest capture through compression and caps labels at 8', () => {
    const snaps = Array.from({ length: MAX_SUMMARY_LISTEN }, (_, i) => named('main', i, `Vox ${i}`, { plrDb: 4, presenceToBodyDb: 0 }));
    const summary = buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen: keyed(...snaps), now: NOW });
    expect(MAX_SUMMARY_LABELS).toBe(8);
    expect(summary?.labels).toHaveLength(MAX_SUMMARY_LABELS);
    expect(summary?.labels.slice(0, 2).map((l) => [l.position, l.label])).toEqual([
      [0, 'over-compressed'],
      [0, 'harsh-from-over-compression'],
    ]);
    expect(summary?.labels.some((l) => l.label === 'harsh')).toBe(false);
  });

  it('turns missing or non-finite listen numbers into null', () => {
    const summary = buildFeatureSummary({
      channels: [],
      peakAvg: EMPTY_PEAK_AVG,
      listen: keyed(snap('main', 0, NOW, { crestDb: null, lraDb: Number.NaN, transientDensityPerSec: Number.POSITIVE_INFINITY, psrDb: Number.NEGATIVE_INFINITY })),
      now: NOW,
    });
    expect(summary?.listen[0]).toMatchObject({ crestDb: null, lraDb: null, transientDensityPerSec: null, psrDb: null, plrDb: 14 });
  });

  it('drops listen snapshots older than 10 s, and any stamped in the future', () => {
    expect(LISTEN_STALE_MS).toBe(10_000);
    const listen = keyed(snap('main', 0, NOW - LISTEN_STALE_MS), snap('main', 1, NOW - LISTEN_STALE_MS - 1), snap('room', 0, NOW + 1));
    expect(buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen, now: NOW })?.listen.map((l) => `${l.source}:${l.position}`)).toEqual(['main:0']);
    expect(buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen: keyed(snap('main', 0, NOW - LISTEN_STALE_MS - 1)), now: NOW })).toBeNull();
  });

  it('caps listen entries at 8, main inputs first, in position order', () => {
    const snaps = [...Array.from({ length: 6 }, (_, i) => snap('room', 5 - i)), ...Array.from({ length: 6 }, (_, i) => snap('main', 5 - i))];
    const summary = buildFeatureSummary({ channels: [], peakAvg: EMPTY_PEAK_AVG, listen: keyed(...snaps), now: NOW });
    expect(MAX_SUMMARY_LISTEN).toBe(8);
    expect(summary?.listen.map((l) => `${l.source}:${l.position}`)).toEqual(['main:0', 'main:1', 'main:2', 'main:3', 'main:4', 'main:5', 'room:0', 'room:1']);
  });

  it('keeps channel entries alongside fresh listen data even when the meter numbers are unavailable', () => {
    const summary = buildFeatureSummary({ channels: [4], peakAvg: EMPTY_PEAK_AVG, listen: keyed(snap('main', 0)), now: NOW });
    expect(summary?.channels).toEqual([{ channel: 4, peakToAverageDb: null }]);
    expect(summary?.listen).toHaveLength(1);
  });
});
