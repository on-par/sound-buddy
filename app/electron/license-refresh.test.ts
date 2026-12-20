import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPairSync } from 'crypto';

// Same harness as license.test.ts: point Electron's userData at a per-test
// temp dir so license.json lands in real JSON we can assert against.
let userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir, isPackaged: false },
  BrowserWindow: class {},
}));

import {
  getLicenseState,
  activateLicense,
  getLifetimeCheckedAt,
  isKeyRevokedLocally,
  markKeyRevoked,
  getStoredKey,
  getTesterCheckedAt,
  recordTesterCheck,
  GRACE_DAYS,
  DAY_MS,
  LIFETIME_OFFLINE_GRACE_DAYS,
} from './license';
import { maybeRefreshLicense, shouldAutoRefresh, shouldCheckLifetime } from './license-refresh';
import { signLicenseKey } from '../tests/license-fixture';

const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync('ed25519');

function makeKey(payload: Record<string, unknown>): string {
  return signLicenseKey(payload, testPriv);
}

const NOW = new Date('2026-07-05T12:00:00Z');

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-license-refresh-'));
  process.env.SOUND_BUDDY_LICENSE_PUBKEY = testPub
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
});

afterEach(() => {
  delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
  delete process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH;
  delete process.env.SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS;
  vi.unstubAllGlobals();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('shouldAutoRefresh', () => {
  it('is true for a subscription in grace', () => {
    expect(shouldAutoRefresh({ tier: 'pro', status: 'grace', kind: 'subscription' }, NOW)).toBe(true);
  });

  it('is true for a subscription valid but within the grace-day window of expiry', () => {
    const expiresAt = new Date(NOW.getTime() + (GRACE_DAYS - 1) * DAY_MS).toISOString();
    expect(
      shouldAutoRefresh({ tier: 'pro', status: 'valid', kind: 'subscription', expiresAt }, NOW),
    ).toBe(true);
  });

  it('is false for a subscription valid and far from expiry', () => {
    const expiresAt = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();
    expect(
      shouldAutoRefresh({ tier: 'pro', status: 'valid', kind: 'subscription', expiresAt }, NOW),
    ).toBe(false);
  });

  it('is false for a lifetime key regardless of status', () => {
    expect(shouldAutoRefresh({ tier: 'pro', status: 'valid', kind: 'lifetime' }, NOW)).toBe(false);
  });

  it('is false for trial, expired, invalid, and none states', () => {
    expect(shouldAutoRefresh({ tier: 'pro', status: 'trial' }, NOW)).toBe(false);
    expect(shouldAutoRefresh({ tier: 'free', status: 'trial-expired' }, NOW)).toBe(false);
    expect(
      shouldAutoRefresh({ tier: 'free', status: 'expired', kind: 'subscription' }, NOW),
    ).toBe(false);
    expect(
      shouldAutoRefresh({ tier: 'free', status: 'invalid', kind: 'subscription' }, NOW),
    ).toBe(false);
    expect(shouldAutoRefresh({ tier: 'free', status: 'none' }, NOW)).toBe(false);
  });

  it('is false when expiresAt is missing or unparseable', () => {
    expect(shouldAutoRefresh({ tier: 'pro', status: 'valid', kind: 'subscription' }, NOW)).toBe(false);
    expect(
      shouldAutoRefresh(
        { tier: 'pro', status: 'valid', kind: 'subscription', expiresAt: 'not-a-date' },
        NOW,
      ),
    ).toBe(false);
  });

  it('honors an explicit windowDays override, wider than the GRACE_DAYS default', () => {
    const expiresAt = new Date(NOW.getTime() + 20 * DAY_MS).toISOString();
    const state = { tier: 'pro' as const, status: 'valid' as const, kind: 'subscription' as const, expiresAt };
    expect(shouldAutoRefresh(state, NOW)).toBe(false);
    expect(shouldAutoRefresh(state, NOW, 25)).toBe(true);
  });
});

describe('maybeRefreshLicense', () => {
  it('fetches and activates a renewed key when a subscription is near expiry (renewal is invisible)', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    const currentKey = makeKey({ kind: 'subscription', expiresAt });
    activateLicense(currentKey, NOW);

    const newerExpiresAt = new Date(NOW.getTime() + 35 * DAY_MS).toISOString();
    const newerKey = makeKey({ kind: 'subscription', expiresAt: newerExpiresAt });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ key: newerKey }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://soundbuddy.online/api/license/refresh');
    expect(JSON.parse(init.body)).toEqual({ key: currentKey });

    expect(state.tier).toBe('pro');
    expect(state.expiresAt).toBe(newerExpiresAt);
    expect(getLicenseState(NOW).expiresAt).toBe(newerExpiresAt);
  });

  it('makes no fetch call when the subscription is far from expiry', async () => {
    const expiresAt = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();
    const currentKey = makeKey({ kind: 'subscription', expiresAt });
    activateLicense(currentKey, NOW);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.expiresAt).toBe(expiresAt);
  });

  it('stays quiet on a network error while offline and in grace', async () => {
    const expiredYesterday = new Date(NOW.getTime() - 1 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt: expiredYesterday }), NOW);
    const before = getLicenseState(NOW);
    expect(before.status).toBe('grace');

    const fetchMock = vi.fn().mockRejectedValue(new Error('network unreachable'));
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
    expect(getLicenseState(NOW)).toEqual(before);
  });

  it('stays quiet on a timeout/AbortError while in grace', async () => {
    const expiredYesterday = new Date(NOW.getTime() - 1 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt: expiredYesterday }), NOW);
    const before = getLicenseState(NOW);

    const abortError = new DOMException('The operation was aborted', 'AbortError');
    const fetchMock = vi.fn().mockRejectedValue(abortError);
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
    expect(() => state).not.toThrow();
  });

  it('winds down naturally on a 403 no-active-subscription (canceled)', async () => {
    const expiredYesterday = new Date(NOW.getTime() - 1 * DAY_MS).toISOString();
    const key = makeKey({ kind: 'subscription', expiresAt: expiredYesterday });
    activateLicense(key, NOW);
    const before = getLicenseState(NOW);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: 'no-active-subscription' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state).toEqual(before);
    expect(getLicenseState(NOW)).toEqual(before);
  });

  it('is fully disabled by the kill-switch, even when forced', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH = '1';

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({}, NOW);
    await maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('makes no fetch call when there is no stored key, or only a trial', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // No key, no trial: free tier.
    expect(getLicenseState(NOW).status).toBe('none');
    await maybeRefreshLicense({}, NOW);
    expect(fetchMock).not.toHaveBeenCalled();

    // A trial-only state also has no stored key.
    await maybeRefreshLicense({ force: true }, NOW);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the manual force bypasses the expiry window and activates the returned key', async () => {
    const expiresAt = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);

    const newerExpiresAt = new Date(NOW.getTime() + 60 * DAY_MS).toISOString();
    const newerKey = makeKey({ kind: 'subscription', expiresAt: newerExpiresAt });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ key: newerKey }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.expiresAt).toBe(newerExpiresAt);
  });

  it('does no network call at all when the kill-switch is set, before checking for a key', async () => {
    process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH = '1';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.status).toBe('none');
  });

  it('swallows a body without a usable key ({ status: "lifetime" } shape)', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    const before = getLicenseState(NOW);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'lifetime' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
  });

  it('swallows a JSON parse failure', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    const before = getLicenseState(NOW);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
  });

  it('does not overwrite a still-valid current state when the returned key fails verification', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    const before = getLicenseState(NOW);
    expect(before).toMatchObject({ tier: 'pro', status: 'valid' });

    // Syntactically present but garbage — verifyLicenseKey resolves it to
    // { tier: 'free', status: 'invalid' } rather than throwing.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ key: 'SB1.not-a-real-payload.not-a-real-signature' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
    expect(getLicenseState(NOW)).toEqual(before);
  });

  it('dedupes concurrent calls into a single in-flight network request', async () => {
    const expiresAt = new Date(NOW.getTime() + 5 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);

    const newerExpiresAt = new Date(NOW.getTime() + 35 * DAY_MS).toISOString();
    const newerKey = makeKey({ kind: 'subscription', expiresAt: newerExpiresAt });
    let resolveFetch: (v: unknown) => void = () => {};
    const fetchMock = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Simulates the main-process launch trigger and the renderer's forced
    // paywall-evaluation/manual trigger landing in the same tick.
    const p1 = maybeRefreshLicense({}, NOW);
    const p2 = maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch({ ok: true, status: 200, json: async () => ({ key: newerKey }) });

    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1).toEqual(s2);
    expect(s1.expiresAt).toBe(newerExpiresAt);

    // A subsequent call after the in-flight request settles starts a fresh one.
    const fetchMock2 = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ key: newerKey }) });
    vi.stubGlobal('fetch', fetchMock2);
    await maybeRefreshLicense({ force: true }, NOW);
    expect(fetchMock2).toHaveBeenCalledTimes(1);
  });

  it('honors a SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS override that widens the window', async () => {
    process.env.SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS = String(GRACE_DAYS + 5);
    const expiresAt = new Date(NOW.getTime() + (GRACE_DAYS + 3) * DAY_MS).toISOString();
    const currentKey = makeKey({ kind: 'subscription', expiresAt });
    activateLicense(currentKey, NOW);

    const newerExpiresAt = new Date(NOW.getTime() + 60 * DAY_MS).toISOString();
    const newerKey = makeKey({ kind: 'subscription', expiresAt: newerExpiresAt });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ key: newerKey }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.expiresAt).toBe(newerExpiresAt);
  });

  it('makes no fetch call for the same just-outside-GRACE_DAYS expiry without the override', async () => {
    const expiresAt = new Date(NOW.getTime() + (GRACE_DAYS + 3) * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.expiresAt).toBe(expiresAt);
  });

  it('ignores a non-numeric or zero SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS and falls back to GRACE_DAYS', async () => {
    const expiresAt = new Date(NOW.getTime() + (GRACE_DAYS + 3) * DAY_MS).toISOString();

    for (const invalid of ['not-a-number', '0']) {
      process.env.SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS = invalid;
      activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);

      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const state = await maybeRefreshLicense({}, NOW);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(state.expiresAt).toBe(expiresAt);
    }
  });
});

describe('shouldCheckLifetime', () => {
  it('is true when the key has never been checked (legacy) or the stamp is unparseable', () => {
    expect(shouldCheckLifetime(undefined, NOW)).toBe(true);
    expect(shouldCheckLifetime('not-a-date', NOW)).toBe(true);
  });

  it('is false within a day of the last check, true after', () => {
    const hourAgo = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
    const twoDaysAgo = new Date(NOW.getTime() - 2 * DAY_MS).toISOString();
    expect(shouldCheckLifetime(hourAgo, NOW)).toBe(false);
    expect(shouldCheckLifetime(twoDaysAgo, NOW)).toBe(true);
  });
});

describe('maybeRefreshLicense — lifetime revocation check (v0.9.18+)', () => {
  const ok = (body: unknown) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
  const refused = (status: number, body: unknown) =>
    vi.fn().mockResolvedValue({ ok: false, status, json: async () => body });
  const TWO_DAYS_LATER = new Date(NOW.getTime() + 2 * DAY_MS);

  it('does not call the network again within a day of activation', async () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({}, new Date(NOW.getTime() + 60 * 60 * 1000));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('online and still entitled: keeps Pro and restarts the offline window', async () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    const fetchMock = ok({ status: 'lifetime' });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, TWO_DAYS_LATER);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ key });
    expect(state).toMatchObject({ tier: 'pro', kind: 'lifetime' });
    expect(getLifetimeCheckedAt()).toBe(TWO_DAYS_LATER.toISOString());
  });

  it('online and revoked: drops Pro and flags the key', async () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    vi.stubGlobal('fetch', refused(403, { error: 'revoked' }));

    const state = await maybeRefreshLicense({}, TWO_DAYS_LATER);

    expect(state).toMatchObject({ tier: 'free', status: 'invalid', kind: 'lifetime' });
    expect(getLicenseState(TWO_DAYS_LATER).tier).toBe('free');
    expect(isKeyRevokedLocally(key)).toBe(true);
  });

  it('a forced check (Refresh license) runs even within a day and can revoke', async () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    vi.stubGlobal('fetch', refused(403, { error: 'revoked' }));

    const state = await maybeRefreshLicense({ force: true }, NOW);

    expect(state.tier).toBe('free');
    expect(isKeyRevokedLocally(key)).toBe(true);
  });

  it('offline: keeps Pro and leaves the window untouched', async () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));

    const state = await maybeRefreshLicense({}, TWO_DAYS_LATER);

    expect(state.tier).toBe('pro');
    expect(getLifetimeCheckedAt()).toBe(NOW.toISOString());
  });

  it('a non-revocation refusal (e.g. 401, 429, 5xx) neither revokes nor restarts the window', async () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    for (const [status, body] of [
      [401, { error: 'invalid_signature' }],
      [429, { error: 'rate_limited' }],
      [503, {}],
    ] as const) {
      vi.stubGlobal('fetch', refused(status, body));
      const state = await maybeRefreshLicense({}, TWO_DAYS_LATER);
      expect(state.tier).toBe('pro');
    }
    expect(isKeyRevokedLocally(key)).toBe(false);
    expect(getLifetimeCheckedAt()).toBe(NOW.toISOString());
  });

  it('a 200 without the lifetime status does not count as a check', async () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    vi.stubGlobal('fetch', ok({ unexpected: true }));

    await maybeRefreshLicense({}, TWO_DAYS_LATER);

    expect(getLifetimeCheckedAt()).toBe(NOW.toISOString());
  });

  it('past the offline window, the next successful check restores Pro', async () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const past = new Date(NOW.getTime() + (LIFETIME_OFFLINE_GRACE_DAYS + 5) * DAY_MS);
    expect(getLicenseState(past).tier).toBe('free');
    vi.stubGlobal('fetch', ok({ status: 'lifetime' }));

    const state = await maybeRefreshLicense({}, past);

    expect(state.tier).toBe('pro');
  });

  it('a key already flagged revoked is not sent again', async () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    markKeyRevoked(key);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({ force: true }, TWO_DAYS_LATER);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a forced refresh with a stored key that fails verification makes no call', async () => {
    fs.writeFileSync(path.join(userDataDir, 'license.json'), JSON.stringify({ key: 'SB1.not.valid' }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the kill-switch disables the lifetime check too', async () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH = '1';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({ force: true }, TWO_DAYS_LATER);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('maybeRefreshLicense — tester key status check (TL-9 slice 2)', () => {
  const ok = (body: unknown) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
  const refused = (status: number, body: unknown) =>
    vi.fn().mockResolvedValue({ ok: false, status, json: async () => body });
  const FAR = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();
  const testerKey = (expiresAt = FAR, jti = 'tester-1') =>
    makeKey({ kind: 'subscription', expiresAt, typ: 'tester', jti, email: 't@example.test' });
  const readFile = () => JSON.parse(fs.readFileSync(path.join(userDataDir, 'license.json'), 'utf8'));

  it('entitled: posts only the key, keeps Pro and the same key, and stamps the check', async () => {
    const key = testerKey();
    activateLicense(key, NOW);
    const fetchMock = ok({ status: 'tester' });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ key });
    expect(state).toMatchObject({ tier: 'pro', status: 'valid', kind: 'subscription' });
    expect(getStoredKey()).toBe(key);
    expect(getTesterCheckedAt()).toBe(NOW.toISOString());
  });

  it('checks at most once a day automatically, any time when forced', async () => {
    activateLicense(testerKey(), NOW);
    recordTesterCheck(NOW);
    const fetchMock = ok({ status: 'tester' });
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({}, new Date(NOW.getTime() + 60 * 60 * 1000));
    expect(fetchMock).not.toHaveBeenCalled();

    await maybeRefreshLicense({ force: true }, new Date(NOW.getTime() + 60 * 60 * 1000));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await maybeRefreshLicense({}, new Date(NOW.getTime() + 2 * DAY_MS));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('403 revoked: records the key hash, drops Pro, and the key stays off offline afterwards', async () => {
    const key = testerKey();
    activateLicense(key, NOW);
    vi.stubGlobal('fetch', refused(403, { error: 'revoked' }));

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toMatchObject({ tier: 'free', status: 'invalid', kind: 'subscription' });
    expect(isKeyRevokedLocally(key)).toBe(true);
    expect(readFile().revokedKeyHashes).toHaveLength(1);

    const offline = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', offline);
    const later = await maybeRefreshLicense({ force: true }, new Date(NOW.getTime() + 2 * DAY_MS));
    expect(later.tier).toBe('free');
    expect(offline).not.toHaveBeenCalled(); // an already revoked key is not sent again
    expect(activateLicense(key, NOW).tier).toBe('free');
  });

  it('a tester key one day past expiresAt is expired with no grace (slice 3) and is not sent', async () => {
    const key = testerKey(new Date(NOW.getTime() - DAY_MS).toISOString());
    fs.writeFileSync(path.join(userDataDir, 'license.json'), JSON.stringify({ key }));
    expect(getLicenseState(NOW)).toMatchObject({ tier: 'free', status: 'expired', typ: 'tester' });
    const fetchMock = refused(403, { error: 'revoked' });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({}, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.tier).toBe('free');
    expect(isKeyRevokedLocally(key)).toBe(false);
  });

  it('403 expired: keeps the current state, records nothing, and does not lock anything', async () => {
    // The Mac still sees the key as valid (e.g. a clock behind the server's).
    const key = testerKey(new Date(NOW.getTime() + DAY_MS).toISOString());
    fs.writeFileSync(path.join(userDataDir, 'license.json'), JSON.stringify({ key, trialStartedAt: NOW.toISOString() }));
    const before = getLicenseState(NOW);
    vi.stubGlobal('fetch', refused(403, { error: 'expired' }));

    const state = await maybeRefreshLicense({}, NOW);

    expect(state).toEqual(before);
    expect(isKeyRevokedLocally(key)).toBe(false);
    expect(getStoredKey()).toBe(key);
    expect(getTesterCheckedAt()).toBeUndefined();
    expect(readFile().trialStartedAt).toBe(NOW.toISOString());
  });

  it('network failure or timeout: keeps state, never throws, records nothing', async () => {
    const key = testerKey();
    activateLicense(key, NOW);
    for (const err of [new TypeError('fetch failed'), Object.assign(new Error('timeout'), { name: 'TimeoutError' })]) {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));
      const state = await maybeRefreshLicense({ force: true }, NOW);
      expect(state).toMatchObject({ tier: 'pro', status: 'valid' });
      expect(isKeyRevokedLocally(key)).toBe(false);
      expect(getTesterCheckedAt()).toBeUndefined();
    }
  });

  it('other refusals (401, 403 invalid_grant, 429, 5xx) and a 200 without the tester status change nothing', async () => {
    const key = testerKey();
    activateLicense(key, NOW);
    const responses = [
      refused(401, { error: 'invalid_signature' }),
      refused(403, { error: 'invalid_grant' }),
      refused(429, { error: 'rate_limited' }),
      refused(503, {}),
      ok({ status: 'lifetime' }),
    ];
    for (const fetchMock of responses) {
      vi.stubGlobal('fetch', fetchMock);
      const state = await maybeRefreshLicense({ force: true }, NOW);
      expect(state.tier).toBe('pro');
    }
    expect(isKeyRevokedLocally(key)).toBe(false);
    expect(getTesterCheckedAt()).toBeUndefined();
  });

  it('never swaps in a key from the response, even near expiry where a subscription would renew', async () => {
    const key = testerKey(new Date(NOW.getTime() + DAY_MS).toISOString());
    activateLicense(key, NOW);
    const minted = makeKey({ kind: 'subscription', expiresAt: new Date(NOW.getTime() + 90 * DAY_MS).toISOString() });
    vi.stubGlobal('fetch', ok({ key: minted }));

    const state = await maybeRefreshLicense({}, NOW);

    expect(getStoredKey()).toBe(key);
    expect(state.expiresAt).toBe(new Date(NOW.getTime() + DAY_MS).toISOString());
  });

  it('a tester key that no longer grants Pro makes no request, even when forced, and changes nothing', async () => {
    const key = testerKey(NOW.toISOString());
    const file = path.join(userDataDir, 'license.json');
    fs.writeFileSync(file, JSON.stringify({ key }));
    const before = getLicenseState(NOW);
    expect(before.tier).toBe('free');
    const fileBefore = fs.readFileSync(file, 'utf8');
    const fetchMock = ok({ key: makeKey({ kind: 'subscription', expiresAt: FAR }) });
    vi.stubGlobal('fetch', fetchMock);

    const state = await maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state).toEqual(before);
    expect(fs.readFileSync(file, 'utf8')).toBe(fileBefore);
  });

  it('the kill-switch disables the tester check too', async () => {
    activateLicense(testerKey(), NOW);
    process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH = '1';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await maybeRefreshLicense({ force: true }, NOW);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a plain subscription key (no typ) still takes the renewal path, not the tester check', async () => {
    const key = makeKey({ kind: 'subscription', expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString() });
    activateLicense(key, NOW);
    const renewed = makeKey({ kind: 'subscription', expiresAt: new Date(NOW.getTime() + 31 * DAY_MS).toISOString() });
    vi.stubGlobal('fetch', ok({ key: renewed }));

    const state = await maybeRefreshLicense({}, NOW);

    expect(getStoredKey()).toBe(renewed);
    expect(state.tier).toBe('pro');
    expect(getTesterCheckedAt()).toBeUndefined();
  });
});
