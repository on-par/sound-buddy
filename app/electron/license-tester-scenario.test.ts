// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// TL-9 slice 3 end to end scenario: real keys signed with a throwaway
// keypair, verified through license.ts and the bundled license-policy CJS
// build (the same loader path the packaged app uses), activated through the
// real activate-license IPC handler, then fed to the renderer's upgrade
// prompt and tester access helpers and to the worker's usage-signal
// allowlist. Set SCENARIO_PRINT=1 to print the observed values.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPairSync } from 'crypto';

let userDataDir = '';
const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir, isPackaged: false },
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
}));
vi.mock('./license-refresh', () => ({ maybeRefreshLicense: vi.fn() }));
const recorded: { name: string; props: unknown }[] = [];
vi.mock('./telemetry', () => ({
  recordTelemetryEvent: (name: string, opts: { props?: unknown } = {}) => recorded.push({ name, props: opts.props }),
}));

import { getLicenseState, GRACE_DAYS, DAY_MS, type LicenseState } from './license';
import { registerLicensingHandlers } from './ipc/licensing';
import { signLicenseKey } from '../tests/license-fixture';
import { testerAccess } from '../renderer/src/tester-access';
import { validateUsageProps } from '../../worker/src/usage-signals';

const { planStatusView } = require('../renderer/upgrade-prompt.js') as {
  planStatusView: (state: LicenseState | null, now?: Date) => { showUpgrade: boolean };
};

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const ISSUED = new Date('2026-12-04T12:00:00Z');
const TERM_DAYS = 30;
const expiresAt = new Date(ISSUED.getTime() + TERM_DAYS * DAY_MS).toISOString();
const expiresMs = Date.parse(expiresAt);
const justBefore = new Date(expiresMs - 1);
const atExpiry = new Date(expiresMs);

const log: Record<string, unknown> = {};
const activate = (key: string) => handlers.get('activate-license')!(undefined, key) as LicenseState;
const freshStore = () => fs.rmSync(path.join(userDataDir, 'license.json'), { force: true });

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tester-scenario-'));
  process.env.SOUND_BUDDY_LICENSE_PUBKEY = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  process.env.SOUND_BUDDY_DISABLE_TRIAL = '1';
  handlers.clear();
  recorded.length = 0;
  registerLicensingHandlers();
});

afterEach(() => {
  delete process.env.SOUND_BUDDY_LICENSE_PUBKEY;
  delete process.env.SOUND_BUDDY_DISABLE_TRIAL;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('TL-9 slice 3 scenario', () => {
  const testerKey = signLicenseKey(
    { kind: 'subscription', email: 'tester@example.invalid', issuedAt: ISSUED.toISOString(), expiresAt, typ: 'tester', jti: 'scenario-jti' },
    privateKey
  );
  const paidKey = signLicenseKey({ kind: 'subscription', issuedAt: ISSUED.toISOString(), expiresAt, sub: 'sub_scenario' }, privateKey);
  const lifetimeKey = signLicenseKey({ kind: 'lifetime', issuedAt: ISSUED.toISOString() }, privateKey);

  it('tester key: valid 1ms before expiresAt, expired (no grace) at expiresAt; paid key in grace at the same instant', () => {
    const activated = activate(testerKey);
    const before = getLicenseState(justBefore);
    const after = getLicenseState(atExpiry);
    expect(activated).toMatchObject({ tier: 'pro', status: 'valid', typ: 'tester' });
    expect(before).toMatchObject({ tier: 'pro', status: 'valid', typ: 'tester' });
    expect(testerAccess(before, justBefore)).toEqual({ phase: 'active', daysLeft: 1 });
    const atIssue = getLicenseState(ISSUED);
    expect(testerAccess(atIssue, ISSUED)).toEqual({ phase: 'active', daysLeft: TERM_DAYS });
    expect(after).toMatchObject({ tier: 'free', status: 'expired', typ: 'tester' });
    expect(after.graceEndsAt).toBeUndefined();
    expect(testerAccess(after, atExpiry)).toEqual({ phase: 'ended' });

    freshStore();
    activate(paidKey);
    const paidAt = getLicenseState(atExpiry);
    expect(paidAt).toMatchObject({ tier: 'pro', status: 'grace' });
    expect(Date.parse(paidAt.graceEndsAt!)).toBe(expiresMs + GRACE_DAYS * DAY_MS);

    Object.assign(log, {
      testerAtIssue: { status: atIssue.status, access: testerAccess(atIssue, ISSUED) },
      testerAtExpiryMinus1ms: { tier: before.tier, status: before.status, typ: before.typ, access: testerAccess(before, justBefore) },
      testerAtExpiry: { tier: after.tier, status: after.status, typ: after.typ, graceEndsAt: after.graceEndsAt ?? null },
      paidAtExpiry: { tier: paidAt.tier, status: paidAt.status, graceEndsAt: paidAt.graceEndsAt },
    });
  });

  it('upgrade button: visible for an active tester, hidden for active paid and lifetime, visible after tester ends', () => {
    activate(testerKey);
    const testerActive = planStatusView(getLicenseState(justBefore), justBefore).showUpgrade;
    const testerEnded = planStatusView(getLicenseState(atExpiry), atExpiry).showUpgrade;
    freshStore();
    activate(paidKey);
    const paidActive = planStatusView(getLicenseState(justBefore), justBefore).showUpgrade;
    freshStore();
    activate(lifetimeKey);
    const lifetimeActive = planStatusView(getLicenseState(atExpiry), atExpiry).showUpgrade;
    expect({ testerActive, testerEnded, paidActive, lifetimeActive }).toEqual({
      testerActive: true,
      testerEnded: true,
      paidActive: false,
      lifetimeActive: false,
    });
    log.showUpgrade = { testerActive, testerEnded, paidActive, lifetimeActive };
  });

  it('license_activated: one event per saved activation, plan only, accepted by the worker allowlist; junk rejected', () => {
    for (const key of [testerKey, paidKey, lifetimeKey]) {
      freshStore();
      activate(key);
    }
    activate('SB1.not.valid');
    activate(lifetimeKey); // the same key pasted again is not a new activation
    activate(testerKey); // refused: a tester key never replaces a paid key that grants Pro
    expect(getLicenseState(justBefore)).toMatchObject({ tier: 'pro', kind: 'lifetime' });
    expect(recorded).toEqual([
      { name: 'license_activated', props: { plan: 'tester' } },
      { name: 'license_activated', props: { plan: 'subscription' } },
      { name: 'license_activated', props: { plan: 'lifetime' } },
    ]);
    const accepted = recorded.map((e) => validateUsageProps(e.name, e.props));
    for (const result of accepted) expect(result.ok).toBe(true);
    const junk = [
      validateUsageProps('license_activated', { plan: 'trial' }),
      validateUsageProps('license_activated', { plan: 'tester', email: 'tester@example.invalid' }),
      validateUsageProps('license_activated', { plan: 'tester', jti: 'scenario-jti' }),
      validateUsageProps('license_activated', {}),
    ];
    for (const result of junk) expect(result.ok).toBe(false);
    Object.assign(log, { recorded, workerAccepted: accepted, workerRejected: junk });

    if (process.env.SCENARIO_PRINT) console.log(JSON.stringify(log, null, 2));
  });
});
