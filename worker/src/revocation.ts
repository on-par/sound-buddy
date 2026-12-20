// Founding lifetime-license revocation on refund — the server-side record that
// GET /api/license, POST /api/license/refresh, and GET /api/stripe/founding-count
// consult once a Founding purchase is fully refunded (Terms: "A refunded
// purchase loses its Pro entitlement").
//
// STORAGE (LICENSE_KV — no new binding, no migration):
//
//   revoked:sess:<checkout_session_id>  → RevocationRecord (JSON, no key material)
//   revoked:key:<sha256(webhook key)>   → <checkout_session_id>   (legacy-key index)
//   revoked:email:<sha256(email)>       → <checkout_session_id>   (legacy-key index)
//
// The session record is the source of truth and the founding-count exclusion
// set. The two index keys only exist for lifetime keys minted BEFORE the `sid`
// claim shipped: those keys carry no session id, so the only links back to the
// refunded purchase are the webhook-minted key's hash (stored on `sess:<id>`)
// and the buyer's email. Keys minted after this change carry `sid` and are
// matched by session alone.
//
// KNOWN EDGE (legacy keys only): a buyer who bought two Founding seats on the
// same email and refunded one would see their other legacy (no-`sid`) key
// refused by the email fallback too. Founding is capped (FOUNDING_CAP) and the
// fix is a support reissue, which mints a `sid`-bearing key.
//
// SECURITY: never log or store a signed `SB1.` string or a plain email here —
// only hashes and Stripe object ids.

import { sha256Hex } from "./license-sign";

/** KV prefix for a refunded Founding session's revocation record. */
export const REVOCATION_PREFIX = "revoked:sess:";

/** KV key for a refunded Founding session's revocation record. */
export const revocationRecordKey = (sessionId: string): string =>
  `${REVOCATION_PREFIX}${sessionId}`;

/** KV index: hash of the webhook-minted key → revoked session id. */
export const revokedKeyHashKey = (keyHash: string): string => `revoked:key:${keyHash}`;

/** KV index: hash of the normalized buyer email → revoked session id. */
export const revokedEmailKey = (emailHash: string): string => `revoked:email:${emailHash}`;

/** Non-secret revocation metadata. Holds hashes and Stripe ids only. */
export interface RevocationRecord {
  /** Checkout Session id of the refunded Founding purchase. */
  sessionId: string;
  chargeId: string;
  paymentIntentId?: string;
  /** SHA-256 of the webhook-minted key (from `sess:<id>.latestKeyHash`). */
  keyHash?: string;
  /** SHA-256 of the trimmed, lowercased buyer email. */
  emailHash?: string;
  reason: "refund";
  /** Charge amount and refunded amount, in the currency's minor unit. */
  amount: number;
  amountRefunded: number;
  currency: string;
  revokedAt: string;
}

/** The fields of a Stripe Charge this module reads. */
export interface RefundableCharge {
  refunded?: boolean | null;
  amount?: number | null;
  amount_refunded?: number | null;
}

/**
 * Only a FULL refund revokes and returns the seat. A partial refund (a goodwill
 * credit, a tax correction) leaves the buyer entitled — the purchase still
 * stands. Stripe sets `charge.refunded` once the whole amount is refunded, so a
 * series of partial refunds that reaches the total revokes on the event that
 * completes it. The amount comparison covers a payload missing `refunded`.
 */
export function isFullRefund(charge: RefundableCharge): boolean {
  if (charge.refunded === true) return true;
  const amount = charge.amount ?? 0;
  return amount > 0 && (charge.amount_refunded ?? 0) >= amount;
}

/** SHA-256 of a trimmed, lowercased email — the email index's lookup key. */
export function emailHashOf(email: string): Promise<string> {
  return sha256Hex(email.trim().toLowerCase());
}

/** Persist a revocation record and its legacy-key indexes. Idempotent: a
 * replay rewrites the same values. */
export async function recordRevocation(
  kv: KVNamespace,
  record: RevocationRecord,
): Promise<void> {
  await kv.put(revocationRecordKey(record.sessionId), JSON.stringify(record));
  if (record.keyHash) {
    await kv.put(revokedKeyHashKey(record.keyHash), record.sessionId);
  }
  if (record.emailHash) {
    await kv.put(revokedEmailKey(record.emailHash), record.sessionId);
  }
}

/** True when the Checkout Session has been revoked by a full refund. */
export async function isSessionRevoked(kv: KVNamespace, sessionId: string): Promise<boolean> {
  return (await kv.get(revocationRecordKey(sessionId))) !== null;
}

/** Every revoked session id, paging `list()` over key names only. */
export async function listRevokedSessionIds(kv: KVNamespace): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({
      prefix: REVOCATION_PREFIX,
      ...(cursor ? { cursor } : {}),
    });
    for (const { name } of page.keys) ids.add(name.slice(REVOCATION_PREFIX.length));
    if (page.list_complete) return ids;
    cursor = page.cursor;
  }
}

/** The verified payload claims revocation lookup reads. */
export interface RevocationClaims {
  sid?: string;
  email?: string;
}

/**
 * Is this (already signature-verified) lifetime key revoked? A key with a
 * `sid` claim is matched by session only. A legacy key without one is matched
 * by its own hash, then by its email (see the file header's known edge).
 */
export async function isLifetimeKeyRevoked(
  kv: KVNamespace,
  presentedKey: string,
  claims: RevocationClaims,
): Promise<boolean> {
  if (typeof claims.sid === "string" && claims.sid) {
    return isSessionRevoked(kv, claims.sid);
  }
  if ((await kv.get(revokedKeyHashKey(await sha256Hex(presentedKey)))) !== null) {
    return true;
  }
  if (typeof claims.email === "string" && claims.email) {
    return (await kv.get(revokedEmailKey(await emailHashOf(claims.email)))) !== null;
  }
  return false;
}
