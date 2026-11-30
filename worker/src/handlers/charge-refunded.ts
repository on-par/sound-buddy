// `charge.refunded` handler (#119) — refund record + Founding revocation.
//
// Every refunded charge gets a `refund:<charge_id>` record with a
// manual-follow-up flag (unchanged since #119).
//
// A FULL refund of a Founding (payment-mode Checkout) purchase also revokes it
// (Terms: "A refunded purchase loses its Pro entitlement"):
//   - writes `revoked:sess:<session_id>` + legacy-key indexes (revocation.ts),
//   - which makes GET /api/license refuse the session, POST
//     /api/license/refresh report lifetime keys for it as revoked, and
//     GET /api/stripe/founding-count stop counting it (the seat returns),
//   - and purges this colo's cached founding count so the drop shows promptly.
//
// A PARTIAL refund records only — the purchase still stands, so the buyer keeps
// Pro and the seat stays sold (see `isFullRefund`). Refunds of charges with no
// payment-mode Checkout Session (subscription invoices, manual charges) record
// only; subscription entitlement follows the subscription's status instead.
//
// The charge → session link is looked up at Stripe
// (`checkout.sessions.list({ payment_intent })`), so it works for purchases
// made before this handler shipped. A lookup failure throws, the webhook
// returns 500, and Stripe retries; the dispatcher's `evt:<id>` marker is only
// written after a handler returns.
//
// SECURITY (normative): never log the payload body, email, or KV values. Log
// event ids / charge ids / session ids / outcomes only.

import Stripe from "stripe";
import type { Env } from "../index";
import { sessionRecordKey, type SessionRecord } from "./checkout-completed";
import { foundingCountCacheKey } from "./founding-count";
import { emailHashOf, isFullRefund, recordRevocation } from "../revocation";

/** Non-secret refund metadata persisted for manual follow-up. */
export interface RefundRecord {
  chargeId: string;
  amountRefunded: number;
  currency: string;
  reason?: string;
  email?: string;
  followUp: true;
  refundedAt: string;
}

/** KV key for a refunded charge's manual-follow-up record. */
export const refundRecordKey = (chargeId: string): string => `refund:${chargeId}`;

/** Injectable seams so tests never hit the live Stripe API or Workers cache. */
export interface ChargeRefundedDeps {
  /** Build the Stripe client used to find the charge's Checkout Session. */
  getStripe?: (env: Env) => Stripe;
  /** Cache holding the founding-count response; purged on revocation. */
  cache?: Pick<Cache, "delete">;
}

/* c8 ignore start -- constructs a real Stripe client / reads the Workers-only
 * caches.default global; every test injects getStripe and cache. */
function defaultStripe(env: Env): Stripe {
  return new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
  });
}

function defaultCache(): Pick<Cache, "delete"> {
  return caches.default;
}
/* c8 ignore stop */

/** Resolve an object-or-id reference to its id string. */
function idOf(ref: string | { id: string } | null | undefined): string | undefined {
  if (!ref) return undefined;
  return typeof ref === "string" ? ref : ref.id;
}

/** The payment-mode (Founding) Checkout Session that produced this
 *  PaymentIntent, or undefined when there is none. */
async function foundingSessionFor(
  stripe: Stripe,
  paymentIntentId: string,
): Promise<Stripe.Checkout.Session | undefined> {
  const { data } = await stripe.checkout.sessions.list({
    payment_intent: paymentIntentId,
    limit: 1,
  });
  const session = data[0];
  return session?.mode === "payment" ? session : undefined;
}

/** Read the non-secret `sess:<id>` record, if the mint webhook wrote one. */
async function readSessionRecord(
  kv: KVNamespace,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  const raw = await kv.get(sessionRecordKey(sessionId));
  return raw === null ? undefined : (JSON.parse(raw) as SessionRecord);
}

/**
 * Handle a verified `charge.refunded` event: record the refund, and revoke the
 * Founding purchase when the refund is full. Idempotent — a replay rewrites the
 * same records (and the dispatcher's `evt:<id>` marker normally stops replays).
 */
export async function handleChargeRefunded(
  event: Stripe.Event,
  env: Env,
  _ctx: ExecutionContext,
  deps: ChargeRefundedDeps = {},
): Promise<void> {
  const charge = event.data.object as Stripe.Charge;
  const refund = charge.refunds?.data?.[0];
  const reason = refund?.reason ?? undefined;
  const email = charge.receipt_email ?? charge.billing_details?.email ?? undefined;

  const record: RefundRecord = {
    chargeId: charge.id,
    amountRefunded: charge.amount_refunded ?? 0,
    currency: charge.currency,
    ...(reason ? { reason } : {}),
    ...(email ? { email } : {}),
    followUp: true,
    // `charge.created` is the charge's original creation time, not the
    // refund time, and is always present — it would win an `?? event.created`
    // fallback and silently misdate every refund. The refund object's own
    // `created` is the actual refund timestamp; `event.created` (when Stripe
    // emitted this webhook) is the next-best fallback if it's absent.
    refundedAt: new Date((refund?.created ?? event.created) * 1000).toISOString(),
  };

  await env.LICENSE_KV.put(refundRecordKey(charge.id), JSON.stringify(record));

  if (!isFullRefund(charge)) {
    console.log(`charge.refunded ${event.id}: partial refund for ${charge.id} — recorded, not revoked`);
    return;
  }

  const paymentIntentId = idOf(charge.payment_intent);
  if (!paymentIntentId) {
    console.log(`charge.refunded ${event.id}: ${charge.id} has no PaymentIntent — recorded only`);
    return;
  }
  const session = await foundingSessionFor((deps.getStripe ?? defaultStripe)(env), paymentIntentId);
  if (!session) {
    console.log(`charge.refunded ${event.id}: ${charge.id} is not a Founding purchase — recorded only`);
    return;
  }

  // Prefer the email the key was minted for (sess: record / session), which is
  // what a legacy key's `email` claim carries; the receipt email is a fallback.
  const sessRecord = await readSessionRecord(env.LICENSE_KV, session.id);
  const mintedEmail =
    sessRecord?.email ?? session.customer_details?.email ?? session.customer_email ?? email;

  await recordRevocation(env.LICENSE_KV, {
    sessionId: session.id,
    chargeId: charge.id,
    paymentIntentId,
    ...(sessRecord?.latestKeyHash ? { keyHash: sessRecord.latestKeyHash } : {}),
    ...(mintedEmail ? { emailHash: await emailHashOf(mintedEmail) } : {}),
    reason: "refund",
    amount: charge.amount,
    amountRefunded: charge.amount_refunded,
    currency: charge.currency,
    revokedAt: record.refundedAt,
  });

  try {
    await (deps.cache ?? defaultCache()).delete(foundingCountCacheKey(env.APP_ORIGIN));
  } catch {
    // Best-effort: the 60s TTL bounds staleness if the purge fails.
    console.warn(`charge.refunded ${event.id}: founding-count cache purge failed — TTL will expire it`);
  }

  console.log(
    `charge.refunded ${event.id}: revoked Founding session ${session.id} for ${charge.id}; seat returned`,
  );
}
