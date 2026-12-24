// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPairSync } from 'crypto';

// One-time 14-day trial reset (v0.10.2): an existing trial user, in progress
// or expired, gets a fresh trial once on update. The marker lives in its own
// trial-reset.json next to license.json. Same temp-userData harness as
// trial-expiry.test.ts; isPackaged is omitted so the dev-only env overrides
// are honored.
let userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  BrowserWindow: class {},
}));

const logWarn = vi.fn();
vi.mock('./logger', () => ({ logWarn: (...a: unknown[]) => logWarn(...a), log: vi.fn(), logError: vi.fn() }));

// writeFileSync delegates to the real implementation so tests can force a
// single failure with mockImplementationOnce (see license.test.ts).
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

import {
  applyTrialResetOnce,
  ensureTrialStarted,
  getLicenseState,
  removeLicense,
  TRIAL_DAYS,
  GRACE_DAYS,
  DAY_MS,
} from './license';
import { signLicenseKey } from '../tests/license-fixture';

const OLD_START = new Date('2026-11-01T12:00:00Z');
const days = (n: number, from: Date = OLD_START) => new Date(from.getTime() + n * DAY_MS);
const ACTIVE_NOW = days(5); // 5 days into the original trial
const EXPIRED_NOW = days(TRIAL_DAYS + 20); // long after the original trial ended

const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync('ed25519');
const licenseFile = () => path.join(userDataDir, 'license.json');
const markerFile = () => path.join(userDataDir, 'trial-reset.json');
const readLicenseJson = () => JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));
const seedLicense = (store: Record<string, unknown>) => fs.writeFileSync(licenseFile(), JSON.stringify(store));
const subscriptionKey = (expiresAt: Date, extra: Record<string, unknown> = {}) =>
  signLicenseKey({ kind: 'subscription', email: 'a@b.co', expiresAt: expiresAt.toISOString(), ...extra }, testPriv);
const errno = (code: string) => Object.assign(new Error(`${code}: write failed`), { code });

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-trial-reset-'));
  process.env.SOUND_BUDDY_LICENSE_PUBKEY = testPub.export({ type: 'spki', format: 'der' }).toString('base64');
  delete process.env.SOUND_BUDDY_DISABLE_TRIAL;
  logWarn.mockReset();
});

afterEach(() => {
  delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
  delete process.env.SOUND_BUDDY_DISABLE_TRIAL;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('applyTrialResetOnce: existing trial users get a fresh trial', () => {
  it('restamps an in-progress trial to now and writes the marker', () => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    applyTrialResetOnce(ACTIVE_NOW);
    expect(readLicenseJson()).toEqual({ trialStartedAt: ACTIVE_NOW.toISOString() });
    expect(fs.existsSync(markerFile())).toBe(true);
    const state = ensureTrialStarted(ACTIVE_NOW);
    expect(state).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(Date.parse(state.trialEndsAt!)).toBe(ACTIVE_NOW.getTime() + TRIAL_DAYS * DAY_MS);
  });

  it('gives an expired trial a fresh 14 days of Pro', () => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    expect(getLicenseState(EXPIRED_NOW).status).toBe('trial-expired');
    applyTrialResetOnce(EXPIRED_NOW);
    expect(ensureTrialStarted(EXPIRED_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(getLicenseState(days(TRIAL_DAYS - 1, EXPIRED_NOW)).tier).toBe('pro');
    expect(getLicenseState(days(TRIAL_DAYS, EXPIRED_NOW)).status).toBe('trial-expired');
  });

  it('replaces an unreadable trial stamp with now', () => {
    seedLicense({ trialStartedAt: 'garbage' });
    applyTrialResetOnce(ACTIVE_NOW);
    expect(readLicenseJson().trialStartedAt).toBe(ACTIVE_NOW.toISOString());
    expect(getLicenseState(ACTIVE_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('resets the trial when the stored key is expired, keeping the key and other fields', () => {
    const key = subscriptionKey(days(-(GRACE_DAYS + 10), EXPIRED_NOW));
    seedLicense({ key, trialStartedAt: OLD_START.toISOString(), revokedKeyHashes: ['abc'] });
    applyTrialResetOnce(EXPIRED_NOW);
    expect(readLicenseJson()).toEqual({ key, trialStartedAt: EXPIRED_NOW.toISOString(), revokedKeyHashes: ['abc'] });
    expect(getLicenseState(EXPIRED_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
  });

  it('resets the trial when the stored key is invalid', () => {
    seedLicense({ key: 'SB1.not.a-key', trialStartedAt: OLD_START.toISOString() });
    applyTrialResetOnce(EXPIRED_NOW);
    expect(readLicenseJson()).toEqual({ key: 'SB1.not.a-key', trialStartedAt: EXPIRED_NOW.toISOString() });
    expect(getLicenseState(EXPIRED_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
  });
});

describe('applyTrialResetOnce: a stored key that grants Pro keeps its trial stamp', () => {
  const cases: Array<[string, () => string]> = [
    ['a valid subscription', () => subscriptionKey(days(30, EXPIRED_NOW))],
    ['a subscription in grace', () => subscriptionKey(days(-1, EXPIRED_NOW))],
    ['a Founding lifetime key', () => signLicenseKey({ kind: 'lifetime', email: 'a@b.co' }, testPriv)],
    ['an active tester key', () => subscriptionKey(days(30, EXPIRED_NOW), { typ: 'tester', jti: 'j-1' })],
  ];
  for (const [name, makeKey] of cases) {
    it(`${name}: trialStartedAt unchanged, marker written`, () => {
      const key = makeKey();
      seedLicense({ key, trialStartedAt: OLD_START.toISOString() });
      expect(getLicenseState(EXPIRED_NOW).tier).toBe('pro');
      applyTrialResetOnce(EXPIRED_NOW);
      expect(readLicenseJson()).toEqual({ key, trialStartedAt: OLD_START.toISOString() });
      expect(fs.existsSync(markerFile())).toBe(true);
    });
  }
});

describe('applyTrialResetOnce: brand-new install, marker present, dev flag', () => {
  it('a brand-new install only gets the marker; ensureTrialStarted then starts the trial at now', () => {
    applyTrialResetOnce(ACTIVE_NOW);
    expect(fs.existsSync(licenseFile())).toBe(false);
    expect(JSON.parse(fs.readFileSync(markerFile(), 'utf8'))).toEqual({ applied: '0.10.2' });
    expect(ensureTrialStarted(ACTIVE_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(readLicenseJson()).toEqual({ trialStartedAt: ACTIVE_NOW.toISOString() });
  });

  it('does nothing when the marker already exists', () => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    fs.writeFileSync(markerFile(), JSON.stringify({ applied: '0.10.2' }));
    applyTrialResetOnce(EXPIRED_NOW);
    expect(readLicenseJson()).toEqual({ trialStartedAt: OLD_START.toISOString() });
    expect(getLicenseState(EXPIRED_NOW).status).toBe('trial-expired');
  });

  it('does nothing and writes no marker when the dev trial-disable flag is on', () => {
    process.env.SOUND_BUDDY_DISABLE_TRIAL = '1';
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    applyTrialResetOnce(EXPIRED_NOW);
    expect(readLicenseJson()).toEqual({ trialStartedAt: OLD_START.toISOString() });
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('runs only once: a later launch never restamps again', () => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    applyTrialResetOnce(EXPIRED_NOW);
    const later = days(TRIAL_DAYS + 5, EXPIRED_NOW);
    applyTrialResetOnce(later);
    expect(readLicenseJson().trialStartedAt).toBe(EXPIRED_NOW.toISOString());
    expect(getLicenseState(later).status).toBe('trial-expired');
  });
});

describe('applyTrialResetOnce: write failures', () => {
  it('a failed license.json save logs file + code, does not throw, and leaves no marker so it retries', () => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw errno('EACCES');
    });
    expect(() => applyTrialResetOnce(EXPIRED_NOW)).not.toThrow();
    expect(logWarn).toHaveBeenCalledWith(expect.stringMatching(/license\.json.*EACCES/));
    expect(fs.existsSync(markerFile())).toBe(false);
    expect(readLicenseJson().trialStartedAt).toBe(OLD_START.toISOString());
    applyTrialResetOnce(EXPIRED_NOW); // next launch retries
    expect(readLicenseJson().trialStartedAt).toBe(EXPIRED_NOW.toISOString());
  });

  it('a failed marker write logs file + code without the key, and does not throw', async () => {
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const key = 'SB1.not.a-key';
    seedLicense({ key, trialStartedAt: OLD_START.toISOString() });
    vi.mocked(fs.writeFileSync)
      .mockImplementationOnce(realFs.writeFileSync) // license.json save succeeds
      .mockImplementationOnce(() => {
        throw errno('ENOSPC');
      });
    expect(() => applyTrialResetOnce(EXPIRED_NOW)).not.toThrow();
    expect(logWarn).toHaveBeenCalledWith(expect.stringMatching(/trial-reset\.json.*ENOSPC/));
    expect(logWarn.mock.calls.flat().join(' ')).not.toContain(key);
    expect(readLicenseJson().trialStartedAt).toBe(EXPIRED_NOW.toISOString());
  });

  it.each<[string, unknown]>([
    ['an error with no code', new Error('write failed')],
    ['a non-string code', Object.assign(new Error('write failed'), { code: 42 })],
    ['a thrown non-object', 'write failed'],
  ])('a write failure with %s logs code "unknown" and does not throw', (_name, thrown) => {
    seedLicense({ trialStartedAt: OLD_START.toISOString() });
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw thrown;
    });
    expect(() => applyTrialResetOnce(EXPIRED_NOW)).not.toThrow();
    expect(logWarn).toHaveBeenCalledWith('trial reset: could not write license.json (unknown)');
  });
});

describe('applyTrialResetOnce: removeLicense afterwards', () => {
  it('does not re-arm a second reset, and the reset trial survives', () => {
    const key = subscriptionKey(days(-(GRACE_DAYS + 10), EXPIRED_NOW));
    seedLicense({ key, trialStartedAt: OLD_START.toISOString() });
    applyTrialResetOnce(EXPIRED_NOW);
    expect(removeLicense(EXPIRED_NOW)).toMatchObject({ tier: 'pro', status: 'trial' });
    expect(readLicenseJson()).toEqual({ trialStartedAt: EXPIRED_NOW.toISOString() });
    const later = days(TRIAL_DAYS + 5, EXPIRED_NOW);
    applyTrialResetOnce(later);
    expect(readLicenseJson()).toEqual({ trialStartedAt: EXPIRED_NOW.toISOString() });
    expect(ensureTrialStarted(later).status).toBe('trial-expired');
  });
});
