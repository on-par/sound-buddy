// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import { fileURLToPath } from 'url';

// Same mocking discipline as settings.test.ts: settings.ts imports Electron's
// `app` and './logger' at module load, and this test only needs the exported
// length-cap constants — the mocks make the import safe outside Electron.
const userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  BrowserWindow: class {},
}));

vi.mock('./logger', () => ({ logWarn: vi.fn() }));

import {
  MAX_CHANNEL_LABEL_LEN,
  MAX_PROFILE_ID_LEN,
  MAX_SHARE_CHURCH_NAME_LEN,
  MAX_RECORD_TRACK_LABEL_LEN,
  MAX_RECORD_RIGS,
  MAX_VOCAL_PROFILE_LABEL_LEN,
} from './settings';

describe('main ↔ renderer length-cap drift guard (#747)', () => {
  // settings.ts owns the main-process caps (MAX_CHANNEL_LABEL_LEN /
  // MAX_PROFILE_ID_LEN / MAX_SHARE_CHURCH_NAME_LEN). The renderer keeps its
  // own copies (MAX_LABEL_LEN / MAX_PROFILE_ID_LEN / MAX_CHURCH_NAME_LEN)
  // because the packaged main process cannot import renderer code at runtime.
  // This is a value-based guard (house precedent: timeout.test.ts, profile-
  // drift.test.ts): it fails the instant a renderer copy diverges.
  const caps = [
    { main: MAX_CHANNEL_LABEL_LEN, source: '../renderer/src/stores/liveCapture/strips.ts', name: 'MAX_LABEL_LEN' },
    { main: MAX_PROFILE_ID_LEN, source: '../renderer/instrument-profiles.js', name: 'MAX_PROFILE_ID_LEN' },
    { main: MAX_SHARE_CHURCH_NAME_LEN, source: '../renderer/src/share-card.ts', name: 'MAX_CHURCH_NAME_LEN' },
    // Record tab track names: a stored label must fit what the renderer lets
    // the engineer type, or a saved name would be cut on the next launch.
    { main: MAX_RECORD_TRACK_LABEL_LEN, source: '../renderer/src/record-take.ts', name: 'MAX_TRACK_NAME_LENGTH' },
    // Saved record rigs: the Record tab refuses a new rig at this count, so a
    // larger main cap would never be reached and a smaller one would drop rigs.
    { main: MAX_RECORD_RIGS, source: '../renderer/src/stores/recordTakeStore.ts', name: 'MAX_RECORD_RIGS' },
    // Vocal profile names (#1939): the fingerprint builder trims to this
    // length, so main must keep at least as much.
    { main: MAX_VOCAL_PROFILE_LABEL_LEN, source: '../../packages/audio-engine/src/vocal-eq/fingerprint.ts', name: 'MAX_FINGERPRINT_NAME_LENGTH' },
  ] as const;

  it.each(caps)('$name ($source) equals settings.ts $main', ({ main, source, name }) => {
    const src = fs.readFileSync(fileURLToPath(new URL(source, import.meta.url)), 'utf8');
    const match = src.match(new RegExp(name + '\\s*=\\s*(\\d+)'));
    expect(match, `${source} does not declare ${name}`).not.toBeNull();
    expect(Number(match![1])).toBe(main);
  });
});
