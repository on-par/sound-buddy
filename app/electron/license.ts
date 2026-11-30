// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// License key validation + feature gating (#54) — offline-first, no phone-home.
//
//   ~/Library/Application Support/SoundBuddy/license.json
//
// A license key is a signed payload — issued by the Stripe checkout webhook
// (#56) — the app verifies LOCALLY with
// an embedded Ed25519 public key — no network call on launch, ever (privacy
// stance). Key format (versioned):
//
//   SB1.<base64url(payload JSON)>.<base64url(Ed25519 signature of payload)>
//
// Payload: { email?, kind: 'subscription' | 'lifetime', issuedAt, expiresAt? }
// `lifetime` keys (#90) skip expiry and grace-period checks entirely.
// A `subscription` key past `expiresAt` keeps Pro for a 7-day grace period
// (with a banner), then reverts to the free tier. User data is never locked.
//
// TRIAL (#61): on first launch — no key, no prior trial — we stamp
// `trialStartedAt` into the same license.json and grant full Pro for 14 days so
// a new user feels the workflow before the paywall. A paid key always outranks
// the trial; once it lapses the app drops to the free tier (report card stays
// free, an upgrade card appears). Re-trial prevention is the local timestamp
// only (issue non-goal) — activate/remove preserve it so buy→remove can't reset
// the clock, but there is no server-side tracking.
//
// This is a $19/mo product, not enterprise DRM — the design optimizes for zero
// friction for paying users, not for defeating a determined pirate.

import * as fs from 'fs';
import * as path from 'path';
import { createPublicKey, verify as cryptoVerify, KeyObject } from 'crypto';
import { app } from 'electron';
import { logWarn } from './logger';
import { loadLicensePolicy } from './license-policy-loader';

// Loaded eagerly (not lazily, unlike ipc/engine-loader) because GRACE_DAYS/
// DAY_MS below are re-exported as static values consumed by
// license-refresh.ts and this module's own test suite.
const policy = loadLicensePolicy();

/**
 * PRODUCTION public key — the signing keypair installed for checkout go-live
 * (#564). Keys are minted by the Stripe checkout + license provisioning webhook
 * (#56) using the private half, which is held out-of-band (never in the repo):
 * `wrangler secret put LICENSE_SIGNING_PRIVATE_KEY` on the Worker, fed from
 * `$HOME/SoundBuddy-keys/license-priv.pem` per worker/docs/live-provisioning.md.
 * The base64 body here must match worker/wrangler.jsonc's LICENSE_PUBLIC_KEY and
 * the generated $HOME/SoundBuddy-keys/license-pub.pem. Rotation means re-embedding
 * a new key here (and in wrangler.jsonc) and bumping LICENSE_SIGNING_KID.
 * Override for tests/e2e via SOUND_BUDDY_LICENSE_PUBKEY (PEM, or base64 SPKI DER).
 */
const EMBEDDED_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAE3n7W2BjebrXMomCqgbA3ozIrfij8ahQB7Q/kHJVA7c=
-----END PUBLIC KEY-----`;

/** Days a subscription key stays Pro after `expiresAt` (with a banner) — shared policy (TD-006). */
export const GRACE_DAYS = policy.GRACE_DAYS;

/** Days of full Pro access granted by the first-launch trial (#61). App-only, not shared. */
export const TRIAL_DAYS = 14;

export const DAY_MS = policy.DAY_MS;

export type LicenseKind = import('../../packages/license-policy/dist-cjs/index').LicenseKind;

/**
 * The renderer-facing license state. `tier` is the single gating input
 * ('pro' covers both `valid` and `grace`); the rest is messaging detail.
 */
export interface LicenseState {
  tier: 'free' | 'pro';
  status: 'none' | 'valid' | 'grace' | 'expired' | 'invalid' | 'trial' | 'trial-expired';
  kind?: LicenseKind;
  email?: string;
  expiresAt?: string;
  /** Present only while status === 'grace'. */
  graceEndsAt?: string;
  /** Present while status === 'trial' or 'trial-expired' (#61). */
  trialEndsAt?: string;
  /** Human-readable reason when status === 'invalid'. */
  error?: string;
}

const FREE_STATE: LicenseState = { tier: 'free', status: 'none' };

/** Pro-gated features. Anything not listed here is free — the report card
 * (score, metrics, recommendations) is the funnel, not the product. Gating
 * must key off THESE flags only — never recording count/length/size (#91).
 * 'custom-eq-curves' (#1523) gates authoring/editing user-defined ideal EQ
 * curves; reading/selecting an already-saved curve stays ungated (#54). */
const PRO_FEATURES = new Set(['saved-rigs', 'live-monitoring', 'virtual-soundcheck', 'ai-narrative', 'custom-eq-curves']);

function licensePath(): string {
  return path.join(app.getPath('userData'), 'license.json');
}

/**
 * Resolve the verification key: env override (tests/e2e — dev builds only, so
 * the shipped .app can't be pointed at a self-signed keypair) or the embedded
 * key. Exported so a test can prove the embedded PEM actually parses — a bad
 * paste of the production key would otherwise reject every real license while
 * the suite stays green against test keypairs.
 */
export function licensePublicKey(): KeyObject {
  const env = !app.isPackaged && process.env.SOUND_BUDDY_LICENSE_PUBKEY?.trim();
  if (env) {
    if (env.includes('BEGIN PUBLIC KEY')) return createPublicKey(env);
    return createPublicKey({ key: Buffer.from(env, 'base64'), format: 'der', type: 'spki' });
  }
  return createPublicKey(EMBEDDED_PUBLIC_KEY_PEM);
}

function invalid(error: string): LicenseState {
  return { tier: 'free', status: 'invalid', error };
}

/**
 * Verify a key string offline and resolve its state as of `now`.
 * Never throws — malformed input, a bad signature, or an unparseable payload
 * all resolve to { status: 'invalid' } with a human-readable reason.
 *
 * The structural decode/parse/resolve steps are the shared policy (TD-006,
 * #400) — only the Ed25519 signature check (Node `crypto.verify`) is
 * runtime-specific and stays here.
 */
export function verifyLicenseKey(key: string, now: Date = new Date()): LicenseState {
  const decoded = policy.decodeSb1Key(key);
  if (policy.isPolicyError(decoded)) return invalid(decoded.error);

  try {
    // Ed25519: algorithm is implied by the key; pass null for the digest.
    if (!cryptoVerify(null, decoded.payloadBytes, licensePublicKey(), decoded.sigBytes)) {
      return invalid('Invalid signature');
    }
    /* c8 ignore start -- Node's crypto.verify(null, ...) returns false rather
     * than throwing for every wrong-key-type / malformed-signature input we
     * can construct (verified empirically); this catch guards against a
     * future Node/OpenSSL version that throws instead. */
  } catch (err) {
    logWarn(`license signature check failed: ${String(err)}`);
    return invalid('Invalid signature');
  }
  /* c8 ignore stop */

  const payload = policy.parsePayload(decoded.payloadBytes);
  if (policy.isPolicyError(payload)) return invalid(payload.error);

  return policy.resolvePolicyState(payload, now);
}

/** The parsed license.json — a paid key and/or a first-launch trial stamp. */
interface LicenseStore {
  key?: string;
  /** ISO 8601 timestamp of the first-launch trial start (#61). */
  trialStartedAt?: string;
}

/** Read license.json ({} when absent/unreadable/corrupt — never throws). */
function readStore(): LicenseStore {
  try {
    const p = licensePath();
    if (!fs.existsSync(p)) return {};
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as LicenseStore;
    if (parsed == null || typeof parsed !== 'object') return {};
    return {
      key: typeof parsed.key === 'string' ? parsed.key : undefined,
      trialStartedAt: typeof parsed.trialStartedAt === 'string' ? parsed.trialStartedAt : undefined,
    };
  } catch (err) {
    logWarn(`could not read license.json: ${String(err)}`);
    return {};
  }
}

/** Write license.json, dropping empty fields. Rethrows on failure. */
function writeStore(store: LicenseStore): void {
  const out: LicenseStore = {};
  if (store.key) out.key = store.key;
  if (store.trialStartedAt) out.trialStartedAt = store.trialStartedAt;
  fs.writeFileSync(licensePath(), JSON.stringify(out, null, 2));
}

/**
 * Trial is disabled only via a dev-only env override (tests/e2e) so a suite can
 * exercise the deterministic free tier — a shipped .app always offers it.
 */
function trialDisabled(): boolean {
  return !app.isPackaged && !!process.env.SOUND_BUDDY_DISABLE_TRIAL;
}

/** Resolve the trial state from a stored `trialStartedAt`, or null if none. */
function trialState(trialStartedAt: string | undefined, now: Date): LicenseState | null {
  if (!trialStartedAt || trialDisabled()) return null;
  const startMs = Date.parse(trialStartedAt);
  if (Number.isNaN(startMs)) return null; // corrupt stamp ⇒ ignore the trial
  const endMs = startMs + TRIAL_DAYS * DAY_MS;
  const trialEndsAt = new Date(endMs).toISOString();
  if (now.getTime() < endMs) return { tier: 'pro', status: 'trial', trialEndsAt };
  return { tier: 'free', status: 'trial-expired', trialEndsAt };
}

/**
 * The current license state, re-derived offline on every read. Precedence:
 * a paid key granting Pro (valid/grace) always wins; otherwise the first-launch
 * trial (active ⇒ Pro, lapsed ⇒ trial-expired free); otherwise a lapsed/invalid
 * key's messaging; otherwise free ({ status: 'none' }). The app works fully
 * unlicensed (report card only).
 */
export function getLicenseState(now: Date = new Date()): LicenseState {
  const store = readStore();
  const keyState = store.key ? verifyLicenseKey(store.key, now) : null;
  if (keyState && keyState.tier === 'pro') return keyState;

  const trial = trialState(store.trialStartedAt, now);
  if (trial) return trial;

  if (keyState) return keyState; // invalid/expired paid key — keep its messaging
  return { ...FREE_STATE };
}

/**
 * Start the first-launch trial (#61) if the user has neither a stored key nor a
 * prior trial stamp. Idempotent — a second launch (or a returning user) is a
 * no-op. Call once at app startup, before the renderer reads the license.
 * Never throws: a write failure just means the trial isn't offered this launch.
 */
export function ensureTrialStarted(now: Date = new Date()): LicenseState {
  if (!trialDisabled()) {
    const store = readStore();
    if (!store.key && !store.trialStartedAt) {
      try {
        writeStore({ ...store, trialStartedAt: now.toISOString() });
      } catch (err) {
        logWarn(`could not start trial (license.json write failed): ${String(err)}`);
      }
    }
  }
  return getLicenseState(now);
}

/**
 * Validate a pasted key and, when it grants Pro (valid or in-grace), persist it
 * — unlocking takes effect immediately, no restart. An invalid or expired key
 * is returned for messaging but never overwrites a stored key, and never locks
 * the app. Rethrows a write failure so a lost save surfaces to the caller.
 */
export function activateLicense(key: string, now: Date = new Date()): LicenseState {
  const state = verifyLicenseKey(key, now);
  if (state.tier !== 'pro') return state;
  try {
    // Preserve any trial stamp so buy→remove can't reset the trial clock (#61).
    writeStore({ ...readStore(), key: key.trim() });
  } catch (err) {
    logWarn(`could not write license.json: ${String(err)}`);
    throw err;
  }
  return state;
}

/**
 * Remove the stored key, reverting to whatever the key was masking — a still
 * active/expired trial (#61) or the free tier. User data is untouched. The
 * trial stamp is kept (re-trial prevention), so with no trial the file is
 * deleted outright; with one it's rewritten to just the stamp. Rethrows a
 * write/delete failure (EPERM/EBUSY — force only suppresses ENOENT) so the UI
 * can't report "removed" while the key is still stored.
 */
export function removeLicense(now: Date = new Date()): LicenseState {
  const { trialStartedAt } = readStore();
  try {
    if (trialStartedAt) writeStore({ trialStartedAt });
    else fs.rmSync(licensePath(), { force: true });
  } catch (err) {
    logWarn(`could not remove license.json: ${String(err)}`);
    throw err;
  }
  return getLicenseState(now);
}

/**
 * Feature gate, usable anywhere in the main process. Free features are always
 * entitled; the PRO_FEATURES set requires an active Pro license (valid or
 * in-grace). Feature flags only — never usage-based limits (#91).
 */
export function isEntitled(feature: string, now: Date = new Date()): boolean {
  if (!PRO_FEATURES.has(feature)) return true;
  return getLicenseState(now).tier === 'pro';
}

/** The raw stored license key string, or undefined when none is stored. Used by
 *  license-refresh.ts (#117) to present the current credential to the Worker —
 *  the only place the app sends it anywhere. */
export function getStoredKey(): string | undefined {
  return readStore().key;
}
