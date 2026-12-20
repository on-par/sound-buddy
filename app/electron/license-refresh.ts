// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Automatic license refresh (#117) — the app's first-ever outbound network
// call, a deliberate, scoped amendment of the "never phones home" stance
// (Patrick 2026-07-08). Silently swaps in a renewed `subscription` key from
// #113's refresh endpoint so a paying monthly subscriber never re-pastes a
// key; if they cancel, the existing offline expiry + grace behavior winds
// Pro down on its own. Sends nothing but the already-signed key string — no
// audio, no telemetry, no other data. Fires only on launch, on paywall
// evaluation, and the manual "Refresh license" button — never on a timer.
//
// LIFETIME REVOCATION CHECK (v0.9.18+): the same endpoint answers a lifetime
// key with 200 `{ status: "lifetime" }` or, once its Founding purchase was
// fully refunded, 403 `{ error: "revoked" }`. On the same triggers, at most
// once a day (any time for the manual button), the app posts the stored
// lifetime key: `lifetime` restarts the offline window (license.ts
// LIFETIME_OFFLINE_GRACE_DAYS), `revoked` drops Pro and flags the key. Any
// other outcome (offline, timeout, 5xx, 429) changes nothing.
//
// TESTER STATUS CHECK (TL-9 slice 2): an admin-issued tester key (`typ:
// "tester"`) is never renewed. On the same triggers and the same once-a-day
// limit (any time for the manual button), the app posts it for a status check
// instead: 200 `{ status: "tester" }` stamps the check, 403 `{ error:
// "revoked" }` (Revoke, or the old key of a Replace) records the key's hash so
// it stops granting Pro, offline too. `expired`, any other refusal, and any
// network failure change nothing, and a key in the response is never used.

import { app } from 'electron';
import {
  getLicenseState,
  activateLicense,
  getStoredKey,
  verifyLicenseKey,
  getLifetimeCheckedAt,
  recordLifetimeCheck,
  markKeyRevoked,
  isKeyRevokedLocally,
  isTesterKey,
  getTesterCheckedAt,
  recordTesterCheck,
  GRACE_DAYS,
  DAY_MS,
  LicenseState,
} from './license';
import { logWarn } from './logger';

const DEFAULT_REFRESH_URL = 'https://soundbuddy.online/api/license/refresh';

const REFRESH_TIMEOUT_MS = 5000;

/** Minimum gap, in days, between automatic lifetime revocation checks. */
const LIFETIME_CHECK_INTERVAL_DAYS = 1;

/** HTTP status + error code the Worker uses for a refunded (revoked) key. */
const HTTP_FORBIDDEN = 403;
const REVOKED_ERROR = 'revoked';

/** The Worker's 200 status for a lifetime key, and for an entitled tester key. */
const LIFETIME_STATUS = 'lifetime';
const TESTER_STATUS = 'tester';

/**
 * Resolve the refresh endpoint: a dev/e2e-only env override (mirrors how
 * licensePublicKey() gates its own override) or the production default. A
 * packaged .app can never be redirected to a different server.
 */
function refreshUrl(): string {
  const env = !app.isPackaged && process.env.SOUND_BUDDY_LICENSE_API_URL?.trim();
  return env || DEFAULT_REFRESH_URL;
}

/**
 * Kill-switch, honored unconditionally — even in a packaged build — so it
 * doubles as a support switch and keeps Playwright specs deterministic.
 */
function refreshDisabled(): boolean {
  return !!process.env.SOUND_BUDDY_DISABLE_LICENSE_REFRESH;
}

/**
 * Resolve the pre-expiry refresh window in days. Defaults to GRACE_DAYS; an operator can
 * widen or narrow it post-launch with SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS. Honored
 * unconditionally (even packaged), like the kill switch, so it works as a support knob;
 * a missing/non-numeric/non-positive/non-finite value falls back to GRACE_DAYS.
 */
function refreshWindowDays(): number {
  const raw = process.env.SOUND_BUDDY_LICENSE_REFRESH_WINDOW_DAYS?.trim();
  if (!raw) return GRACE_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : GRACE_DAYS;
}

/**
 * Pure predicate: should an automatic (non-forced) refresh fire right now?
 * Only a `subscription` key already in grace, or valid but within
 * `windowDays` of `expiresAt` (defaults to `GRACE_DAYS`), qualifies — never
 * `lifetime`, any trial status, `expired`, `invalid`, `none`, or a
 * missing/unparseable expiry.
 */
export function shouldAutoRefresh(
  state: LicenseState,
  now: Date,
  windowDays: number = GRACE_DAYS,
): boolean {
  if (state.kind !== 'subscription') return false;
  if (state.status === 'grace') return true;
  if (state.status !== 'valid') return false;
  const expiresMs = Date.parse(state.expiresAt ?? '');
  if (Number.isNaN(expiresMs)) return false;
  return expiresMs - now.getTime() <= windowDays * DAY_MS;
}

/**
 * Pure predicate: is an automatic lifetime revocation check due? True when the
 * key has never passed one (or the stamp is unreadable), or the last one is at
 * least a day old. The tester status check (TL-9) uses the same daily limit.
 */
export function shouldCheckLifetime(lastCheckedAt: string | undefined, now: Date): boolean {
  const checkedMs = Date.parse(lastCheckedAt ?? '');
  if (Number.isNaN(checkedMs)) return true;
  return now.getTime() - checkedMs >= LIFETIME_CHECK_INTERVAL_DAYS * DAY_MS;
}

// Dedupes concurrent calls (the main-process launch trigger and a renderer's
// forced manual/paywall trigger can land in the same tick) into a single
// in-flight network request — both callers await the same result instead of
// firing two refresh POSTs for the same key.
let inFlight: Promise<LicenseState> | null = null;

/**
 * The single entry point: fetch and activate a renewed key when due. Never
 * throws — every failure path (disabled, no key, out of window, offline,
 * timeout, a non-200, a body without a usable key, a key that fails
 * verification, an activation error) silently falls back to the current
 * offline-derived state, which already handles expiry/grace/messaging.
 * `force: true` (the manual button) bypasses the 7-day window but still
 * requires a stored `subscription` key — or, for a lifetime key, bypasses the
 * once-a-day limit on the revocation check.
 */
export async function maybeRefreshLicense(
  opts: { force?: boolean } = {},
  now: Date = new Date(),
): Promise<LicenseState> {
  const current = getLicenseState(now);
  if (refreshDisabled()) return current;

  const key = getStoredKey();
  if (!key) return current;

  // The raw offline verdict, before the local revocation flag / offline
  // window — a lifetime key past its window must still be checkable.
  const raw = verifyLicenseKey(key, now);
  if (raw.tier === 'pro' && raw.kind === 'lifetime') {
    if (isKeyRevokedLocally(key)) return current;
    if (!opts.force && !shouldCheckLifetime(getLifetimeCheckedAt(), now)) return current;
    return dedupe(() => doStatusCheck(LIFETIME_CHECK, key, current, now));
  }

  // A tester key is never renewed: while it grants Pro (valid; slice 3 gives it
  // no grace) it gets a status check; once it no longer does, there is
  // nothing to ask.
  if (isTesterKey(key)) {
    if (raw.tier !== 'pro' || isKeyRevokedLocally(key)) return current;
    if (!opts.force && !shouldCheckLifetime(getTesterCheckedAt(), now)) return current;
    return dedupe(() => doStatusCheck(TESTER_CHECK, key, current, now));
  }

  if (!opts.force) {
    if (!shouldAutoRefresh(current, now, refreshWindowDays())) return current;
  } else if (current.kind !== 'subscription') {
    return current;
  }

  return dedupe(() => doRefresh(key, current, now));
}

/** Run `work` as the single in-flight request, or join the one already running. */
function dedupe(work: () => Promise<LicenseState>): Promise<LicenseState> {
  if (inFlight) return inFlight;
  inFlight = work().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** POST the stored key to the refresh endpoint. */
function postKey(key: string): Promise<Response> {
  return fetch(refreshUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
}

/** What a status check (lifetime or tester) expects and records. */
interface StatusCheck {
  /** Log label, e.g. "lifetime key revoked (refunded purchase)". */
  revokedLog: string;
  /** The 200 `status` that confirms the key is still entitled. */
  entitledStatus: string;
  /** Stamp a successful check. */
  recordCheck: (now: Date) => void;
}

const LIFETIME_CHECK: StatusCheck = {
  revokedLog: 'lifetime key revoked (refunded purchase)',
  entitledStatus: LIFETIME_STATUS,
  recordCheck: (now) => recordLifetimeCheck(now),
};

const TESTER_CHECK: StatusCheck = {
  revokedLog: 'tester key revoked',
  entitledStatus: TESTER_STATUS,
  recordCheck: (now) => recordTesterCheck(now),
};

/** Ask the Worker whether a non-renewing key is still entitled. Never throws,
 *  and never activates a key from the response. */
async function doStatusCheck(
  check: StatusCheck,
  key: string,
  current: LicenseState,
  now: Date,
): Promise<LicenseState> {
  try {
    const res = await postKey(key);
    const body = (await res.json()) as { status?: unknown; error?: unknown };
    if (res.status === HTTP_FORBIDDEN && body?.error === REVOKED_ERROR) {
      logWarn(`license check: ${check.revokedLog} — Pro off`);
      markKeyRevoked(key);
      return getLicenseState(now);
    }
    if (res.ok && body?.status === check.entitledStatus) {
      check.recordCheck(now);
      return getLicenseState(now);
    }
    logWarn(`license check: server responded ${res.status}`);
    return current;
  } catch (err) {
    logWarn(`license check failed: ${String(err)}`);
    return current;
  }
}

/** The network call + activation, isolated so `maybeRefreshLicense` can dedupe it. */
async function doRefresh(key: string, current: LicenseState, now: Date): Promise<LicenseState> {
  try {
    const res = await postKey(key);
    if (!res.ok) {
      logWarn(`license refresh: server responded ${res.status}`);
      return current;
    }
    const body = (await res.json()) as { key?: unknown };
    if (typeof body?.key !== 'string' || !body.key) {
      logWarn('license refresh: response had no usable key');
      return current;
    }
    // A response key that fails offline verification (bad signature, corrupt
    // payload, wrong keypair) must not overwrite a still-valid current state.
    const activated = activateLicense(body.key, now);
    if (activated.tier !== 'pro') {
      logWarn(`license refresh: returned key did not verify (${activated.status})`);
      return current;
    }
    return activated;
  } catch (err) {
    logWarn(`license refresh failed: ${String(err)}`);
    return current;
  }
}
