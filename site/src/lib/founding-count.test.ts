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
  it('accepts both statuses the Worker sends', () => {
    expect(parseFoundingCount({ status: 'some_left' })).toEqual({ status: 'some_left' });
    expect(parseFoundingCount({ status: 'sold_out' })).toEqual({ status: 'sold_out' });
  });

  it('keeps only the status: no cap, sold, or remaining fields survive parsing', () => {
    const parsed = parseFoundingCount({ status: 'some_left', sold: 3, cap: 10, remaining: 7 });
    expect(parsed).toEqual({ status: 'some_left' });
    expect(Object.keys(parsed!)).toEqual(['status']);
  });

  it('rejects the retired numeric shape, so the page never renders from counts', () => {
    expect(parseFoundingCount({ sold: 3, cap: 10, remaining: 7 })).toBeNull();
  });

  it('returns null for a non-object body', () => {
    expect(parseFoundingCount(null)).toBeNull();
    expect(parseFoundingCount('some_left')).toBeNull();
    expect(parseFoundingCount(142)).toBeNull();
    expect(parseFoundingCount(undefined)).toBeNull();
  });

  it('returns null for an unknown or non-string status', () => {
    expect(parseFoundingCount({ status: 'few_left' })).toBeNull();
    expect(parseFoundingCount({ status: '' })).toBeNull();
    expect(parseFoundingCount({ status: 1 })).toBeNull();
    expect(parseFoundingCount({})).toBeNull();
  });
});

describe('foundingRemainingLabel', () => {
  const someLeft = foundingRemainingLabel({ status: 'some_left' });
  const soldOut = foundingRemainingLabel({ status: 'sold_out' });

  it('says some are left while the Worker reports some_left', () => {
    expect(someLeft).toBe('Some founding licenses are still left.');
  });

  it('says sold out when the Worker reports sold_out', () => {
    expect(soldOut).toBe('Founding is sold out.');
  });

  it('makes no numbered scarcity claim in either state', () => {
    expect(someLeft).not.toMatch(/\d/);
    expect(soldOut).not.toMatch(/\d/);
  });
});
