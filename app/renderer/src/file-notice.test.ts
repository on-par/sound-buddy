// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { rejectedFileNotice, analysisFailureNotice } from './file-notice';
import { ACCEPTED_EXTENSIONS } from '../../electron/audio-types';

function namesEveryAcceptedType(text: string): boolean {
  return ACCEPTED_EXTENSIONS.every((ext) => new RegExp(`\\b${ext}\\b`).test(text));
}

describe('rejectedFileNotice (#1897)', () => {
  it('has no notice for an accepted file', () => {
    expect(rejectedFileNotice('/Users/pat/Music/service.m4a')).toBeNull();
  });

  it('names the rejected file, never its folder, and lists the accepted types', () => {
    const notice = rejectedFileNotice('/Users/pat/Desktop/notes.txt');
    expect(notice).toContain('notes.txt');
    expect(notice).not.toContain('/Users/pat');
    expect(namesEveryAcceptedType(notice ?? '')).toBe(true);
  });

  it('lists the accepted types when a drop carried no file', () => {
    expect(namesEveryAcceptedType(rejectedFileNotice(null) ?? '')).toBe(true);
  });
});

describe('analysisFailureNotice (#1897)', () => {
  it('keeps the engine message for a known failure, which is already written for the user', () => {
    const engineMessage = 'Sound Buddy could not read the audio in this file.';
    expect(analysisFailureNotice('/a/b.m4a', { error: engineMessage, code: 'decode_failed' })).toBe(engineMessage);
  });

  it('never shows raw tool output for an unknown failure, only the file name', () => {
    const raw = 'Error: Command failed: ffprobe /Users/pat/Desktop/bad.m4a: Invalid data found';
    const notice = analysisFailureNotice('/Users/pat/Desktop/bad.m4a', { error: raw });
    expect(notice).not.toContain(raw);
    expect(notice).not.toContain('ffprobe');
    expect(notice).not.toContain('/Users/pat');
    expect(notice).toContain('bad.m4a');
  });

  it('does not trust a known failure code that came back with no message', () => {
    expect(analysisFailureNotice('/a/b.m4a', { code: 'decode_failed' })).toContain('b.m4a');
  });

  it('still explains a failure that came back with no message', () => {
    expect(analysisFailureNotice('/a/b.m4a', {})).toContain('b.m4a');
  });
});
