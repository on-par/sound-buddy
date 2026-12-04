// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Behavior tests for tester access (TL-9 slice 3). These assert phases, days
// math and which string table entry is chosen, never the wording itself: the
// copy is not approved yet and lives only in tester-copy.ts.

import { describe, it, expect } from 'vitest';
import { testerAccess, testerStatusLabel, TESTER_TYP, DAY_MS as RENDERER_DAY_MS } from './tester-access';
import { TESTER_TYP as POLICY_TESTER_TYP, DAY_MS as POLICY_DAY_MS } from '../../../packages/license-policy/src/index';
import { TESTER_COPY } from './tester-copy';
import type { LicenseState } from '../../electron/ipc/api';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const tester = (over: Partial<LicenseState>): LicenseState => ({
  tier: 'pro',
  status: 'valid',
  kind: 'subscription',
  typ: 'tester',
  expiresAt: at(12 * DAY_MS),
  ...over,
});

describe('shared constants', () => {
  it('the renderer TESTER_TYP and DAY_MS match the license policy', () => {
    expect(TESTER_TYP).toBe(POLICY_TESTER_TYP);
    expect(RENDERER_DAY_MS).toBe(POLICY_DAY_MS);
  });
});

describe('testerAccess', () => {
  it('is null for anything that is not a tester key', () => {
    expect(testerAccess(null, NOW)).toBeNull();
    expect(testerAccess({ tier: 'free', status: 'none' }, NOW)).toBeNull();
    expect(testerAccess({ tier: 'pro', status: 'valid', kind: 'subscription', expiresAt: at(DAY_MS) }, NOW)).toBeNull();
    expect(testerAccess({ tier: 'pro', status: 'valid', kind: 'lifetime' }, NOW)).toBeNull();
    expect(testerAccess({ tier: 'pro', status: 'trial', trialEndsAt: at(DAY_MS) }, NOW)).toBeNull();
  });

  it('counts whole days left while active', () => {
    expect(testerAccess(tester({ expiresAt: at(12 * DAY_MS) }), NOW)).toEqual({ phase: 'active', daysLeft: 12 });
    expect(testerAccess(tester({ expiresAt: at(30 * DAY_MS) }), NOW)).toEqual({ phase: 'active', daysLeft: 30 });
  });

  it('rounds a partial day up, so the last day reads 1 and never 0', () => {
    expect(testerAccess(tester({ expiresAt: at(11 * DAY_MS + 1) }), NOW)).toEqual({ phase: 'active', daysLeft: 12 });
    expect(testerAccess(tester({ expiresAt: at(1) }), NOW)).toEqual({ phase: 'active', daysLeft: 1 });
    expect(testerAccess(tester({ expiresAt: at(DAY_MS) }), NOW)).toEqual({ phase: 'active', daysLeft: 1 });
  });

  it('is ended once expiresAt is reached, even if the state was read a moment earlier', () => {
    expect(testerAccess(tester({ expiresAt: at(0) }), NOW)).toEqual({ phase: 'ended' });
    expect(testerAccess(tester({ expiresAt: at(-DAY_MS) }), NOW)).toEqual({ phase: 'ended' });
  });

  it('an active tester state with no usable expiry is treated as ended', () => {
    expect(testerAccess(tester({ expiresAt: undefined }), NOW)).toEqual({ phase: 'ended' });
    expect(testerAccess(tester({ expiresAt: 'not-a-date' }), NOW)).toEqual({ phase: 'ended' });
  });

  it('an expired or revoked tester key is ended', () => {
    expect(testerAccess(tester({ tier: 'free', status: 'expired', expiresAt: at(-1) }), NOW)).toEqual({ phase: 'ended' });
    expect(testerAccess(tester({ tier: 'free', status: 'invalid' }), NOW)).toEqual({ phase: 'ended' });
  });

  it('defaults now to the current time', () => {
    const far = new Date(Date.now() + 5 * DAY_MS).toISOString();
    expect(testerAccess(tester({ expiresAt: far }))).toEqual({ phase: 'active', daysLeft: 5 });
  });
});

describe('testerStatusLabel', () => {
  it('uses the table entry for days left while active, singular on the last day', () => {
    expect(testerStatusLabel(tester({ expiresAt: at(12 * DAY_MS) }), NOW)).toBe(TESTER_COPY.activeDaysLeft(12));
    expect(testerStatusLabel(tester({ expiresAt: at(1) }), NOW)).toBe(TESTER_COPY.activeDaysLeft(1));
    expect(TESTER_COPY.activeDaysLeft(1)).not.toBe(TESTER_COPY.activeDaysLeft(2).replace('2', '1'));
  });

  it('uses the ended entry after tester access ends', () => {
    expect(testerStatusLabel(tester({ tier: 'free', status: 'expired', expiresAt: at(-1) }), NOW)).toBe(TESTER_COPY.ended);
  });

  it('is null for a non tester state so the caller keeps its own label', () => {
    expect(testerStatusLabel({ tier: 'pro', status: 'valid', kind: 'subscription', expiresAt: at(DAY_MS) }, NOW)).toBeNull();
    expect(testerStatusLabel(null, NOW)).toBeNull();
  });
});

describe('TESTER_COPY table', () => {
  it('puts the day count into the active entry', () => {
    expect(TESTER_COPY.activeDaysLeft(12)).toContain('12');
    expect(TESTER_COPY.activeDaysLeft(7)).toContain('7');
  });

  it('keeps tester copy free of dashes', () => {
    for (const text of [TESTER_COPY.activeDaysLeft(1), TESTER_COPY.activeDaysLeft(12), TESTER_COPY.ended]) {
      expect(text).not.toMatch(/[‒-―-]/);
    }
  });
});
