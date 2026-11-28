// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import type { MixerAssistFeatureLabel, MixerAssistListenFeature, MixerAssistListenRole } from '../../../electron/ipc/api';

export interface ProvisionalRoleThresholds {
  overCompressedPlrDb: number;
  overCompressedCrestDb: number;
  harshPresenceToBodyDb: number;
}

export const PROVISIONAL_ROLE_THRESHOLDS: Readonly<Record<MixerAssistListenRole, Readonly<ProvisionalRoleThresholds>>> = Object.freeze({
  speech: Object.freeze({ overCompressedPlrDb: 8.06, overCompressedCrestDb: 7.07, harshPresenceToBodyDb: -10.53 }),
  music: Object.freeze({ overCompressedPlrDb: 10.22, overCompressedCrestDb: 10.08, harshPresenceToBodyDb: 4.17 }),
});

export const SPEECH_KEYWORDS: readonly string[] = Object.freeze(['pastor', 'preacher', 'lav', 'lapel', 'headset', 'speaker', 'vox', 'vocal', 'vocals', 'singer', 'choir', 'host', 'mc']);
export const MUSIC_KEYWORDS: readonly string[] = Object.freeze(['kick', 'snare', 'tom', 'hat', 'drum', 'drums', 'oh', 'bass', 'gtr', 'guitar', 'keys', 'piano', 'synth', 'perc']);
const PROVISIONAL_LABEL_CONFIDENCE: MixerAssistFeatureLabel['confidence'] = 'low';

export function roleForName(name: string, source: MixerAssistListenFeature['source']): MixerAssistListenRole | null {
  if (source !== 'main') return null;
  const words = new Set(name.toLowerCase().split(/[^a-z]+/));
  const speech = SPEECH_KEYWORDS.some((k) => words.has(k));
  const music = MUSIC_KEYWORDS.some((k) => words.has(k));
  if (speech === music) return null;
  return speech ? 'speech' : 'music';
}

function overCompressed(f: MixerAssistListenFeature, t: ProvisionalRoleThresholds): boolean {
  if (f.plrDb !== null) return f.plrDb < t.overCompressedPlrDb;
  return f.crestDb !== null && f.crestDb < t.overCompressedCrestDb;
}

function harsh(f: MixerAssistListenFeature, t: ProvisionalRoleThresholds): boolean {
  return f.presenceToBodyDb !== null && f.presenceToBodyDb > t.harshPresenceToBodyDb;
}

export function listenLabels(f: MixerAssistListenFeature): MixerAssistFeatureLabel[] {
  if (f.role === null || f.source !== 'main') return [];
  const role = f.role;
  const t = PROVISIONAL_ROLE_THRESHOLDS[role];
  const make = (label: MixerAssistFeatureLabel['label']): MixerAssistFeatureLabel => ({ channel: null, source: f.source, position: f.position, role, label, confidence: PROVISIONAL_LABEL_CONFIDENCE });
  const squashed = overCompressed(f, t);
  const kinds: MixerAssistFeatureLabel['label'][] = [];
  if (squashed) kinds.push('over-compressed');
  if (harsh(f, t)) kinds.push(squashed ? 'harsh-from-over-compression' : 'harsh');
  return kinds.map(make);
}
