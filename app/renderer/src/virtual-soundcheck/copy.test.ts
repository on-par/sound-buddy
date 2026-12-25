// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, expect, it } from 'vitest';
import type { SoundcheckParameterChangeDto } from '../../../electron/ipc/virtual-soundcheck-contract';
import { SOUNDCHECK_ROLES, SOUNDCHECK_VERDICTS } from '../../../electron/ipc/virtual-soundcheck-contract';
import * as copy from './copy';

/** Every string the module can produce: constants, tables, and templates with sample input. */
function collect(value: unknown, name: string): [string, string][] {
  if (typeof value === 'string') return [[name, value]];
  if (value === copy.parameterLabel) {
    const id = 'eq-gain' as SoundcheckParameterChangeDto['parameter'];
    return [[name, copy.parameterLabel({ parameter: id, band: 1 })], [`${name} bus`, copy.parameterLabel({ parameter: 'fx-send-level', bus: 1 })]];
  }
  if (typeof value === 'function') {
    return [1, 2].map((n) => [`${name}(${n})`, String((value as (...a: unknown[]) => unknown)(n, 'Name'))]);
  }
  return Object.entries(value as object).flatMap(([k, v]) => collect(v, `${name}.${k}`));
}

const strings = Object.entries(copy).flatMap(([name, value]) => collect(value, name));

describe('Soundcheck panel copy locks', () => {
  it.each(strings)('%s is a plain string without hyphens, dashes or the banned word', (_name, text) => {
    expect(text.trim()).not.toBe('');
    expect(text).not.toMatch(/[-\u2010-\u2015]/);
    expect(text).not.toMatch(/\bagents?\b/i);
  });

  it.each(strings)('%s makes no negative claim', (_name, text) => {
    expect(text).not.toMatch(/\b(no|not|never|none|nothing|cannot|without|failed|unable)\b|n['’]t\b/i);
  });

  it('names every role and verdict once', () => {
    expect(new Set(SOUNDCHECK_ROLES.map((r) => copy.ROLE_LABELS[r])).size).toBe(SOUNDCHECK_ROLES.length);
    expect(new Set(SOUNDCHECK_VERDICTS.map((v) => copy.VERDICT_LABELS[v])).size).toBe(SOUNDCHECK_VERDICTS.length);
  });

  it('puts the band or the bus in a parameter name when there is one', () => {
    const plain = copy.parameterLabel({ parameter: 'fx-send-level' });
    expect(copy.parameterLabel({ parameter: 'fx-send-level', bus: 13 })).toContain('13');
    expect(copy.parameterLabel({ parameter: 'fx-send-level', bus: 13 })).toContain(plain);
    expect(copy.parameterLabel({ parameter: 'eq-gain', band: 3 })).toContain('3');
  });

  it('separates one from many', () => {
    expect(copy.assumedNote(1)).not.toBe(copy.assumedNote(2).replace('2', '1'));
    expect(copy.systemResponseStatus(1)).not.toBe(copy.systemResponseStatus(2).replace('2', '1'));
  });
});
