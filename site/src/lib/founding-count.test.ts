import { describe, expect, it } from 'vitest';
import {
  FOUNDING_COUNT_ENDPOINT,
  foundingRemainingLabel,
  parseFoundingCount,
} from './founding-count';

describe('FOUNDING_COUNT_ENDPOINT', () => {
  it('points at the Worker founding-count route', () => {
    expect(FOUNDING_COUNT_ENDPOINT).toBe('/api/stripe/founding-count');
  });
});

describe('parseFoundingCount', () => {
  it('returns the parsed object for a valid body', () => {
    expect(parseFoundingCount({ sold: 142, cap: 300, remaining: 158 })).toEqual({
      sold: 142,
      cap: 300,
      remaining: 158,
    });
  });

  it('returns null for a non-object body', () => {
    expect(parseFoundingCount(null)).toBeNull();
    expect(parseFoundingCount('142')).toBeNull();
    expect(parseFoundingCount(142)).toBeNull();
    expect(parseFoundingCount(undefined)).toBeNull();
  });

  it('returns null when a field is missing', () => {
    expect(parseFoundingCount({ sold: 1, cap: 300 })).toBeNull();
  });

  it('returns null when a field is non-numeric', () => {
    expect(parseFoundingCount({ sold: '1', cap: 300, remaining: 299 })).toBeNull();
  });

  it('returns null when a field is NaN', () => {
    expect(parseFoundingCount({ sold: Number.NaN, cap: 300, remaining: 299 })).toBeNull();
  });
});

describe('foundingRemainingLabel', () => {
  const someLeft = foundingRemainingLabel({ sold: 3, cap: 10, remaining: 7 });
  const soldOut = foundingRemainingLabel({ sold: 10, cap: 10, remaining: 0 });

  it('returns one line whenever licenses remain, whatever the count', () => {
    expect(foundingRemainingLabel({ sold: 9, cap: 10, remaining: 1 })).toBe(someLeft);
    expect(foundingRemainingLabel({ sold: 142, cap: 300, remaining: 158 })).toBe(someLeft);
    expect(someLeft).toBe('Some founding licenses are still left.');
  });

  it('returns a different sold-out line when remaining is 0', () => {
    expect(soldOut).not.toBe(someLeft);
    expect(soldOut).toBe('Founding is sold out.');
  });

  it('treats negative remaining (oversold) as sold out', () => {
    expect(foundingRemainingLabel({ sold: 11, cap: 10, remaining: -1 })).toBe(soldOut);
  });

  it('never puts the remaining count or the cap into the line', () => {
    for (const count of [
      { sold: 3, cap: 10, remaining: 7 },
      { sold: 142, cap: 300, remaining: 158 },
      { sold: 10, cap: 10, remaining: 0 },
      { sold: 300, cap: 300, remaining: 0 },
      { sold: 11, cap: 10, remaining: -1 },
    ]) {
      expect(foundingRemainingLabel(count)).not.toMatch(/\d/);
    }
  });
});
