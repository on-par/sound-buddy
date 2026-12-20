// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import type { MixerAssistChannelFeature, MixerAssistFeatureSummary, MixerAssistListenFeature } from '../../../electron/ipc/api';
import type { MixerListenSnapshot } from '../stores/mixerListenStore';
import { peakToAverageDb, type PeakAvgHistory } from './peak-average';
import { listenLabels, roleForName } from './listen-labels';

export const LISTEN_STALE_MS = 10_000;
export const MAX_SUMMARY_CHANNELS = 8;
export const MAX_SUMMARY_LISTEN = 8;
export const MAX_SUMMARY_LABELS = 8;
const SOURCE_ORDER: Record<MixerListenSnapshot['source'], number> = { main: 0, room: 1 };

export interface FeatureSummaryInput {
  channels: readonly number[];
  peakAvg: PeakAvgHistory;
  listen: Readonly<Record<string, MixerListenSnapshot>>;
  now: number;
}

function finite(v: number | null): number | null {
  return v !== null && Number.isFinite(v) ? v : null;
}

function fresh(snap: MixerListenSnapshot, now: number): boolean {
  const age = now - snap.at;
  return age >= 0 && age <= LISTEN_STALE_MS;
}

function listenFeature(snap: MixerListenSnapshot): MixerAssistListenFeature {
  const f = snap.features;
  return {
    source: snap.source,
    position: snap.position,
    role: roleForName(snap.name, snap.source),
    crestDb: finite(f.crestDb),
    psrDb: finite(f.psrDb),
    plrDb: finite(f.plrDb),
    lraDb: finite(f.lraDb),
    spectralFlatness: finite(f.spectralFlatness),
    presenceToBodyDb: finite(f.presenceToBodyDb),
    lowToBodyDb: finite(f.lowToBodyDb),
    mudToBodyDb: finite(f.mudToBodyDb),
    transientDensityPerSec: finite(f.transientDensityPerSec),
  };
}

export function buildFeatureSummary(input: FeatureSummaryInput): MixerAssistFeatureSummary | null {
  const channels: MixerAssistChannelFeature[] = [...new Set(input.channels)]
    .slice(0, MAX_SUMMARY_CHANNELS)
    .map((channel) => ({ channel, peakToAverageDb: peakToAverageDb(input.peakAvg, channel, input.now) }));
  const listen = Object.values(input.listen)
    .filter((snap) => fresh(snap, input.now))
    .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.position - b.position)
    .slice(0, MAX_SUMMARY_LISTEN)
    .map(listenFeature);
  const anyMeter = channels.some((c) => c.peakToAverageDb !== null);
  if (!anyMeter && listen.length === 0) return null;
  const labels = listen.flatMap(listenLabels).slice(0, MAX_SUMMARY_LABELS);
  return { channels, listen, labels };
}
