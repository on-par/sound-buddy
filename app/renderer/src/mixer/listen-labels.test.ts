// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import type { MixerAssistListenFeature } from '../../../electron/ipc/api';
import { MUSIC_KEYWORDS, PROVISIONAL_ROLE_THRESHOLDS, SPEECH_KEYWORDS, listenLabels, roleForName } from './listen-labels';

const BASE: MixerAssistListenFeature = {
  source: 'main',
  position: 1,
  role: 'speech',
  crestDb: 15,
  psrDb: 12,
  plrDb: 15,
  lraDb: 4,
  spectralFlatness: 0.2,
  presenceToBodyDb: -20,
  lowToBodyDb: 1,
  mudToBodyDb: 0,
  transientDensityPerSec: 2,
};

function entry(over: Partial<MixerAssistListenFeature>): MixerAssistListenFeature {
  return { ...BASE, ...over };
}

function kinds(over: Partial<MixerAssistListenFeature>): string[] {
  return listenLabels(entry(over)).map((l) => l.label);
}

describe('PROVISIONAL_ROLE_THRESHOLDS', () => {
  it('pins the stump thresholds from the #1826 synthetic clips, pooled by role', () => {
    expect(PROVISIONAL_ROLE_THRESHOLDS).toEqual({
      speech: { overCompressedPlrDb: 8.06, overCompressedCrestDb: 7.07, harshPresenceToBodyDb: -10.53 },
      music: { overCompressedPlrDb: 10.22, overCompressedCrestDb: 10.08, harshPresenceToBodyDb: 4.17 },
    });
  });
});

describe('roleForName', () => {
  it.each(SPEECH_KEYWORDS.map((k) => [k]))('speech keyword %s gives the speech role', (keyword) => {
    expect(roleForName(keyword, 'main')).toBe('speech');
    expect(roleForName(`${keyword} 2`, 'main')).toBe('speech');
  });

  it.each(MUSIC_KEYWORDS.map((k) => [k]))('music keyword %s gives the music role', (keyword) => {
    expect(roleForName(keyword, 'main')).toBe('music');
    expect(roleForName(`L-${keyword}`, 'main')).toBe('music');
  });

  it('pins the keyword table', () => {
    expect(SPEECH_KEYWORDS).toEqual(['pastor', 'preacher', 'lav', 'lapel', 'headset', 'speaker', 'vox', 'vocal', 'vocals', 'singer', 'choir', 'host', 'mc']);
    expect(MUSIC_KEYWORDS).toEqual(['kick', 'snare', 'tom', 'hat', 'drum', 'drums', 'oh', 'bass', 'gtr', 'guitar', 'keys', 'piano', 'synth', 'perc']);
  });

  it('is case-insensitive and matches whole words only', () => {
    expect(roleForName('PASTOR LAV', 'main')).toBe('speech');
    expect(roleForName('Kick In', 'main')).toBe('music');
    expect(roleForName('Vox1', 'main')).toBe('speech');
    expect(roleForName('Tommy', 'main')).toBeNull();
    expect(roleForName('Ohio', 'main')).toBeNull();
    expect(roleForName('Lavender', 'main')).toBeNull();
    expect(roleForName('Hostile', 'main')).toBeNull();
  });

  it('is null when a name matches both groups, neither, or is empty, and always for the room mic', () => {
    expect(roleForName('Vocal Keys', 'main')).toBeNull();
    expect(roleForName('Choir OH', 'main')).toBeNull();
    expect(roleForName('Ch 07', 'main')).toBeNull();
    expect(roleForName('', 'main')).toBeNull();
    expect(roleForName('   ', 'main')).toBeNull();
    expect(roleForName('Pastor lav', 'room')).toBeNull();
    expect(roleForName('Kick', 'room')).toBeNull();
  });
});

describe('listenLabels: per-role thresholds', () => {
  it('the same plrDb 9.5 is over-compressed for music but not for speech, so one global threshold cannot hold both', () => {
    expect(kinds({ role: 'music', plrDb: 9.5 })).toEqual(['over-compressed']);
    expect(kinds({ role: 'speech', plrDb: 9.5 })).toEqual([]);
  });

  it('the same presenceToBodyDb -5 is harsh for speech but not for music', () => {
    expect(kinds({ role: 'speech', presenceToBodyDb: -5 })).toEqual(['harsh']);
    expect(kinds({ role: 'music', presenceToBodyDb: -5 })).toEqual([]);
  });

  it('uses strict < for over-compression on the plrDb edge for both roles', () => {
    expect(kinds({ role: 'speech', plrDb: 8.06 })).toEqual([]);
    expect(kinds({ role: 'speech', plrDb: 8.05 })).toEqual(['over-compressed']);
    expect(kinds({ role: 'music', plrDb: 10.22 })).toEqual([]);
    expect(kinds({ role: 'music', plrDb: 10.21 })).toEqual(['over-compressed']);
  });

  it('uses strict > for harsh on the presenceToBodyDb edge for both roles', () => {
    expect(kinds({ role: 'speech', presenceToBodyDb: -10.53 })).toEqual([]);
    expect(kinds({ role: 'speech', presenceToBodyDb: -10.52 })).toEqual(['harsh']);
    expect(kinds({ role: 'music', presenceToBodyDb: 4.17 })).toEqual([]);
    expect(kinds({ role: 'music', presenceToBodyDb: 4.18 })).toEqual(['harsh']);
  });

  it('falls back to crestDb only when plrDb is null, with strict < on its edge', () => {
    expect(kinds({ role: 'speech', plrDb: null, crestDb: 7.07 })).toEqual([]);
    expect(kinds({ role: 'speech', plrDb: null, crestDb: 7.06 })).toEqual(['over-compressed']);
    expect(kinds({ role: 'music', plrDb: null, crestDb: 10.08 })).toEqual([]);
    expect(kinds({ role: 'music', plrDb: null, crestDb: 10.07 })).toEqual(['over-compressed']);
    expect(kinds({ role: 'speech', plrDb: 15, crestDb: 1 })).toEqual([]);
  });

  it('a null feature never fires a rule', () => {
    expect(kinds({ role: 'speech', plrDb: null, crestDb: null, presenceToBodyDb: null })).toEqual([]);
    expect(kinds({ role: 'music', plrDb: null, crestDb: null, presenceToBodyDb: null })).toEqual([]);
  });

  it('produces nothing when the role is unknown or the input is the room mic, however extreme the numbers', () => {
    const extreme = { plrDb: 1, crestDb: 1, presenceToBodyDb: 30 };
    expect(listenLabels(entry({ ...extreme, role: null }))).toEqual([]);
    expect(listenLabels(entry({ ...extreme, source: 'room', role: 'speech' }))).toEqual([]);
  });

  it('keys a produced label to the capture input, with low confidence always', () => {
    expect(listenLabels(entry({ role: 'music', position: 4, plrDb: 3 }))).toEqual([
      { channel: null, source: 'main', position: 4, role: 'music', label: 'over-compressed', confidence: 'low' },
    ]);
  });
});

describe('listenLabels: harsh on a low-crest signal points at compression first', () => {
  it('both rules firing gives exactly over-compressed then harsh-from-over-compression, and no plain harsh', () => {
    const labels = listenLabels(entry({ role: 'speech', position: 2, plrDb: 6, presenceToBodyDb: -4 }));
    expect(labels).toEqual([
      { channel: null, source: 'main', position: 2, role: 'speech', label: 'over-compressed', confidence: 'low' },
      { channel: null, source: 'main', position: 2, role: 'speech', label: 'harsh-from-over-compression', confidence: 'low' },
    ]);
  });

  it('low crest by the crestDb fallback also routes harsh through compression', () => {
    expect(kinds({ role: 'music', plrDb: null, crestDb: 6, presenceToBodyDb: 8 })).toEqual(['over-compressed', 'harsh-from-over-compression']);
  });

  it('harsh with a healthy crest is plain harsh only', () => {
    expect(kinds({ role: 'music', plrDb: 14, presenceToBodyDb: 8 })).toEqual(['harsh']);
  });

  it('over-compressed without harsh is over-compressed only', () => {
    expect(kinds({ role: 'speech', plrDb: 5, presenceToBodyDb: -20 })).toEqual(['over-compressed']);
  });
});
