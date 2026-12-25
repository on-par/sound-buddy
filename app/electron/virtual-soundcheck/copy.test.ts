// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, expect, it } from 'vitest';
import { SOUNDCHECK_COPY } from './copy';

const SAMPLE_CHANNEL = 7;
const strings = Object.entries(SOUNDCHECK_COPY).map(([name, value]): [string, string] => [
  name,
  typeof value === 'function' ? value(SAMPLE_CHANNEL) : value,
]);

describe('main side Soundcheck copy locks', () => {
  it.each(strings)('%s is a plain sentence without hyphens, dashes or the banned word', (_name, text) => {
    expect(text).toMatch(/^[A-Z].*\.$/);
    expect(text).not.toMatch(/[-\u2010-\u2015]/);
    expect(text).not.toMatch(/\bagents?\b/i);
  });

  it.each(strings)('%s makes no negative claim', (_name, text) => {
    expect(text).not.toMatch(/\b(no|not|never|none|nothing|cannot|without|failed|unable)\b|n['’]t\b/i);
  });

  it('names the channel wherever a message is about one', () => {
    for (const value of Object.values(SOUNDCHECK_COPY)) {
      if (typeof value === 'function') expect(value(SAMPLE_CHANNEL)).toContain(String(SAMPLE_CHANNEL));
    }
  });
});
