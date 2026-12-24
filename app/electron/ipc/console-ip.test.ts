// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { isValidConsoleIp } from './console-ip';

describe('isValidConsoleIp', () => {
  it('accepts a well-formed IPv4 address', () => {
    expect(isValidConsoleIp('192.168.1.50')).toBe(true);
  });

  it('rejects a non-string', () => {
    expect(isValidConsoleIp(42)).toBe(false);
    expect(isValidConsoleIp(undefined)).toBe(false);
  });

  it('rejects too few octets', () => {
    expect(isValidConsoleIp('1.2.3')).toBe(false);
  });

  it('rejects an octet over 255', () => {
    expect(isValidConsoleIp('1.2.3.256')).toBe(false);
  });

  it('rejects a leading-zero octet', () => {
    expect(isValidConsoleIp('01.2.3.4')).toBe(false);
  });

  it('rejects non-numeric text', () => {
    expect(isValidConsoleIp('not-an-ip')).toBe(false);
  });
});
