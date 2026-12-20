// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { clampTrimDb, trimArgs, trimCommand, createStreamTrim, TRIM_MIN_DB, TRIM_MAX_DB } from './input-trim';

describe('clampTrimDb', () => {
  it('keeps an in-range trim and clamps the ends', () => {
    expect(clampTrimDb(-6.5)).toBe(-6.5);
    expect(clampTrimDb(-80)).toBe(TRIM_MIN_DB);
    expect(clampTrimDb(40)).toBe(TRIM_MAX_DB);
  });

  it('treats a non-number as no trim', () => {
    expect(clampTrimDb(Number.NaN)).toBe(0);
    expect(clampTrimDb('loud' as unknown as number)).toBe(0);
  });
});

describe('trimArgs', () => {
  it('adds no flag for a zero trim so the default spawn stays unchanged', () => {
    expect(trimArgs(0)).toEqual([]);
  });

  it('passes a non-zero trim to stream.py as --trim-db', () => {
    expect(trimArgs(-12)).toEqual(['--trim-db', '-12']);
  });
});

describe('trimCommand', () => {
  it('is one newline-terminated JSON line stream.py parses as a trim command', () => {
    const line = trimCommand(-9);
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({ cmd: 'trim', db: -9 });
  });
});

describe('createStreamTrim', () => {
  it('sends the clamped trim to the running stream and seeds later spawns with it', () => {
    const send = vi.fn();
    const trim = createStreamTrim({ send });
    expect(trim.args()).toEqual([]);
    expect(trim.set(-30)).toBe(TRIM_MIN_DB);
    expect(send).toHaveBeenCalledWith(trimCommand(TRIM_MIN_DB));
    expect(trim.args()).toEqual(['--trim-db', String(TRIM_MIN_DB)]);
  });
});
