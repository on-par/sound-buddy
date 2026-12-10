import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPairSync, KeyObject } from 'crypto';

// Point Electron's userData at a per-test temp dir so license.json lands in
// real JSON we can assert against (same harness as settings.test.ts).
let userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  BrowserWindow: class {},
}));

// Partial mock: writeFileSync/rmSync delegate to the real implementation by
// default (vi.fn wrapping actual) so every existing real-fs test keeps
// working, but individual tests can force a failure with
// mockImplementationOnce — vi.spyOn can't do this because Node's ESM fs
// namespace is non-configurable.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

import {
  verifyLicenseKey,
  getLicenseState,
  activateLicense,
  removeLicense,
  ensureTrialStarted,
  isEntitled,
  licensePublicKey,
  getStoredKey,
  getLifetimeCheckedAt,
  recordLifetimeCheck,
  markKeyRevoked,
  isKeyRevokedLocally,
  isTesterKey,
  getTesterCheckedAt,
  recordTesterCheck,
  licenseActivatedPlan,
  GRACE_DAYS,
  TRIAL_DAYS,
  LIFETIME_OFFLINE_GRACE_DAYS,
} from './license';
import { signLicenseKey } from '../tests/license-fixture';

const licenseFile = () => path.join(userDataDir, 'license.json');

// The pre-#564 DEV signing key that EMBEDDED_PUBLIC_KEY_PEM shipped until the
// production keypair replaced it. Pinned here as a regression guard — the base64
// body may only ever appear in this file (the retired-key grep excludes it).
const RETIRED_DEV_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA19ANezS8KTFwY4NWqH/V8A3qyKR+28cEqXb7018NEWk=
-----END PUBLIC KEY-----`;
const RETIRED_DEV_KEY_B64 = 'MCowBQYDK2VwAyEA19ANezS8KTFwY4NWqH/V8A3qyKR+28cEqXb7018NEWk=';

// A real license SIGNED BY THE PRODUCTION PRIVATE KEY (#1163) — the safety net
// ADR-0016 calls for. It is an ALREADY-EXPIRED subscription (expiresAt
// 2026-02-01), so the signature is authentic yet the key grants no Pro tier and
// cannot be redeemed from the repo. If EMBEDDED_PUBLIC_KEY_PEM is ever pasted
// wrong, this vector stops verifying and this test fails — which is the point.
// Rotating the signing key (ADR-0016 config append) means regenerating this.
const PRODUCTION_SIGNED_VECTOR =
  'SB1.eyJraW5kIjoic3Vic2NyaXB0aW9uIiwiZW1haWwiOiJzYW1wbGVAc291bmRidWRkeS5pbnZhbGlkIiwiaXNzdWVkQXQiOiIyMDI2LTAxLTAxVDAwOjAwOjAwLjAwMFoiLCJleHBpcmVzQXQiOiIyMDI2LTAyLTAxVDAwOjAwOjAwLjAwMFoiLCJpc3MiOiJzb3VuZGJ1ZGR5Lm9ubGluZSIsImtpZCI6InNiLXNpZ24tMjAyNi0wOCIsImp0aSI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMCIsInN1YiI6InN1Yl9zYW1wbGVfZXhwaXJlZCJ9.VmvpJZbaPsKJCLHPANMpcU-Gm2YRX_Q8eJnzmvwTwWtF2gctT3IWJgF7F4WtT7fLngJpileTLZ3cpPk-TdstAg';

// Test signing keypair — the module verifies against it via the
// SOUND_BUDDY_LICENSE_PUBKEY override (same override the e2e specs use).
const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync('ed25519');
const { privateKey: wrongPriv } = generateKeyPairSync('ed25519');

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign a license key with this file's test keypair (shared fixture signer). */
function makeKey(payload: Record<string, unknown>, priv: KeyObject = testPriv): string {
  return signLicenseKey(payload, priv);
}

const NOW = new Date('2026-07-05T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const future = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-license-'));
  process.env.SOUND_BUDDY_LICENSE_PUBKEY = testPub
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
});

afterEach(() => {
  delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('licensePublicKey', () => {
  it('parses the embedded public key when no env override is set', () => {
    // Guards the production-key swap: a bad paste of EMBEDDED_PUBLIC_KEY_PEM
    // would reject every real customer key while all other tests stay green
    // (they verify against throwaway test keypairs via the env override).
    delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
    expect(licensePublicKey().asymmetricKeyType).toBe('ed25519');
  });

  it('the embedded key is the production key, not the retired DEV key (#564)', () => {
    // #564 shipped the production signing keypair; the retired DEV key must be
    // gone from EMBEDDED_PUBLIC_KEY_PEM. Reverting to it would invalidate every
    // license minted by the live webhook, so this pins the swap in CI. The base64
    // body (RETIRED_DEV_KEY_B64) is the pre-#564 embedded value; it may only
    // appear here, never in EMBEDDED_PUBLIC_KEY_PEM.
    delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
    const embedded = licensePublicKey().export({ type: 'spki', format: 'pem' } as const).toString();
    expect(embedded).not.toBe(RETIRED_DEV_KEY_PEM);
    expect(embedded).not.toContain(RETIRED_DEV_KEY_B64);
  });

  it('parses a PEM-formatted env override, not just base64 DER', () => {
    process.env.SOUND_BUDDY_LICENSE_PUBKEY = testPub.export({ type: 'spki', format: 'pem' }).toString();
    expect(licensePublicKey().asymmetricKeyType).toBe('ed25519');
  });

  it('the embedded production key verifies a production-signed license (#1163)', () => {
    // Force the embedded production key path (no test-key override), then verify a
    // license actually signed by the production private key. "Verification succeeds"
    // means the Ed25519 signature checks out — proven by the resolved status being
    // 'expired' (decode + signature-verify + payload-parse all passed, then resolved
    // past grace), NOT 'invalid' (what a wrong embedded key or tampered signature
    // gives via invalid('Invalid signature')). The vector is deliberately expired so
    // it is authentic without being a redeemable Pro key.
    delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
    const state = verifyLicenseKey(PRODUCTION_SIGNED_VECTOR, NOW);
    expect(state.status).toBe('expired');
    expect(state.tier).toBe('free');
    expect(state.error).toBeUndefined();
  });
});

describe('verifyLicenseKey', () => {
  it('accepts a valid subscription key', () => {
    const state = verifyLicenseKey(
      makeKey({ kind: 'subscription', email: 'a@b.c', expiresAt: future }),
      NOW,
    );
    expect(state).toMatchObject({ tier: 'pro', status: 'valid', kind: 'subscription', email: 'a@b.c' });
  });

  it('accepts a lifetime key and skips expiry entirely (#90)', () => {
    // Even a nonsensical past expiresAt is ignored for lifetime keys.
    const state = verifyLicenseKey(
      makeKey({ kind: 'lifetime', expiresAt: '2000-01-01T00:00:00Z' }),
      NOW,
    );
    expect(state).toMatchObject({ tier: 'pro', status: 'valid', kind: 'lifetime' });
    expect(state.expiresAt).toBeUndefined();
  });

  it('grants a 7-day grace period after subscription expiry', () => {
    const expiredYesterday = new Date(NOW.getTime() - 1 * DAY_MS).toISOString();
    const state = verifyLicenseKey(makeKey({ kind: 'subscription', expiresAt: expiredYesterday }), NOW);
    expect(state.tier).toBe('pro');
    expect(state.status).toBe('grace');
    expect(Date.parse(state.graceEndsAt!)).toBe(Date.parse(expiredYesterday) + GRACE_DAYS * DAY_MS);
  });

  it('reverts to free once the grace period ends', () => {
    const expiredLongAgo = new Date(NOW.getTime() - (GRACE_DAYS + 1) * DAY_MS).toISOString();
    const state = verifyLicenseKey(makeKey({ kind: 'subscription', expiresAt: expiredLongAgo }), NOW);
    expect(state).toMatchObject({ tier: 'free', status: 'expired' });
  });

  it('rejects a key signed by the wrong private key', () => {
    const state = verifyLicenseKey(
      makeKey({ kind: 'subscription', expiresAt: future }, wrongPriv),
      NOW,
    );
    expect(state).toMatchObject({ tier: 'free', status: 'invalid' });
  });

  it('rejects a tampered payload', () => {
    const good = makeKey({ kind: 'subscription', expiresAt: future });
    const [prefix, , sig] = good.split('.');
    const forged = b64url(Buffer.from(JSON.stringify({ kind: 'lifetime' })));
    const state = verifyLicenseKey(`${prefix}.${forged}.${sig}`, NOW);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid' });
  });

  it.each(['', 'garbage', 'SB1.only-two', 'XX9.a.b'])('rejects malformed input %j', (key) => {
    const state = verifyLicenseKey(key, NOW);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid' });
    expect(state.error).toBeTruthy();
  });

  it('rejects an unknown kind and a subscription without expiry', () => {
    expect(verifyLicenseKey(makeKey({ kind: 'trial' }), NOW).status).toBe('invalid');
    expect(verifyLicenseKey(makeKey({ kind: 'subscription' }), NOW).status).toBe('invalid');
  });
});

describe('license store (license.json)', () => {
  it('reports free/none when no license.json exists — app fully works unlicensed', () => {
    expect(getLicenseState(NOW)).toEqual({ tier: 'free', status: 'none' });
  });

  it('activateLicense persists a valid key and getLicenseState re-verifies it', () => {
    const key = makeKey({ kind: 'subscription', expiresAt: future });
    const state = activateLicense(key, NOW);
    expect(state.status).toBe('valid');
    expect(JSON.parse(fs.readFileSync(licenseFile(), 'utf8'))).toEqual({ key });
    expect(getLicenseState(NOW).tier).toBe('pro');
  });

  it('does NOT persist an invalid or expired key, and never clobbers a stored one', () => {
    const good = makeKey({ kind: 'lifetime' });
    activateLicense(good, NOW);

    const expired = makeKey({
      kind: 'subscription',
      expiresAt: new Date(NOW.getTime() - 30 * DAY_MS).toISOString(),
    });
    expect(activateLicense(expired, NOW).status).toBe('expired');
    expect(activateLicense('garbage', NOW).status).toBe('invalid');

    // The lifetime key is still what's stored — the app stays Pro.
    expect(JSON.parse(fs.readFileSync(licenseFile(), 'utf8')).key).toBe(good);
    expect(getLicenseState(NOW).status).toBe('valid');
  });

  it('a stored key that ages past expiry rolls to grace, then free, on read', () => {
    const expiresAt = new Date(NOW.getTime() + 1 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);

    expect(getLicenseState(NOW).status).toBe('valid');
    expect(getLicenseState(new Date(NOW.getTime() + 2 * DAY_MS)).status).toBe('grace');
    expect(getLicenseState(new Date(NOW.getTime() + 30 * DAY_MS))).toMatchObject({
      tier: 'free',
      status: 'expired',
    });
  });

  it('removeLicense deletes the file and reverts to free (idempotent)', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    expect(removeLicense()).toEqual({ tier: 'free', status: 'none' });
    expect(fs.existsSync(licenseFile())).toBe(false);
    expect(removeLicense().status).toBe('none');
  });

  it('treats a corrupt license.json as free, not a crash', () => {
    fs.writeFileSync(licenseFile(), 'not json');
    expect(getLicenseState(NOW).tier).toBe('free');
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: 42 }));
    expect(getLicenseState(NOW)).toEqual({ tier: 'free', status: 'none' });
  });
});

describe('getStoredKey', () => {
  it('returns undefined when no license.json exists', () => {
    expect(getStoredKey()).toBeUndefined();
  });

  it('returns the stored key string when one is present', () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    expect(getStoredKey()).toBe(key);
  });
});

describe('write/delete failures are logged and propagate correctly', () => {
  // mockImplementationOnce queues a single failing call; every other call in
  // the file falls through to the real fs.writeFileSync/rmSync set as the
  // mock's default implementation (see the top-of-file vi.mock('fs', ...)).

  it('ensureTrialStarted logs and continues when the write fails', () => {
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    const state = ensureTrialStarted(NOW);
    // Trial write failed, but getLicenseState still resolves (falls back to free).
    expect(state).toEqual({ tier: 'free', status: 'none' });
  });

  it('activateLicense rethrows when the write fails', () => {
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(() => activateLicense(makeKey({ kind: 'lifetime' }), NOW)).toThrow(/EACCES/);
  });

  it('removeLicense rethrows when the delete fails (no trial stamp)', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    vi.mocked(fs.rmSync).mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy');
    });

    expect(() => removeLicense(NOW)).toThrow(/EBUSY/);
  });

  it('removeLicense rethrows when rewriting the trial-only stamp fails', () => {
    ensureTrialStarted(NOW);
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(() => removeLicense(NOW)).toThrow(/EACCES/);
  });
});

describe('first-launch trial (#61)', () => {
  const readStore = () => JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));
  const days = (n: number) => new Date(NOW.getTime() + n * DAY_MS);

  it('stamps trialStartedAt on first launch and grants Pro for 14 days', () => {
    const state = ensureTrialStarted(NOW);
    expect(state).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(readStore()).toEqual({ trialStartedAt: NOW.toISOString() });
    // trialEndsAt is exactly TRIAL_DAYS out.
    expect(Date.parse(state.trialEndsAt!)).toBe(NOW.getTime() + TRIAL_DAYS * DAY_MS);
    // Every Pro feature is unlocked during the trial.
    expect(isEntitled('live-monitoring', NOW)).toBe(true);
  });

  it('is idempotent — a second launch does not reset the clock', () => {
    ensureTrialStarted(NOW);
    ensureTrialStarted(days(5)); // returning user, 5 days in
    expect(readStore()).toEqual({ trialStartedAt: NOW.toISOString() });
    expect(getLicenseState(days(5)).status).toBe('trial');
  });

  it('rolls to trial-expired (free) once 14 days elapse, report card still free', () => {
    ensureTrialStarted(NOW);
    expect(getLicenseState(days(TRIAL_DAYS - 1)).status).toBe('trial');
    const after = getLicenseState(days(TRIAL_DAYS + 1));
    expect(after).toMatchObject({ tier: 'free', status: 'trial-expired' });
    for (const f of ['saved-rigs', 'live-monitoring', 'virtual-soundcheck', 'ai-narrative', 'custom-eq-curves']) {
      expect(isEntitled(f, days(TRIAL_DAYS + 1))).toBe(false);
    }
    expect(isEntitled('report-card', days(TRIAL_DAYS + 1))).toBe(true);
  });

  it('does not start a trial when a key is already stored', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const state = ensureTrialStarted(NOW);
    expect(state).toMatchObject({ tier: 'pro', status: 'valid', kind: 'lifetime' });
    expect(readStore().trialStartedAt).toBeUndefined();
  });

  it('a paid Pro key outranks an active trial', () => {
    ensureTrialStarted(NOW);
    activateLicense(makeKey({ kind: 'subscription', expiresAt: future }), NOW);
    // Stored alongside the trial stamp, but the key wins.
    expect(readStore().trialStartedAt).toBe(NOW.toISOString());
    expect(getLicenseState(NOW)).toMatchObject({ status: 'valid', kind: 'subscription' });
  });

  it('activate then remove keeps the trial stamp — no re-trial exploit', () => {
    ensureTrialStarted(NOW);
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const state = removeLicense(days(TRIAL_DAYS + 1));
    // Trial has since expired: removing the key drops to trial-expired, not a
    // fresh trial, and the stamp survives so a re-launch can't restart it.
    expect(state.status).toBe('trial-expired');
    expect(readStore()).toEqual({ trialStartedAt: NOW.toISOString() });
    expect(ensureTrialStarted(days(TRIAL_DAYS + 2)).status).toBe('trial-expired');
  });

  it('a corrupt trialStartedAt is ignored (free), never a crash', () => {
    fs.writeFileSync(licenseFile(), JSON.stringify({ trialStartedAt: 'not-a-date' }));
    expect(getLicenseState(NOW)).toEqual({ tier: 'free', status: 'none' });
  });

  it('SOUND_BUDDY_DISABLE_TRIAL suppresses the trial for deterministic tests', () => {
    process.env.SOUND_BUDDY_DISABLE_TRIAL = '1';
    try {
      expect(ensureTrialStarted(NOW)).toEqual({ tier: 'free', status: 'none' });
      expect(fs.existsSync(licenseFile())).toBe(false);
    } finally {
      delete process.env.SOUND_BUDDY_DISABLE_TRIAL;
    }
  });
});

describe('isEntitled', () => {
  const PRO = ['saved-rigs', 'live-monitoring', 'virtual-soundcheck', 'ai-narrative', 'custom-eq-curves'];

  it('free tier: pro features locked, everything else (report card) free', () => {
    for (const f of PRO) expect(isEntitled(f, NOW)).toBe(false);
    expect(isEntitled('report-card', NOW)).toBe(true);
  });

  it('pro tier (valid and grace) unlocks all pro features', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    for (const f of PRO) expect(isEntitled(f, NOW)).toBe(true);

    const expiresAt = new Date(NOW.getTime() - 1 * DAY_MS).toISOString();
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    for (const f of PRO) expect(isEntitled(f, NOW)).toBe(true); // in grace
    for (const f of PRO) expect(isEntitled(f, new Date(NOW.getTime() + 30 * DAY_MS))).toBe(false);
  });
});

describe('custom-eq-curves entitlement (#1523)', () => {
  it('is locked on free, unlocked during an active trial, and unlocked with a valid Pro key', () => {
    expect(isEntitled('custom-eq-curves', NOW)).toBe(false);

    ensureTrialStarted(NOW);
    expect(isEntitled('custom-eq-curves', NOW)).toBe(true);

    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    expect(isEntitled('custom-eq-curves', NOW)).toBe(true);
  });
});

describe('lifetime revocation + offline window (refund revocation)', () => {
  const readFile = () => JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));

  it('activating a lifetime key starts its offline window at activation time', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    expect(getLifetimeCheckedAt()).toBe(NOW.toISOString());
  });

  it('activating a subscription key does not start a lifetime window', () => {
    activateLicense(makeKey({ kind: 'subscription', expiresAt: future }), NOW);
    expect(getLifetimeCheckedAt()).toBeUndefined();
  });

  it('a lifetime key stays Pro offline within the window', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const lastDay = new Date(NOW.getTime() + (LIFETIME_OFFLINE_GRACE_DAYS - 1) * DAY_MS);
    expect(getLicenseState(lastDay)).toMatchObject({ tier: 'pro', status: 'valid', kind: 'lifetime' });
  });

  it('a lifetime key not re-checked online for longer than the window pauses Pro', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const past = new Date(NOW.getTime() + (LIFETIME_OFFLINE_GRACE_DAYS + 1) * DAY_MS);
    const state = getLicenseState(past);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid', kind: 'lifetime' });
    expect(state.error).toBeTruthy();
    expect(isEntitled('saved-rigs', past)).toBe(false);
  });

  it('a successful online check restarts the window', () => {
    activateLicense(makeKey({ kind: 'lifetime' }), NOW);
    const later = new Date(NOW.getTime() + (LIFETIME_OFFLINE_GRACE_DAYS + 1) * DAY_MS);
    recordLifetimeCheck(later);
    expect(getLicenseState(later).tier).toBe('pro');
  });

  it('a legacy lifetime key with no check stamp (activated before v0.9.18) is never paused offline', () => {
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: makeKey({ kind: 'lifetime' }) }));
    const muchLater = new Date(NOW.getTime() + 365 * DAY_MS);
    expect(getLicenseState(muchLater).tier).toBe('pro');
  });

  it('a corrupt check stamp is ignored rather than locking the user out', () => {
    fs.writeFileSync(
      licenseFile(),
      JSON.stringify({ key: makeKey({ kind: 'lifetime' }), lifetimeCheckedAt: 'not-a-date' }),
    );
    expect(getLicenseState(NOW).tier).toBe('pro');
  });

  it('the offline window never applies to a subscription key', () => {
    fs.writeFileSync(
      licenseFile(),
      JSON.stringify({
        key: makeKey({ kind: 'subscription', expiresAt: future }),
        lifetimeCheckedAt: new Date(NOW.getTime() - 365 * DAY_MS).toISOString(),
      }),
    );
    expect(getLicenseState(NOW).tier).toBe('pro');
  });

  it('a key revoked by the server drops Pro and is flagged in license.json', () => {
    const key = makeKey({ kind: 'lifetime', email: 'a@b.co' });
    activateLicense(key, NOW);

    markKeyRevoked(key);

    const state = getLicenseState(NOW);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid', kind: 'lifetime' });
    expect(state.error).toBeTruthy();
    expect(isKeyRevokedLocally(key)).toBe(true);
    expect(readFile().revokedKeyHashes).toHaveLength(1);
    expect(JSON.stringify(readFile().revokedKeyHashes)).not.toContain('SB1.');
  });

  it('a revoked key falls back to an active trial rather than masking it', () => {
    ensureTrialStarted(NOW);
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    markKeyRevoked(key);
    expect(getLicenseState(NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('re-pasting a revoked key is refused offline and not saved', () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    markKeyRevoked(key);
    removeLicense(NOW);

    const state = activateLicense(key, NOW);

    expect(state).toMatchObject({ tier: 'free', status: 'invalid' });
    expect(getStoredKey()).toBeUndefined();
  });

  it('a different, valid key still activates after a revocation', () => {
    const revoked = makeKey({ kind: 'lifetime' });
    activateLicense(revoked, NOW);
    markKeyRevoked(revoked);

    const replacement = makeKey({ kind: 'subscription', expiresAt: future });
    expect(activateLicense(replacement, NOW).tier).toBe('pro');
    expect(getLicenseState(NOW).tier).toBe('pro');
    expect(isKeyRevokedLocally(revoked)).toBe(true);
  });

  it('marking the same key revoked twice records it once', () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    markKeyRevoked(key);
    markKeyRevoked(key);
    expect(readFile().revokedKeyHashes).toHaveLength(1);
  });

  it('removing a license with no trial keeps the revocation list', () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    markKeyRevoked(key);
    removeLicense(NOW);
    expect(isKeyRevokedLocally(key)).toBe(true);
    expect(getLifetimeCheckedAt()).toBeUndefined();
  });

  it('recordLifetimeCheck and markKeyRevoked swallow a write failure', () => {
    const key = makeKey({ kind: 'lifetime' });
    activateLicense(key, NOW);
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(() => recordLifetimeCheck(NOW)).not.toThrow();
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(() => markKeyRevoked(key)).not.toThrow();
  });

  it('ignores a malformed revokedKeyHashes field', () => {
    fs.writeFileSync(
      licenseFile(),
      JSON.stringify({ key: makeKey({ kind: 'lifetime' }), revokedKeyHashes: 'nope' }),
    );
    expect(getLicenseState(NOW).tier).toBe('pro');
  });
});

describe('tester key revocation (TL-9 slice 2)', () => {
  const readFile = () => JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));
  const testerKey = (extra: Record<string, unknown> = {}) =>
    makeKey({ kind: 'subscription', expiresAt: future, typ: 'tester', jti: 'j-1', email: 't@b.co', ...extra });

  it('isTesterKey is true only for a verified typ tester key', () => {
    expect(isTesterKey(testerKey())).toBe(true);
    expect(isTesterKey(makeKey({ kind: 'subscription', expiresAt: future }))).toBe(false);
    expect(isTesterKey(makeKey({ kind: 'lifetime' }))).toBe(false);
    expect(isTesterKey('SB1.garbage')).toBe(false);
    const { privateKey: otherPriv } = generateKeyPairSync('ed25519');
    expect(isTesterKey(signLicenseKey({ kind: 'subscription', expiresAt: future, typ: 'tester' }, otherPriv))).toBe(false);
  });

  it('a revoked tester key drops Pro, records only its hash, and stays off offline', () => {
    const key = testerKey();
    expect(activateLicense(key, NOW).tier).toBe('pro');

    markKeyRevoked(key);

    const state = getLicenseState(NOW);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid', kind: 'subscription' });
    expect(state.error).toBeUndefined(); // the lifetime refund message is never shown for a tester key
    expect(isEntitled('saved-rigs', NOW)).toBe(false);
    expect(readFile().revokedKeyHashes).toHaveLength(1);
    expect(JSON.stringify(readFile().revokedKeyHashes)).not.toContain('SB1.');
    expect(getLicenseState(new Date(NOW.getTime() + DAY_MS)).tier).toBe('free');
  });

  it('a revoked tester key cannot be re-pasted, but a different key still activates', () => {
    const key = testerKey();
    activateLicense(key, NOW);
    markKeyRevoked(key);
    removeLicense(NOW);

    const again = activateLicense(key, NOW);
    expect(again).toMatchObject({ tier: 'free', status: 'invalid', kind: 'subscription' });
    expect(again.error).toBeUndefined();
    expect(getStoredKey()).toBeUndefined();

    expect(activateLicense(testerKey({ jti: 'j-2' }), NOW).tier).toBe('pro');
  });

  it('a revoked tester key falls back to an active trial', () => {
    ensureTrialStarted(NOW);
    const key = testerKey();
    activateLicense(key, NOW);
    markKeyRevoked(key);
    expect(getLicenseState(NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('records the last tester check, and a new activation clears it', () => {
    activateLicense(testerKey(), NOW);
    expect(getTesterCheckedAt()).toBeUndefined();
    recordTesterCheck(NOW);
    expect(getTesterCheckedAt()).toBe(NOW.toISOString());
    activateLicense(testerKey({ jti: 'j-2' }), NOW);
    expect(getTesterCheckedAt()).toBeUndefined();
  });

  it('ignores a malformed testerCheckedAt field', () => {
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: testerKey(), testerCheckedAt: 42 }));
    expect(getTesterCheckedAt()).toBeUndefined();
    expect(getLicenseState(NOW).tier).toBe('pro');
  });

  it('recordTesterCheck swallows a write failure', () => {
    activateLicense(testerKey(), NOW);
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(() => recordTesterCheck(NOW)).not.toThrow();
  });
});

describe('tester keys: hard stop and typ (TL-9 slice 3)', () => {
  const expiresAt = future;
  const expiresMs = Date.parse(expiresAt);
  const testerKey = () => makeKey({ kind: 'subscription', expiresAt, typ: 'tester', jti: 'j-1', email: 't@b.co' });

  it('an active tester key grants Pro and carries typ tester through getLicenseState', () => {
    activateLicense(testerKey(), NOW);
    expect(getLicenseState(new Date(expiresMs - 1))).toMatchObject({ tier: 'pro', status: 'valid', typ: 'tester' });
  });

  it('a stored tester key is expired at expiresAt, with no grace, and Pro features lock', () => {
    activateLicense(testerKey(), NOW);
    const atExpiry = new Date(expiresMs);
    const state = getLicenseState(atExpiry);
    expect(state).toMatchObject({ tier: 'free', status: 'expired', typ: 'tester' });
    expect(state.graceEndsAt).toBeUndefined();
    expect(isEntitled('saved-rigs', atExpiry)).toBe(false);
  });

  it('a plain subscription key at the same instant is still in grace', () => {
    activateLicense(makeKey({ kind: 'subscription', expiresAt }), NOW);
    const state = getLicenseState(new Date(expiresMs));
    expect(state).toMatchObject({ tier: 'pro', status: 'grace' });
    expect(state.typ).toBeUndefined();
  });

  it('an expired tester key is not saved on activation', () => {
    expect(activateLicense(testerKey(), new Date(expiresMs)).status).toBe('expired');
    expect(getStoredKey()).toBeUndefined();
  });

  it('an ended tester key falls back to a still running trial', () => {
    ensureTrialStarted(new Date(expiresMs - DAY_MS));
    activateLicense(testerKey(), new Date(expiresMs - DAY_MS));
    expect(getLicenseState(new Date(expiresMs))).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('a revoked tester key keeps typ tester so the app can show tester messaging', () => {
    const key = testerKey();
    activateLicense(key, NOW);
    markKeyRevoked(key);
    expect(getLicenseState(NOW)).toMatchObject({ tier: 'free', status: 'invalid', typ: 'tester' });
  });
});

describe('licenseActivatedPlan (license_activated telemetry, TL-9)', () => {
  it('maps a Pro granting activation to its plan', () => {
    expect(licenseActivatedPlan({ tier: 'pro', status: 'valid', kind: 'subscription', typ: 'tester' })).toBe('tester');
    expect(licenseActivatedPlan({ tier: 'pro', status: 'valid', kind: 'subscription' })).toBe('subscription');
    expect(licenseActivatedPlan({ tier: 'pro', status: 'grace', kind: 'subscription' })).toBe('subscription');
    expect(licenseActivatedPlan({ tier: 'pro', status: 'valid', kind: 'lifetime' })).toBe('lifetime');
  });

  it('is null when the activation did not grant Pro or no key kind is known', () => {
    expect(licenseActivatedPlan({ tier: 'free', status: 'invalid', error: 'x' })).toBeNull();
    expect(licenseActivatedPlan({ tier: 'free', status: 'expired', kind: 'subscription', typ: 'tester' })).toBeNull();
    expect(licenseActivatedPlan({ tier: 'pro', status: 'trial' })).toBeNull();
  });

  it('a real activation of each key type yields the matching plan', () => {
    expect(licenseActivatedPlan(activateLicense(makeKey({ kind: 'subscription', expiresAt: future, typ: 'tester' }), NOW))).toBe('tester');
    expect(licenseActivatedPlan(activateLicense(makeKey({ kind: 'subscription', expiresAt: future }), NOW))).toBe('subscription');
    expect(licenseActivatedPlan(activateLicense(makeKey({ kind: 'lifetime' }), NOW))).toBe('lifetime');
  });
});

describe('tester keys vs the trial and paid keys (TL-9 slice 3 review)', () => {
  const expiresAt = future;
  const expiresMs = Date.parse(expiresAt);
  const testerKey = (jti = 'j-1') =>
    makeKey({ kind: 'subscription', expiresAt, typ: 'tester', jti, email: 't@b.co' });
  const paidKey = () => makeKey({ kind: 'subscription', expiresAt, sub: 'sub_1' });
  const lifetimeKey = () => makeKey({ kind: 'lifetime' });
  const lapsedTrialStart = new Date(NOW.getTime() - (TRIAL_DAYS + 1) * DAY_MS).toISOString();

  it('an expired tester key wins over a lapsed trial', () => {
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: testerKey(), trialStartedAt: lapsedTrialStart }));
    const state = getLicenseState(new Date(expiresMs));
    expect(state).toMatchObject({ tier: 'free', status: 'expired', typ: 'tester' });
  });

  it('a revoked tester key wins over a lapsed trial', () => {
    const key = testerKey();
    fs.writeFileSync(licenseFile(), JSON.stringify({ key, trialStartedAt: lapsedTrialStart }));
    markKeyRevoked(key);
    expect(getLicenseState(NOW)).toMatchObject({ tier: 'free', status: 'invalid', typ: 'tester' });
  });

  it('a lapsed trial still wins over an expired paid key (unchanged)', () => {
    const lapsedPaid = makeKey({ kind: 'subscription', expiresAt: new Date(NOW.getTime() - (GRACE_DAYS + 1) * DAY_MS).toISOString() });
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: lapsedPaid, trialStartedAt: lapsedTrialStart }));
    expect(getLicenseState(NOW).status).toBe('trial-expired');
  });

  it('a tester key cannot replace a stored paid subscription or lifetime key that grants Pro', () => {
    for (const paid of [paidKey(), lifetimeKey()]) {
      removeLicense(NOW);
      activateLicense(paid, NOW);
      const refused = activateLicense(testerKey(), NOW);
      expect(refused.tier).toBe('free');
      expect(refused.status).toBe('invalid');
      expect(refused.typ).toBeUndefined();
      expect(refused.error).toBeUndefined();
      expect(getStoredKey()).toBe(paid);
      expect(getLicenseState(NOW).tier).toBe('pro');
    }
  });

  it('an expired or revoked tester key pasted over a paid key gets the generic invalid result, not tester ended', () => {
    const revokedTester = testerKey('j-revoked');
    const expiredTester = makeKey({
      kind: 'subscription', expiresAt: new Date(NOW.getTime() - DAY_MS).toISOString(), typ: 'tester', jti: 'j-old',
    });
    for (const paid of [paidKey(), lifetimeKey()]) {
      removeLicense(NOW);
      activateLicense(paid, NOW);
      markKeyRevoked(revokedTester);
      for (const tester of [expiredTester, revokedTester]) {
        const refused = activateLicense(tester, NOW);
        expect(refused).toMatchObject({ tier: 'free', status: 'invalid' });
        expect(refused.typ).toBeUndefined();
        expect(refused.error).toBeUndefined();
        expect(getStoredKey()).toBe(paid);
      }
    }
  });

  it('a tester key replaces another tester key', () => {
    activateLicense(testerKey('j-1'), NOW);
    const next = testerKey('j-2');
    expect(activateLicense(next, NOW)).toMatchObject({ tier: 'pro', status: 'valid', typ: 'tester' });
    expect(getStoredKey()).toBe(next);
  });

  it('a tester key replaces a stored key that no longer grants Pro', () => {
    const lapsedPaid = makeKey({ kind: 'subscription', expiresAt: new Date(NOW.getTime() - (GRACE_DAYS + 1) * DAY_MS).toISOString() });
    fs.writeFileSync(licenseFile(), JSON.stringify({ key: lapsedPaid }));
    const key = testerKey();
    expect(activateLicense(key, NOW).tier).toBe('pro');
    expect(getStoredKey()).toBe(key);
  });

  it('a paid key still replaces a tester key', () => {
    activateLicense(testerKey(), NOW);
    for (const paid of [paidKey(), lifetimeKey()]) {
      expect(activateLicense(paid, NOW).tier).toBe('pro');
      expect(getStoredKey()).toBe(paid);
    }
  });
});
