// `GET /api/stripe/founding-checkout` — the Worker owns Founding checkout.
//
// WHY: the site used to link straight to the Founding Stripe Payment Link,
// capped by Stripe's `restrictions.completed_sessions.limit`. Stripe keeps
// counting a refunded session against that limit, so a full refund returned
// the seat in OUR count (charge-refunded.ts → revocation.ts → founding-count.ts)
// but left the link used up. Our count is now the only Founding cap: this route
// checks it and only then asks Stripe for a Checkout Session.
//
// FLOW:
//   1. FOUNDING_PRICE_ID unset, or the seat count cannot be read → 503 (fail
//      closed; never a priceless or uncounted session).
//   2. Live (uncached) count at or past FOUNDING_CAP → 303 back to the site's
//      pricing section, whose count line says sold out. Stripe is never called.
//   3. Otherwise create a payment-mode Checkout Session for one Founding price
//      — the same purchase the Payment Link sold — and 303 to its URL.
//
// Sessions created here are payment-mode, so checkout-completed.ts mints them
// exactly like Payment Link sessions, and founding-count.ts counts them by the
// same `sess:` record.
//
// LAST-SEAT RACE (accepted, documented in ADR 0170): the check counts minted
// seats only, not open sessions. Buyers who open checkout while the last seat
// is free can all finish paying within the session's expiry
// (FOUNDING_CHECKOUT_TTL_SECONDS), so the cap can be passed by the number of
// people checking out at that moment. Holding seats for open sessions would
// let anyone (or any link unfurler, since this is a GET) lock the cap for half
// an hour, which is worse at a 10-seat cap than a rare oversell that can be
// refunded or honoured.
//
// SECURITY: never log STRIPE_SECRET_KEY, request bodies, KV values, or a
// Checkout Session id (GET /api/license signs a key for whoever holds one; see
// license.ts). Log outcomes and Stripe error types only.

import Stripe from "stripe";
import type { Env } from "../index";
import { escapeHtml, html } from "../http";
import { foundingCountCacheKey, readFoundingStatus, type FoundingStatus } from "./founding-count";

/** Path of the Founding checkout route. The site's Founding CTA moves here in a
 *  follow-up PR, after this route is deployed (ADR 0170). */
export const FOUNDING_CHECKOUT_PATH = "/api/stripe/founding-checkout";

/** Stripe rejects a Checkout Session `expires_at` under 30 minutes from creation. */
export const STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS = 30 * 60;

/** Headroom over Stripe's minimum so request latency can't push us under it. */
const EXPIRY_HEADROOM_SECONDS = 60;

/** Founding sessions expire as soon as Stripe allows, plus headroom. */
export const FOUNDING_CHECKOUT_TTL_SECONDS =
  STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS + EXPIRY_HEADROOM_SECONDS;

/** Metadata tag on every session this route creates (traceability only — the
 *  mint path keys on payment mode, not on this tag). */
const FOUNDING_METADATA = { sb_product: "founding_lifetime" } as const;

/** Guarantee shown next to Stripe's pay button (product-owner-approved copy;
 *  matches the site's 14-day money-back guarantee). */
export const FOUNDING_SUBMIT_MESSAGE =
  "A 14-day money-back guarantee covers this purchase. Email support@soundbuddy.online and we refund it in full. No questions asked.";

const MS_PER_SECOND = 1000;

/** Injectable seams so tests mock Stripe at the fetch boundary. */
export interface FoundingCheckoutDeps {
  /** fetch used by the Stripe SDK; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Clock in epoch ms. */
  now?: () => number;
  /** Cache holding the public founding-count response; purged when sold out. */
  cache?: Pick<Cache, "delete">;
}

/* c8 ignore start -- caches.default is a Workers-only global; tests inject deps.cache */
function defaultCache(): Pick<Cache, "delete"> {
  return caches.default;
}
/* c8 ignore stop */

/** 303 with no caching — every click must re-check the seat count. */
function seeOther(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store" },
  });
}

/** Buyer-facing 503 that says what to do next. */
function checkoutUnavailable(env: Env): Response {
  const support = escapeHtml(env.SUPPORT_EMAIL);
  return html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Checkout unavailable · Sound Buddy</title></head>` +
      `<body><h1>Founding checkout is unavailable right now</h1>` +
      `<p>You have not been charged. Try again in a few minutes, or email ` +
      `<a href="mailto:${support}">${support}</a> and we will help you buy.</p></body></html>`,
    503,
    { "cache-control": "no-store" },
  );
}

/** The Checkout Session that matches what the Founding Payment Link sold. */
export function foundingSessionParams(
  env: Env,
  priceId: string,
  nowMs: number,
): Stripe.Checkout.SessionCreateParams {
  const origin = env.APP_ORIGIN;
  return {
    mode: "payment",
    line_items: [{ price: priceId, quantity: 1 }],
    // `{CHECKOUT_SESSION_ID}` is Stripe's literal template — not URL-encoded.
    success_url: `${origin}/activate?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/#pricing`,
    allow_promotion_codes: false,
    automatic_tax: { enabled: false },
    custom_text: { submit: { message: FOUNDING_SUBMIT_MESSAGE } },
    expires_at: Math.floor(nowMs / MS_PER_SECOND) + FOUNDING_CHECKOUT_TTL_SECONDS,
    metadata: { ...FOUNDING_METADATA },
  };
}

/** GET /api/stripe/founding-checkout → 303 to Stripe Checkout, or back to
 *  pricing when sold out. */
export async function handleFoundingCheckout(
  _request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: FoundingCheckoutDeps = {},
): Promise<Response> {
  const priceId = env.FOUNDING_PRICE_ID?.trim();
  if (!priceId) {
    console.error(
      "founding-checkout: FOUNDING_PRICE_ID is not set — refusing to open checkout. Set it in worker/wrangler.jsonc vars and redeploy.",
    );
    return checkoutUnavailable(env);
  }

  let status: FoundingStatus;
  try {
    status = await readFoundingStatus(env);
  } catch (err) {
    // Fail closed: no seat count, no session.
    const name = err instanceof Error ? err.name : "unknown";
    console.error(`founding-checkout: seat count read failed (${name})`);
    return checkoutUnavailable(env);
  }

  if (status === "sold_out") {
    try {
      // Same colo as the buyer, so the pricing section they land on reads the
      // fresh sold-out count instead of a cached some_left.
      await (deps.cache ?? defaultCache()).delete(foundingCountCacheKey(env.APP_ORIGIN));
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      console.warn(`founding-checkout: founding-count cache purge failed (${name}) — TTL will expire it`);
    }
    console.log("founding-checkout: sold out — no session created");
    return seeOther(`${env.APP_ORIGIN}/#pricing`);
  }

  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(deps.fetch),
  });
  const nowMs = (deps.now ?? Date.now)();

  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.create(foundingSessionParams(env, priceId, nowMs));
  } catch (err) {
    const type = err instanceof Stripe.errors.StripeError ? err.type : "unknown";
    console.error(`founding-checkout: Stripe session create failed (${type})`);
    return checkoutUnavailable(env);
  }

  if (!session.url) {
    console.error("founding-checkout: Stripe returned a session with no URL");
    return checkoutUnavailable(env);
  }

  console.log("founding-checkout: session created");
  return seeOther(session.url);
}
