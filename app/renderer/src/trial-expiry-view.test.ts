// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { badge, trialBadgeText, trialBannerView } from './LicenseChrome';
import { projectLicense } from './stores/licensingStore';
import { proUiGated, recordingInFlight } from './pro-gate-hold';
import type { LicenseState } from '../../electron/ipc/api';

// Trial expiry (#1899), renderer side: the state the main process resolves
// once the trial ends (pinned in electron/trial-expiry.test.ts) projected
// through every surface the user sees, at day 0, +1, +7, and +30. Asserts
// flags, ids, and codes only, never copy.
const { planStatusView, UPGRADE_CTA_PLAN } = require('../upgrade-prompt.js') as {
  UPGRADE_CTA_PLAN: string;
  planStatusView: (
    state: LicenseState | null,
    now?: Date,
  ) => { label: string; isPro: boolean; showUpgrade: boolean; trialDaysLeft: number | null };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const END = new Date('2026-12-05T15:30:00Z');
const EXPIRED: LicenseState = { tier: 'free', status: 'trial-expired', trialEndsAt: END.toISOString() };
const IDLE = { liveCapturing: false, liveMode: 'monitor', recordTakePhase: 'idle', analyzeRecordPhase: 'idle' } as const;

describe.each([
  ['day 0', 0],
  ['day +1', 1],
  ['day +7', 7],
  ['day +30', 30],
])('#1899 what the user sees after the trial, %s', (_name, days) => {
  const now = new Date(END.getTime() + days * DAY_MS);

  it('header badge reads as free, with no trial countdown', () => {
    expect(badge(EXPIRED)).toMatchObject({ pro: false, grace: false, trial: false });
    expect(trialBadgeText(EXPIRED, now)).toBeNull();
  });

  it('the expired-trial banner is due (dismissable once, under its own id)', () => {
    const view = trialBannerView(EXPIRED, now);
    expect(view.dismissId).toBe('expired');
    expect(view.message).toBeTruthy();
  });

  it('Settings shows the Upgrade button for the monthly checkout and no trial days', () => {
    expect(planStatusView(EXPIRED, now)).toMatchObject({ isPro: false, showUpgrade: true, trialDaysLeft: null });
    expect(UPGRADE_CTA_PLAN).toBe('monthly');
  });

  it('the licensing store projects neither a trial nor a license', () => {
    expect(projectLicense(EXPIRED, now)).toMatchObject({ isTrial: false, isLicensed: false, trialDaysLeft: null });
  });

  it('the Pro gate engages when nothing is recording', () => {
    expect(proUiGated(badge(EXPIRED).pro, recordingInFlight(IDLE))).toBe(true);
  });

  it('the Pro gate holds while a recording started under Pro is still running', () => {
    expect(proUiGated(badge(EXPIRED).pro, recordingInFlight({ ...IDLE, liveCapturing: true, liveMode: 'record' }))).toBe(false);
  });
});
