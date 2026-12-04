// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure tester access logic for the renderer (TL-9 slice 3): whether a
// LicenseState is an active or ended tester key, how many whole days are
// left, and which tester-copy.ts line to show. The main process owns the
// verdict (a tester key has no grace window, so it is `expired` from
// expiresAt on); this module only turns it into display inputs.

import type { LicenseState } from '../../electron/ipc/api';
import { TESTER_COPY } from './tester-copy';

// Renderer-side mirrors of packages/license-policy's TESTER_TYP and DAY_MS.
// The renderer bundle does not import workspace packages, so they are
// restated here once and pinned to the policy values by tester-access.test.ts.
/** The `typ` value of an admin-issued tester key (TL-9). */
export const TESTER_TYP = 'tester';
export const DAY_MS = 24 * 60 * 60 * 1000;

export type TesterAccess = { phase: 'active'; daysLeft: number } | { phase: 'ended' };

/**
 * The tester phase of `state`, or null when it is not a tester key. Days left
 * round up with a floor of 1 while active, so the last day reads 1, not 0.
 * A state read just before expiresAt but shown after it reads as ended.
 */
export function testerAccess(state: LicenseState | null, now: Date = new Date()): TesterAccess | null {
  if (!state || state.typ !== TESTER_TYP) return null;
  if (state.status !== 'valid') return { phase: 'ended' };
  const msLeft = Date.parse(state.expiresAt ?? '') - now.getTime();
  if (!(msLeft > 0)) return { phase: 'ended' };
  return { phase: 'active', daysLeft: Math.max(1, Math.ceil(msLeft / DAY_MS)) };
}

/** The tester status line for `state`, or null so the caller keeps its own. */
export function testerStatusLabel(state: LicenseState | null, now: Date = new Date()): string | null {
  const access = testerAccess(state, now);
  if (!access) return null;
  return access.phase === 'active' ? TESTER_COPY.activeDaysLeft(access.daysLeft) : TESTER_COPY.ended;
}
