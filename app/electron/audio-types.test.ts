// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { ACCEPTED_EXTENSIONS, OPEN_FILE_FILTERS, ACCEPTED_TYPES_HINT, fileNameOf, isAcceptedFile } from './audio-types';

describe('accepted audio types (#1896)', () => {
  it('accepts the types a church sound team exports', () => {
    expect(ACCEPTED_EXTENSIONS).toEqual(expect.arrayContaining(['mp3', 'm4a', 'wav', 'ogg']));
  });

  it('lets the file picker choose exactly the accepted types, plus an any-file escape hatch', () => {
    const filtered = OPEN_FILE_FILTERS.flatMap((f) => f.extensions).filter((e) => e !== '*');
    expect([...filtered].sort()).toEqual([...ACCEPTED_EXTENSIONS].sort());
    expect(OPEN_FILE_FILTERS.some((f) => f.extensions.includes('*'))).toBe(true);
  });

  it('names every accepted type in the hint', () => {
    for (const ext of ACCEPTED_EXTENSIONS) {
      expect(ACCEPTED_TYPES_HINT).toMatch(new RegExp(`\\b${ext}\\b`));
    }
  });

  it('takes the file name from a path (#1897)', () => {
    expect(fileNameOf('/Users/a/Service.m4a')).toBe('Service.m4a');
    expect(fileNameOf('Service.m4a')).toBe('Service.m4a');
  });

  it('accepts a file by its extension, ignoring case (#1897)', () => {
    expect(isAcceptedFile('/Users/a/Service.M4A')).toBe(true);
    expect(isAcceptedFile('/Users/a/clip.mov')).toBe(true);
  });

  it('rejects an unlisted type, a name with no extension, and a dot in a folder name (#1897)', () => {
    expect(isAcceptedFile('/Users/a/notes.txt')).toBe(false);
    expect(isAcceptedFile('/Users/a/Recordings')).toBe(false);
    expect(isAcceptedFile('/Users/a/v1.wav/take')).toBe(false);
  });
});
