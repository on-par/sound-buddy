// Pure preflight check shared by check-founding-checkout.mjs and its tests
// (#1528). No I/O, no process.exit — mirrors the lib/pricing-invariants.mjs
// and lib/site-mode-invariants.mjs seams.

import { PLACEHOLDER_FOUNDING_URL } from './live-parity.mjs';

export const FOUNDING_CHECKOUT_ENV_VAR = 'PUBLIC_FOUNDING_CHECKOUT_URL';

/** The Worker's Founding checkout route (worker/src/handlers/founding-checkout.ts).
 *  It checks our own seat count before it opens a Stripe Checkout Session, so
 *  a refund returns the seat. A Founding Payment Link would not: Stripe keeps
 *  counting a refunded session against the link's completed-sessions limit.
 *  Absolute so preview deploys on other hosts still reach the Worker. */
export const FOUNDING_CHECKOUT_ROUTE_URL = 'https://soundbuddy.online/api/stripe/founding-checkout';

const STRIPE_PAYMENT_LINK_HOST = 'buy.stripe.com';
const STRIPE_TEST_LINK_PREFIX = '/test_';
const RUNBOOK = 'worker/docs/live-provisioning.md §8';

/** Parse `value` as a URL, or undefined. */
function parseUrl(value) {
  try { return new URL(value); } catch { return undefined; }
}

/** A real (non-placeholder) https Payment Link on buy.stripe.com, no credentials. */
function isPaymentLink(value, placeholder) {
  const url = parseUrl(value);
  return Boolean(value && value !== placeholder && url && url.protocol === 'https:' &&
    url.host === STRIPE_PAYMENT_LINK_HOST && !url.username && !url.password && url.pathname !== '/');
}

/** Founding must go through the Worker route. A test-mode Payment Link is
 *  still accepted so CI's synthetic value and test-mode deploys build (a test
 *  link sells nothing real); a live Founding Payment Link is refused. */
function isFoundingCheckout(value) {
  if (value === FOUNDING_CHECKOUT_ROUTE_URL) return true;
  return isPaymentLink(value, PLACEHOLDER_FOUNDING_URL) &&
    parseUrl(value).pathname.startsWith(STRIPE_TEST_LINK_PREFIX);
}

/**
 * Preflight the live-mode checkout config. Live-mode `npm run build` refuses
 * to ship a $199 "Buy Founding Lifetime" CTA that points at a dead link
 * (#1528) or that bypasses our Founding seat count (ADR 0167: Founding must
 * use the Worker route) — this mirrors the app's fail-closed packaging gate
 * (ADR-0093) for the site's deploy path.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]} human-readable problems (empty === OK)
 */
export function checkFoundingCheckoutConfig(env) {
  // Same fail-safe rule as site/src/lib/site-mode.ts resolveSiteMode — .mjs
  // scripts can't import the .ts lib, so this mirrors it by value.
  if (env.PUBLIC_SITE_MODE?.trim() !== 'live') return [];

  const problems = [];
  const founding = env[FOUNDING_CHECKOUT_ENV_VAR]?.trim() ?? '';
  if (!isFoundingCheckout(founding)) {
    problems.push(`${FOUNDING_CHECKOUT_ENV_VAR} is missing, a placeholder, a live Payment Link, or invalid. Set ${FOUNDING_CHECKOUT_ENV_VAR} to ${FOUNDING_CHECKOUT_ROUTE_URL} in the site build environment; see ${RUNBOOK}.`);
  }
  for (const [name, placeholder] of [
    ['PUBLIC_PRO_MONTHLY_CHECKOUT_URL', 'https://buy.stripe.com/sound-buddy-pro-monthly'],
    ['PUBLIC_PRO_ANNUAL_CHECKOUT_URL', 'https://buy.stripe.com/sound-buddy-pro-annual'],
  ]) {
    if (!isPaymentLink(env[name]?.trim() ?? '', placeholder)) {
      problems.push(`${name} is missing, a placeholder, or invalid. Set ${name} to its real https://buy.stripe.com Payment Link in the site build environment; see ${RUNBOOK}.`);
    }
  }
  return problems;
}
