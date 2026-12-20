// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { SUPPORTED_CONSOLE_FAMILIES, consoleFamilyFor, isSupportedConsoleModel, supportedConsolesLabel } from './console-support';

describe('console-support (#1843)', () => {
  it.each(['X32', 'X32C', 'X32RACK', 'X32P', 'X32CORE', 'M32', 'M32R', 'M32C', 'm32r'])(
    'reads %s through the X32/M32 family (the one implemented path)',
    (model) => {
      expect(isSupportedConsoleModel(model)).toBe(true);
      expect(consoleFamilyFor(model)?.id).toBe('x32-m32');
    },
  );

  it.each(['XR18', 'MR18', 'SQ-5', 'WING', 'dLive', '', '  '])('does not claim %j is supported', (model) => {
    expect(isSupportedConsoleModel(model)).toBe(false);
    expect(consoleFamilyFor(model)).toBeNull();
  });

  it('trims surrounding whitespace before matching', () => {
    expect(isSupportedConsoleModel(' M32R ')).toBe(true);
  });

  it('lists exactly one implemented family today', () => {
    expect(SUPPORTED_CONSOLE_FAMILIES.map((f) => f.id)).toEqual(['x32-m32']);
  });

  it('builds the supported-consoles label from the family list', () => {
    expect(supportedConsolesLabel()).toBe(SUPPORTED_CONSOLE_FAMILIES.map((f) => f.label).join(', '));
    expect(supportedConsolesLabel()).toBe('X32 / M32');
  });
});
