import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPairSync } from 'crypto';

// Trial expiry (#1899): drives the shipped 14-day trial (#61) across its end
// with an injected clock: the last moment, the instant it ends (day 0), and
// days +1, +7, +30. Pins which features lock, that a pasted key still unlocks
// Pro, and that offline, refresh, a bad clock, and a missing, corrupt, or
// unreadable license.json never crash or fail silently. Same temp-userData
// harness as trial-acceptance.test.ts; isPackaged is omitted so the dev-only
// env overrides are honored.
let userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  BrowserWindow: class {},
}));

const logWarn = vi.fn();
vi.mock('./logger', () => ({ logWarn: (...a: unknown[]) => logWarn(...a), log: vi.fn(), logError: vi.fn() }));

import {
  ensureTrialStarted,
  getLicenseState,
  isEntitled,
  activateLicense,
  removeLicense,
  TRIAL_DAYS,
  DAY_MS,
} from './license';
import { maybeRefreshLicense } from './license-refresh';
import { signLicenseKey } from '../tests/license-fixture';

const START = new Date('2026-11-21T15:30:00Z');
const END_MS = START.getTime() + TRIAL_DAYS * DAY_MS;
const at = (msAfterEnd: number) => new Date(END_MS + msAfterEnd);
const PRO_FEATURES = ['saved-rigs', 'live-monitoring', 'virtual-soundcheck', 'ai-narrative', 'custom-eq-curves'];
const FREE_FEATURES = ['report-card', 'analyze-file', 'eq-recommendations'];

const CHECKPOINTS = [
  { name: 'day 0 (the instant the trial ends)', when: at(0) },
  { name: 'day +1', when: at(1 * DAY_MS) },
  { name: 'day +7', when: at(7 * DAY_MS) },
  { name: 'day +30', when: at(30 * DAY_MS) },
];

const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync('ed25519');
const licenseFile = () => path.join(userDataDir, 'license.json');
const readLicenseJson = () => JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));
const fetchSpy = vi.fn();

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-trial-expiry-'));
  process.env.SOUND_BUDDY_LICENSE_PUBKEY = testPub.export({ type: 'spki', format: 'der' }).toString('base64');
  delete process.env.SOUND_BUDDY_DISABLE_TRIAL;
  delete process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH;
  // Any network attempt fails like an offline Mac and is recorded.
  fetchSpy.mockReset().mockRejectedValue(new TypeError('fetch failed'));
  vi.stubGlobal('fetch', fetchSpy);
  logWarn.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('#1899 trial expiry: the boundary', () => {
  it('is still a Pro trial one millisecond before the end', () => {
    ensureTrialStarted(START);
    expect(getLicenseState(at(-1))).toMatchObject({ tier: 'pro', status: 'trial' });
    for (const f of PRO_FEATURES) expect(isEntitled(f, at(-1))).toBe(true);
  });

  for (const cp of CHECKPOINTS) {
    describe(cp.name, () => {
      beforeEach(() => {
        ensureTrialStarted(START);
      });

      it('resolves free / trial-expired with the original end time', () => {
        const state = getLicenseState(cp.when);
        expect(state).toMatchObject({ tier: 'free', status: 'trial-expired' });
        expect(Date.parse(state.trialEndsAt!)).toBe(END_MS);
        expect(state.error).toBeUndefined();
      });

      it('locks every Pro feature', () => {
        for (const f of PRO_FEATURES) expect(isEntitled(f, cp.when)).toBe(false);
      });

      it('keeps every free feature, including the report card', () => {
        for (const f of FREE_FEATURES) expect(isEntitled(f, cp.when)).toBe(true);
      });

      it('a relaunch neither restarts the trial nor rewrites the stamp', () => {
        expect(ensureTrialStarted(cp.when).status).toBe('trial-expired');
        expect(readLicenseJson()).toEqual({ trialStartedAt: START.toISOString() });
      });

      it('launch and manual refresh make no network call and keep the expired trial', async () => {
        expect(await maybeRefreshLicense({}, cp.when)).toMatchObject({ status: 'trial-expired' });
        expect(await maybeRefreshLicense({ force: true }, cp.when)).toMatchObject({ status: 'trial-expired' });
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it('a subscription key pasted now unlocks Pro immediately and keeps the trial stamp', () => {
        const key = signLicenseKey(
          { kind: 'subscription', email: 'a@b.co', expiresAt: new Date(cp.when.getTime() + 30 * DAY_MS).toISOString() },
          testPriv,
        );
        expect(activateLicense(key, cp.when)).toMatchObject({ tier: 'pro', status: 'valid' });
        expect(getLicenseState(cp.when)).toMatchObject({ tier: 'pro', status: 'valid' });
        for (const f of PRO_FEATURES) expect(isEntitled(f, cp.when)).toBe(true);
        expect(readLicenseJson().trialStartedAt).toBe(START.toISOString());
      });

      it('a lifetime key pasted now unlocks Pro', () => {
        const key = signLicenseKey({ kind: 'lifetime', email: 'a@b.co' }, testPriv);
        expect(activateLicense(key, cp.when)).toMatchObject({ tier: 'pro', status: 'valid', kind: 'lifetime' });
        expect(isEntitled('live-monitoring', cp.when)).toBe(true);
      });
    });
  }
});

describe('#1899 trial expiry: keys pasted after the trial', () => {
  const after = at(7 * DAY_MS);
  beforeEach(() => {
    ensureTrialStarted(START);
  });

  it('a tester key (typ "tester") unlocks Pro on main today', () => {
    const key = signLicenseKey(
      { kind: 'subscription', typ: 'tester', email: 't@b.co', expiresAt: new Date(after.getTime() + 30 * DAY_MS).toISOString() },
      testPriv,
    );
    expect(activateLicense(key, after)).toMatchObject({ tier: 'pro', status: 'valid' });
    expect(isEntitled('live-monitoring', after)).toBe(true);
  });

  it('an expired subscription key is refused, not stored, and the expired trial stands', () => {
    const key = signLicenseKey(
      { kind: 'subscription', email: 'a@b.co', expiresAt: new Date(after.getTime() - 30 * DAY_MS).toISOString() },
      testPriv,
    );
    expect(activateLicense(key, after)).toMatchObject({ tier: 'free', status: 'expired' });
    expect(readLicenseJson().key).toBeUndefined();
    expect(getLicenseState(after).status).toBe('trial-expired');
  });

  it('a garbage key is refused with a reason, not stored, and the expired trial stands', () => {
    const state = activateLicense('SB1.not.real', after);
    expect(state).toMatchObject({ tier: 'free', status: 'invalid' });
    expect(state.error).toBeTruthy();
    expect(readLicenseJson().key).toBeUndefined();
    expect(getLicenseState(after).status).toBe('trial-expired');
  });

  it('removing a key bought after the trial returns to trial-expired, not a new trial', () => {
    activateLicense(signLicenseKey({ kind: 'lifetime' }, testPriv), after);
    expect(removeLicense(after).status).toBe('trial-expired');
    expect(readLicenseJson()).toEqual({ trialStartedAt: START.toISOString() });
  });

  it('a failed save of a pasted key throws so the dialog can report it (never a silent loss)', () => {
    const key = signLicenseKey({ kind: 'lifetime' }, testPriv);
    fs.rmSync(licenseFile());
    fs.mkdirSync(licenseFile()); // writeFileSync on a directory fails (EISDIR)
    expect(() => activateLicense(key, after)).toThrow();
    expect(logWarn).toHaveBeenCalled();
  });
});

describe('#1899 trial expiry: bad clock and damaged license.json', () => {
  it('a clock set back before the trial start resolves an active trial with the true end, and never throws', () => {
    ensureTrialStarted(START);
    const state = getLicenseState(new Date(START.getTime() - 365 * DAY_MS));
    expect(state).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(Date.parse(state.trialEndsAt!)).toBe(END_MS);
  });

  it('a clock jumped past the end and then corrected is not locked out for good', () => {
    ensureTrialStarted(START);
    expect(getLicenseState(at(30 * DAY_MS)).status).toBe('trial-expired');
    expect(getLicenseState(at(-DAY_MS)).status).toBe('trial');
    expect(readLicenseJson()).toEqual({ trialStartedAt: START.toISOString() });
  });

  it('an unparseable clock (Invalid Date) resolves a non-Pro state without throwing', () => {
    ensureTrialStarted(START);
    const bad = new Date('not a date');
    expect(() => getLicenseState(bad)).not.toThrow();
    expect(getLicenseState(bad).tier).toBe('free');
    expect(isEntitled('live-monitoring', bad)).toBe(false);
  });

  it('a license.json removed after expiry reads as the free tier, and the next launch starts a new trial (documented non-goal)', () => {
    ensureTrialStarted(START);
    fs.rmSync(licenseFile());
    expect(getLicenseState(at(DAY_MS))).toEqual({ tier: 'free', status: 'none' });
    expect(ensureTrialStarted(at(DAY_MS))).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('a corrupt license.json is logged, reads as the free tier, and does not throw', () => {
    fs.writeFileSync(licenseFile(), '{ not json');
    expect(() => getLicenseState(at(DAY_MS))).not.toThrow();
    expect(getLicenseState(at(DAY_MS))).toEqual({ tier: 'free', status: 'none' });
    expect(logWarn).toHaveBeenCalled();
  });

  it('a corrupt trial stamp is ignored (free tier) and never restamped', () => {
    fs.writeFileSync(licenseFile(), JSON.stringify({ trialStartedAt: 'garbage' }));
    expect(ensureTrialStarted(at(DAY_MS))).toEqual({ tier: 'free', status: 'none' });
    expect(readLicenseJson()).toEqual({ trialStartedAt: 'garbage' });
  });

  it('an unreadable license path is logged and falls back to the free tier without throwing', () => {
    fs.mkdirSync(licenseFile()); // a directory where the file should be
    expect(() => ensureTrialStarted(at(DAY_MS))).not.toThrow();
    expect(getLicenseState(at(DAY_MS))).toEqual({ tier: 'free', status: 'none' });
    expect(isEntitled('live-monitoring', at(DAY_MS))).toBe(false);
    expect(logWarn).toHaveBeenCalled();
  });
});
