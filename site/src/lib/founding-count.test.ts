import { describe, expect, it, vi } from 'vitest';
import {
  FOUNDING_COUNT_ENDPOINT,
  foundingRemainingLabel,
  loadFoundingLabel,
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

  // Deploy-order safety: the site and the Worker deploy separately, in either
  // order. Until the status-only Worker is live, the old Worker still sends
  // { sold, cap, remaining }; the reader maps it to a status and keeps no count.
  describe('old Worker numeric shape (deploy-order safety)', () => {
    it('maps remaining > 0 to some_left and keeps no count', () => {
      const parsed = parseFoundingCount({ sold: 3, cap: 10, remaining: 7 });
      expect(parsed).toEqual({ status: 'some_left' });
      expect(Object.keys(parsed!)).toEqual(['status']);
    });

    it('maps the last seat (remaining 1) to some_left', () => {
      expect(parseFoundingCount({ sold: 9, cap: 10, remaining: 1 })).toEqual({ status: 'some_left' });
    });

    it('maps remaining 0 to sold_out', () => {
      expect(parseFoundingCount({ sold: 10, cap: 10, remaining: 0 })).toEqual({ status: 'sold_out' });
    });

    it('maps a negative remaining (oversold) to sold_out', () => {
      expect(parseFoundingCount({ sold: 11, cap: 10, remaining: -1 })).toEqual({ status: 'sold_out' });
    });

    it('rejects a numeric body with a missing or non-finite field', () => {
      expect(parseFoundingCount({ sold: 3, cap: 10 })).toBeNull();
      expect(parseFoundingCount({ sold: 3, cap: 10, remaining: '7' })).toBeNull();
      expect(parseFoundingCount({ sold: 3, cap: Number.NaN, remaining: 7 })).toBeNull();
      expect(parseFoundingCount({ sold: Number.POSITIVE_INFINITY, cap: 10, remaining: 7 })).toBeNull();
    });

    it('a valid status wins over numeric fields in the same body', () => {
      expect(parseFoundingCount({ status: 'sold_out', sold: 3, cap: 10, remaining: 7 })).toEqual({ status: 'sold_out' });
    });

    it('an unknown status falls back to valid numeric fields', () => {
      expect(parseFoundingCount({ status: 'few_left', sold: 10, cap: 10, remaining: 0 })).toEqual({ status: 'sold_out' });
    });

    it('renders the same numberless labels from the old shape as from the new one', () => {
      expect(foundingRemainingLabel(parseFoundingCount({ sold: 3, cap: 10, remaining: 7 })!)).toBe(
        foundingRemainingLabel({ status: 'some_left' }),
      );
      expect(foundingRemainingLabel(parseFoundingCount({ sold: 10, cap: 10, remaining: 0 })!)).toBe(
        foundingRemainingLabel({ status: 'sold_out' }),
      );
    });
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

describe('loadFoundingLabel', () => {
  const SECRET_BODY = 'do-not-log-me';

  async function load(fetchImpl: () => Promise<Response>) {
    const warn = vi.fn();
    const fetchMock = vi.fn(fetchImpl);
    const label = await loadFoundingLabel(fetchMock as unknown as typeof fetch, warn);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(FOUNDING_COUNT_ENDPOINT);
    return { label, warnings: warn.mock.calls.map(([line]) => line) };
  }

  it('returns the label for a valid status and logs nothing', async () => {
    const { label, warnings } = await load(async () => Response.json({ status: 'some_left' }));
    expect(label).toBe(foundingRemainingLabel({ status: 'some_left' }));
    expect(warnings).toEqual([]);
  });

  it('logs only the HTTP status when the request is refused', async () => {
    const { label, warnings } = await load(async () => new Response(SECRET_BODY, { status: 503 }));
    expect(label).toBeNull();
    expect(warnings).toEqual(['[founding-count] HTTP 503']);
  });

  it('logs one line, without the body, when a 200 body has an unknown shape', async () => {
    const { label, warnings } = await load(async () => Response.json({ status: SECRET_BODY }));
    expect(label).toBeNull();
    expect(warnings).toEqual(['[founding-count] HTTP 200 unrecognized body']);
  });

  it('logs only the error name when the network or JSON parse fails', async () => {
    const network = await load(async () => { throw new TypeError(SECRET_BODY); });
    expect(network).toEqual({ label: null, warnings: ['[founding-count] TypeError'] });
    const parse = await load(async () => new Response(SECRET_BODY));
    expect(parse).toEqual({ label: null, warnings: ['[founding-count] SyntaxError'] });
  });

  it('logs a fixed name when something other than an Error is thrown', async () => {
    const { label, warnings } = await load(() => Promise.reject(SECRET_BODY));
    expect(label).toBeNull();
    expect(warnings).toEqual(['[founding-count] unknown error']);
  });
});
