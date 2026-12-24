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
// REFUND REVOCATION (v0.9.18+): a Founding (lifetime) key whose purchase was
// fully refunded is revoked server-side. When online, license-refresh.ts asks
// the Worker about the stored lifetime key (at most daily); a `revoked` answer
// is recorded here as the key's SHA-256 in `revokedKeyHashes`, which drops Pro
// and refuses a re-paste of that key offline. Lifetime keys activated on
// v0.9.18+ also carry `lifetimeCheckedAt`: if no online check has succeeded for
// LIFETIME_OFFLINE_GRACE_DAYS, Pro pauses until one does (it comes back as soon
// as the Mac is online). A lifetime key stored by v0.9.17 or earlier has no
// stamp and is never paused offline; its window starts at the first successful
// check. Being offline alone never revokes anything.
//
// TESTER REVOCATION (TL-9 slice 2): an admin-issued tester key (a
// `subscription` key with `typ: "tester"`) is checked on the same triggers.
// A `revoked` answer records its hash in `revokedKeyHashes` exactly like a
// refunded lifetime key, so it stops granting Pro, offline too. An `expired`
// answer or a network failure changes nothing. Slice 3: a tester key gets no
// grace window (shared policy) and LicenseState carries `typ: "tester"` so the
// renderer can show tester messaging and keep the Upgrade button visible.
//
// This is a $19/mo product, not enterprise DRM — the design optimizes for zero
// friction for paying users, not for defeating a determined pirate.

import * as fs from 'fs';
import * as path from 'path';
import { createHash, createPublicKey, verify as cryptoVerify, KeyObject } from 'crypto';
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

/**
 * Days a v0.9.18+ lifetime key keeps Pro without a successful online
 * revocation check. Generous because church booths are often offline; Pro
 * resumes on the next successful check.
 */
export const LIFETIME_OFFLINE_GRACE_DAYS = 30;

/** The `typ` claim on an admin-issued tester key (TL-9) — shared policy. */
const TESTER_TYP = policy.TESTER_TYP;

/** Shown (after "License key could not be validated: ") for a refunded key. */
const REVOKED_LICENSE_ERROR =
  'this license was refunded, so Pro is off. If that is a mistake, contact support@soundbuddy.online';

/** Shown when a lifetime key is past its offline window. */
const RECHECK_LICENSE_ERROR =
  `Sound Buddy re-checks lifetime licenses online every ${LIFETIME_OFFLINE_GRACE_DAYS} days. ` +
  'Connect to the internet, then click Refresh license';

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
  /** `'tester'` for an admin-issued tester key (TL-9), active, ended or revoked. */
  typ?: 'tester';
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
  const payload = verifiedPayload(key);
  if ('error' in payload) return invalid(payload.error);
  return policy.resolvePolicyState(payload, now);
}

type VerifiedPayload = import('../../packages/license-policy/dist-cjs/index').LicensePayload;

/** Decode, signature-check and parse a key — or the reason it failed. */
function verifiedPayload(key: string): VerifiedPayload | { error: string } {
  const decoded = policy.decodeSb1Key(key);
  if (policy.isPolicyError(decoded)) return decoded;

  try {
    // Ed25519: algorithm is implied by the key; pass null for the digest.
    if (!cryptoVerify(null, decoded.payloadBytes, licensePublicKey(), decoded.sigBytes)) {
      return { error: 'Invalid signature' };
    }
    /* c8 ignore start -- Node's crypto.verify(null, ...) returns false rather
     * than throwing for every wrong-key-type / malformed-signature input we
     * can construct (verified empirically); this catch guards against a
     * future Node/OpenSSL version that throws instead. */
  } catch (err) {
    logWarn(`license signature check failed: ${String(err)}`);
    return { error: 'Invalid signature' };
  }
  /* c8 ignore stop */

  return policy.parsePayload(decoded.payloadBytes);
}

/**
 * True when `key` is a signature-verified admin-issued tester key (TL-9:
 * `typ: "tester"`). license-refresh.ts sends these for a status check instead
 * of a renewal.
 */
export function isTesterKey(key: string): boolean {
  const payload = verifiedPayload(key);
  return !('error' in payload) && payload.typ === TESTER_TYP;
}

/** The parsed license.json — a paid key and/or a first-launch trial stamp. */
interface LicenseStore {
  key?: string;
  /** ISO 8601 timestamp of the first-launch trial start (#61). */
  trialStartedAt?: string;
  /** ISO 8601 time of the last successful online lifetime check (or activation). */
  lifetimeCheckedAt?: string;
  /** SHA-256 (hex) of keys the server reported revoked. Never the keys themselves. */
  revokedKeyHashes?: string[];
  /** ISO 8601 time of the last successful online tester key check (TL-9). */
  testerCheckedAt?: string;
}

/** SHA-256 (lowercase hex) of a trimmed key string. */
function keyHash(key: string): string {
  return createHash('sha256').update(key.trim()).digest('hex');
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
      lifetimeCheckedAt: typeof parsed.lifetimeCheckedAt === 'string' ? parsed.lifetimeCheckedAt : undefined,
      testerCheckedAt: typeof parsed.testerCheckedAt === 'string' ? parsed.testerCheckedAt : undefined,
      revokedKeyHashes: Array.isArray(parsed.revokedKeyHashes)
        ? parsed.revokedKeyHashes.filter((h): h is string => typeof h === 'string')
        : undefined,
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
  if (store.lifetimeCheckedAt) out.lifetimeCheckedAt = store.lifetimeCheckedAt;
  if (store.revokedKeyHashes?.length) out.revokedKeyHashes = store.revokedKeyHashes;
  if (store.testerCheckedAt) out.testerCheckedAt = store.testerCheckedAt;
  fs.writeFileSync(licensePath(), JSON.stringify(out, null, 2));
}

/** True when the server has reported this key revoked (recorded locally). */
function revokedIn(store: LicenseStore, key: string): boolean {
  return store.revokedKeyHashes?.includes(keyHash(key)) ?? false;
}

/**
 * The stored key's state with the local revocation flag and the lifetime
 * offline window applied on top of the offline signature/expiry verdict.
 */
function storedKeyState(store: LicenseStore, key: string, now: Date): LicenseState {
  const state = verifyLicenseKey(key, now);
  if (state.tier !== 'pro') return state;
  if (revokedIn(store, key)) return revokedState(state);
  if (state.kind !== 'lifetime') return state;
  const checkedMs = Date.parse(store.lifetimeCheckedAt ?? '');
  if (!Number.isNaN(checkedMs) && now.getTime() - checkedMs > LIFETIME_OFFLINE_GRACE_DAYS * DAY_MS) {
    return { tier: 'free', status: 'invalid', kind: 'lifetime', email: state.email, error: RECHECK_LICENSE_ERROR };
  }
  return state;
}

/**
 * The state of a key the server reported revoked. Only a lifetime key carries
 * the refund message; a revoked tester key gets no reason text and keeps
 * `typ: "tester"` (the renderer shows the tester ended copy), so the app never
 * claims a refund that did not happen.
 */
function revokedState(state: LicenseState): LicenseState {
  return {
    tier: 'free',
    status: 'invalid',
    kind: state.kind,
    email: state.email,
    ...(state.kind === 'lifetime' ? { error: REVOKED_LICENSE_ERROR } : {}),
    ...(state.typ === TESTER_TYP ? { typ: TESTER_TYP } : {}),
  };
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
 * a paid key granting Pro (valid/grace) always wins; otherwise an active
 * first-launch trial; otherwise an ended or revoked tester key's messaging
 * (TL-9); otherwise a lapsed trial (trial-expired free); otherwise a
 * lapsed/invalid key's messaging; otherwise free ({ status: 'none' }). The app
 * works fully unlicensed (report card only).
 */
export function getLicenseState(now: Date = new Date()): LicenseState {
  const store = readStore();
  const keyState = store.key ? storedKeyState(store, store.key, now) : null;
  if (keyState && keyState.tier === 'pro') return keyState;

  const trial = trialState(store.trialStartedAt, now);
  if (trial?.tier === 'pro') return trial;
  // TL-9: an ended or revoked tester key outranks a lapsed trial, so the app
  // shows that tester access ended rather than the trial ended line.
  if (keyState?.typ === TESTER_TYP) return keyState;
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

/** The release that ships the one-time trial reset; recorded in the marker. */
const TRIAL_RESET_VERSION = '0.10.2';

/**
 * The one-time reset marker. A separate file, never license.json: readStore()/
 * writeStore() drop unknown fields and removeLicense() can delete license.json,
 * either of which would re-arm the reset.
 */
function trialResetPath(): string {
  return path.join(app.getPath('userData'), 'trial-reset.json');
}

/** Logged when a thrown value carries no usable errno code. */
const UNKNOWN_ERROR_CODE = 'unknown';

/** The errno code of a thrown fs error, for logs that must never carry the message. */
function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : UNKNOWN_ERROR_CODE;
}

/**
 * One-time 14-day trial reset (v0.10.2) for existing trial users, in progress
 * or expired. Runs whenever the marker file is absent: a stored key that grants
 * Pro keeps its trial stamp untouched; otherwise an existing stamp (even an
 * unreadable one) is restamped to `now`. A brand-new install only gets the
 * marker, and ensureTrialStarted() starts its normal trial. license.json is
 * saved before the marker, so a failed save retries on the next launch. Call
 * right before ensureTrialStarted(). Never throws.
 */
export function applyTrialResetOnce(now: Date = new Date()): void {
  if (trialDisabled() || fs.existsSync(trialResetPath())) return;
  const store = readStore();
  const keyGrantsPro = !!store.key && storedKeyState(store, store.key, now).tier === 'pro';
  if (!keyGrantsPro && store.trialStartedAt) {
    try {
      writeStore({ ...store, trialStartedAt: now.toISOString() });
    } catch (err) {
      logWarn(`trial reset: could not write license.json (${errCode(err)})`);
      return;
    }
  }
  try {
    fs.writeFileSync(trialResetPath(), JSON.stringify({ applied: TRIAL_RESET_VERSION }, null, 2));
  } catch (err) {
    logWarn(`trial reset: could not write trial-reset.json (${errCode(err)})`);
  }
}

/**
 * Validate a pasted key and, when it grants Pro (valid or in-grace), persist it
 * — unlocking takes effect immediately, no restart. An invalid or expired key
 * is returned for messaging but never overwrites a stored key, and never locks
 * the app. A tester key (TL-9) is refused, as a generic invalid result, when a
 * paid key that still grants Pro is stored. Rethrows a write failure so a lost
 * save surfaces to the caller.
 */
export function activateLicense(key: string, now: Date = new Date()): LicenseState {
  const state = verifyLicenseKey(key, now);
  const store = readStore();
  if (state.typ === TESTER_TYP && store.key && paidKeyGrantsPro(store, store.key, now)) {
    // TL-9: a tester key (active, ended or revoked) never replaces a paid key
    // that still grants Pro. The generic invalid result reuses the existing
    // failure message, so a paying user never sees the tester ended line.
    return { tier: 'free', status: 'invalid' };
  }
  if (state.tier !== 'pro') return state;
  if (revokedIn(store, key)) return revokedState(state);
  try {
    // Preserve any trial stamp so buy→remove can't reset the trial clock (#61).
    // A lifetime activation starts its offline window now.
    writeStore({
      ...store,
      key: key.trim(),
      lifetimeCheckedAt: state.kind === 'lifetime' ? now.toISOString() : undefined,
      // A newly activated key has not passed a tester check yet.
      testerCheckedAt: undefined,
    });
  } catch (err) {
    logWarn(`could not write license.json: ${String(err)}`);
    throw err;
  }
  return state;
}

/** True when the stored `key` is a non-tester key that currently grants Pro. */
function paidKeyGrantsPro(store: LicenseStore, key: string, now: Date): boolean {
  const stored = storedKeyState(store, key, now);
  return stored.tier === 'pro' && stored.typ !== TESTER_TYP;
}

/** The `plan` a `license_activated` telemetry event reports (TL-9). */
export type LicensePlan = 'tester' | 'subscription' | 'lifetime';

/**
 * The plan to report for an activation result, or null when the activation
 * did not grant Pro (nothing was saved, so nothing is reported). Testers are
 * their own plan so they never count as a sale; a later paid key on the same
 * Mac reports `subscription` or `lifetime`.
 */
export function licenseActivatedPlan(state: LicenseState): LicensePlan | null {
  if (state.tier !== 'pro' || (state.status !== 'valid' && state.status !== 'grace')) return null;
  if (state.typ === TESTER_TYP) return 'tester';
  return state.kind ?? null;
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
  const { trialStartedAt, revokedKeyHashes } = readStore();
  try {
    // The revocation list survives removal so a refunded key can't be re-pasted.
    if (trialStartedAt || revokedKeyHashes?.length) writeStore({ trialStartedAt, revokedKeyHashes });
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

/** When the stored lifetime key last passed an online check (or was activated). */
export function getLifetimeCheckedAt(): string | undefined {
  return readStore().lifetimeCheckedAt;
}

/** Record a successful online lifetime check, restarting the offline window.
 *  Never throws: a lost write only means the next launch checks again. */
export function recordLifetimeCheck(now: Date = new Date()): void {
  try {
    writeStore({ ...readStore(), lifetimeCheckedAt: now.toISOString() });
  } catch (err) {
    logWarn(`could not record lifetime license check: ${String(err)}`);
  }
}

/** When the stored tester key last passed an online status check. */
export function getTesterCheckedAt(): string | undefined {
  return readStore().testerCheckedAt;
}

/** Record a successful online tester key check (throttles the next one).
 *  Never throws: a lost write only means the next trigger checks again. */
export function recordTesterCheck(now: Date = new Date()): void {
  try {
    writeStore({ ...readStore(), testerCheckedAt: now.toISOString() });
  } catch (err) {
    logWarn(`could not record tester license check: ${String(err)}`);
  }
}

/** Flag `key` as revoked by the server (a refunded purchase, or a revoked or
 *  replaced tester key): Pro drops and the key can't be re-activated offline.
 *  Stores only its hash. Never throws. */
export function markKeyRevoked(key: string): void {
  try {
    const store = readStore();
    const hash = keyHash(key);
    const revokedKeyHashes = [...(store.revokedKeyHashes ?? []).filter((h) => h !== hash), hash];
    writeStore({ ...store, revokedKeyHashes });
  } catch (err) {
    logWarn(`could not record license revocation: ${String(err)}`);
  }
}

/** True when the server has already reported `key` revoked on this Mac. */
export function isKeyRevokedLocally(key: string): boolean {
  return revokedIn(readStore(), key);
}
