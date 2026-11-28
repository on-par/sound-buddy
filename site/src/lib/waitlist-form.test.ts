import { describe, expect, it, vi } from 'vitest';
import {
  buildWaitlistPayload,
  IOS_NOTIFY_SUCCESS_MESSAGE,
  submitWaitlist,
  waitlistOutcome,
  WAITLIST_ENDPOINT,
  WAITLIST_ERROR_MESSAGE,
  WAITLIST_INVALID_EMAIL_MESSAGE,
  WAITLIST_RATE_LIMIT_MESSAGE,
  WAITLIST_SUCCESS_MESSAGE,
} from './waitlist-form';

const IOS_SUCCESS = IOS_NOTIFY_SUCCESS_MESSAGE;
const OK_STATUS = 200;
const BAD_REQUEST_STATUS = 400;
const RATE_LIMITED_STATUS = 429;
const SERVER_ERROR_STATUS = 500;
const RATE_LIMIT_MAX_REQUESTS = 10;

describe('buildWaitlistPayload', () => {
  it('trims a padded email and omits churchName when the second arg is empty', () => {
    expect(buildWaitlistPayload('  a@b.com  ', '')).toEqual({ email: 'a@b.com' });
  });

  it('trims a padded churchName and includes it, trimmed, when non-blank', () => {
    expect(buildWaitlistPayload('a@b.com', '  First Baptist  ')).toEqual({
      email: 'a@b.com',
      churchName: 'First Baptist',
    });
  });

  it('omits churchName when it is whitespace-only', () => {
    expect(buildWaitlistPayload('a@b.com', '   ')).toEqual({ email: 'a@b.com' });
  });
});

describe('waitlistOutcome', () => {
  it('maps a 2xx to the success state and message', () => {
    expect(waitlistOutcome(OK_STATUS, { status: 'ok' })).toEqual({ state: 'success', message: WAITLIST_SUCCESS_MESSAGE });
  });

  it('uses a caller-supplied success message', () => {
    expect(waitlistOutcome(OK_STATUS, null, IOS_SUCCESS)).toEqual({ state: 'success', message: IOS_SUCCESS });
  });

  it('maps a 400 on the email field to the invalid-email message', () => {
    expect(waitlistOutcome(BAD_REQUEST_STATUS, { error: 'invalid_field', field: 'email' })).toEqual({
      state: 'error',
      message: WAITLIST_INVALID_EMAIL_MESSAGE,
    });
  });

  it('maps a 429 to the rate-limit message', () => {
    expect(waitlistOutcome(RATE_LIMITED_STATUS, { error: 'rate_limited' })).toEqual({
      state: 'error',
      message: WAITLIST_RATE_LIMIT_MESSAGE,
    });
  });

  it('maps a 400 on another field to the generic error', () => {
    expect(waitlistOutcome(BAD_REQUEST_STATUS, { error: 'invalid_field', field: 'churchName' }).message).toBe(WAITLIST_ERROR_MESSAGE);
  });

  it('maps a 5xx, a missing body, and a network failure (null status) to the generic error', () => {
    expect(waitlistOutcome(SERVER_ERROR_STATUS, null).message).toBe(WAITLIST_ERROR_MESSAGE);
    expect(waitlistOutcome(BAD_REQUEST_STATUS, 'not an object').message).toBe(WAITLIST_ERROR_MESSAGE);
    expect(waitlistOutcome(null, null)).toEqual({ state: 'error', message: WAITLIST_ERROR_MESSAGE });
  });

  it('tells the user what to do next in every error message', () => {
    expect(WAITLIST_INVALID_EMAIL_MESSAGE).toMatch(/try again/i);
    expect(WAITLIST_RATE_LIMIT_MESSAGE).toMatch(/wait a minute/i);
    expect(WAITLIST_ERROR_MESSAGE).toContain('support@soundbuddy.online');
  });
});

describe('submitWaitlist', () => {
  it('POSTs the trimmed JSON payload to /api/waitlist', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: OK_STATUS }));
    await submitWaitlist(fetchImpl, ' a@b.com ', ' Grace ');
    expect(fetchImpl).toHaveBeenCalledWith(WAITLIST_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', churchName: 'Grace' }),
    });
  });

  it('returns the generic error when fetch rejects', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await submitWaitlist(fetchImpl, 'a@b.com', '')).toEqual({ state: 'error', message: WAITLIST_ERROR_MESSAGE });
  });

  it('still maps the status when the response body is not JSON', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>', { status: RATE_LIMITED_STATUS }));
    expect((await submitWaitlist(fetchImpl, 'a@b.com', '')).message).toBe(WAITLIST_RATE_LIMIT_MESSAGE);
  });
});

describe('IOS_NOTIFY_SUCCESS_MESSAGE', () => {
  it('promises a TestFlight email with no App Store date or price', () => {
    expect(IOS_NOTIFY_SUCCESS_MESSAGE).toContain('TestFlight');
    expect(IOS_NOTIFY_SUCCESS_MESSAGE).not.toMatch(/App Store|\$|coming soon|\bPro\b/i);
  });
});

describe('WAITLIST_ENDPOINT', () => {
  it('is /api/waitlist', () => {
    expect(WAITLIST_ENDPOINT).toBe('/api/waitlist');
  });
});

type WorkerHandler = (request: Request, env: unknown, ctx: unknown) => Promise<Response>;

async function loadWorkerHandler(): Promise<WorkerHandler> {
  const handlerUrl = new URL('../../../worker/src/handlers/waitlist.ts', import.meta.url).href;
  const mod = (await import(handlerUrl)) as { handleWaitlistSignup: WorkerHandler };
  return mod.handleWaitlistSignup;
}

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function workerBackedFetch(handler: WorkerHandler, kv: ReturnType<typeof memoryKv>): typeof fetch {
  const env = { WAITLIST_KV: kv };
  const ctx = { waitUntil: () => undefined };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), 'https://soundbuddy.online'), {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), 'CF-Connecting-IP': '203.0.113.7' },
    });
    return handler(request, env, ctx);
  }) as typeof fetch;
}

describe('end to end against the real /api/waitlist worker handler', () => {
  it('stores a valid signup and renders the success message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kv = memoryKv();
    const fetchImpl = workerBackedFetch(await loadWorkerHandler(), kv);
    const outcome = await submitWaitlist(fetchImpl, ' Tech@Grace.org ', 'Grace Chapel', IOS_SUCCESS);
    expect(outcome).toEqual({ state: 'success', message: IOS_SUCCESS });
    const stored = JSON.parse(kv.store.get('waitlist:tech@grace.org') ?? '{}');
    expect(stored).toMatchObject({ email: 'tech@grace.org', churchName: 'Grace Chapel', status: 'waitlist' });
  });

  it('renders the invalid-email message when the worker rejects the address', async () => {
    const kv = memoryKv();
    const fetchImpl = workerBackedFetch(await loadWorkerHandler(), kv);
    expect(await submitWaitlist(fetchImpl, 'a@b', '')).toEqual({ state: 'error', message: WAITLIST_INVALID_EMAIL_MESSAGE });
    expect([...kv.store.keys()].some((k) => k.startsWith('waitlist:'))).toBe(false);
  });

  it('renders the rate-limit message once the worker starts returning 429', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kv = memoryKv();
    const fetchImpl = workerBackedFetch(await loadWorkerHandler(), kv);
    for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
      await submitWaitlist(fetchImpl, `user${i}@grace.org`, '');
    }
    expect(await submitWaitlist(fetchImpl, 'late@grace.org', '')).toEqual({
      state: 'error',
      message: WAITLIST_RATE_LIMIT_MESSAGE,
    });
  });
});
