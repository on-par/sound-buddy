// Stripe / licensing API Worker (#107) — routing & config scaffold.
//
// This is the foundation the Stripe launch epic (#123) builds on: health check,
// webhook (#108), and the license fetch + activation page (#112) are wired up
// here.
//
// SECURITY (normative — 2026-07-08 keypair review): never log private key
// material, signed `SB1.` license strings, webhook payload bodies, or KV values.
// `wrangler tail` / Logpush capture logs. Log event ids/types and outcomes only.

import { json } from "./http";
import { handleStripeWebhook } from "./webhook";
import { handleGetLicense } from "./handlers/license";
import { handleRefreshLicense } from "./handlers/license-refresh";
import { handleActivate } from "./handlers/activate";
import { handleFoundingCount } from "./handlers/founding-count";
import { FOUNDING_CHECKOUT_PATH, handleFoundingCheckout } from "./handlers/founding-checkout";
import { handleIngestEvent } from "./handlers/ingest";
import { handleWaitlistSignup } from "./handlers/waitlist";
import { handleInvite, handleListInvitees } from "./handlers/waitlist-invite";
import { handleDeleteFeedbackAudio, handleFeedbackUploadUrl } from "./handlers/feedback-audio";
import { handleUsageFunnel } from "./handlers/usage-rollup";
import { handleTesterGrants, handleTesterIssue, handleTesterRevoke } from "./handlers/tester";

/**
 * Environment bindings declared in wrangler.jsonc. Secret values
 * (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, LICENSE_SIGNING_PRIVATE_KEY,
 * RESEND_API_KEY, GITHUB_ISSUES_TOKEN, WAITLIST_ADMIN_TOKEN, USAGE_ADMIN_TOKEN,
 * TESTER_ADMIN_TOKEN, LINEAR_API_KEY) are injected out-of-band via
 * `wrangler secret put` and are added to this interface by the stories that
 * consume them.
 */
export interface Env {
  /** KV namespace holding issued licenses / activation state. */
  LICENSE_KV: KVNamespace;
  /** Founding-license count cap (string; parse where used). */
  FOUNDING_CAP: string;
  /**
   * Stripe Price id `price_…` the Founding checkout route sells. Non-secret;
   * set in wrangler `vars`. Optional in the type so test envs need not carry
   * it, but GET /api/stripe/founding-checkout fails closed (503) when unset.
   */
  FOUNDING_PRICE_ID?: string;
  /** Transactional email sender address. */
  FROM_EMAIL: string;
  /** Support contact shown in transactional email. */
  SUPPORT_EMAIL: string;
  /** Stripe Customer Portal login URL shown in transactional email. */
  CUSTOMER_PORTAL_URL: string;
  /** Desktop app activation origin. */
  APP_ORIGIN: string;
  /** Stripe webhook signing secret `whsec_…` (secret; `wrangler secret put`). */
  STRIPE_WEBHOOK_SECRET: string;
  /**
   * Stripe REST API key `sk_…` / `rk_…` (secret; H4, `wrangler secret put`).
   * Used by the `invoice.paid` handler (#110) to expand the customer /
   * subscription when the webhook payload lacks an email or period end. Never
   * logged.
   */
  STRIPE_SECRET_KEY: string;
  /**
   * Ed25519 license signing key, pkcs8 PEM (secret; H3/H4, `wrangler secret
   * put`). Imported non-extractable via `importSigningKey` (#109); the PEM must
   * not be referenced after import and is never logged.
   */
  LICENSE_SIGNING_PRIVATE_KEY: string;
  /** Resend API key for transactional license email (secret; `wrangler secret put`). */
  RESEND_API_KEY: string;
  /**
   * Signing-key id stamped into every minted key's `kid` claim (#109). Purely
   * informational — the app verifies against its embedded public key and never
   * gates on `kid` — but stable so keys can be traced to a signing key and a
   * future rotation stays auditable. Non-secret; set in wrangler `vars`.
   */
  LICENSE_SIGNING_KID: string;
  /**
   * Ed25519 license verify key, spki PEM (#113) — the same public key embedded
   * in the app. Public keys are not secret; set in wrangler `vars`, not via
   * `wrangler secret put`. Used by `/api/license/refresh` to verify a
   * presented key's signature before any KV/Stripe lookup.
   */
  LICENSE_PUBLIC_KEY: string;
  /** KV namespace holding ingested feedback/crash/telemetry events (#475). */
  EVENTS_KV: KVNamespace;
  /** KV namespace holding waitlist signups (#599), keyed by lowercased email. */
  WAITLIST_KV: KVNamespace;
  /**
   * Resend Audience that waitlist signups are mirrored into (#640), so
   * broadcasts, unsubscribe handling, and bounce processing live with the email
   * vendor rather than in this Worker. Non-secret id; set in wrangler `vars`.
   * Optional: unset or empty means the sync is skipped and logged rather than
   * throwing, so the Worker runs fine before the Audience exists.
   */
  WAITLIST_AUDIENCE_ID?: string;
  /**
   * Shared-secret bearer token for the waitlist admin endpoints (#642)
   * (`GET /api/waitlist/invitees`, `POST /api/waitlist/invite`). Secret; set
   * via `wrangler secret put WAITLIST_ADMIN_TOKEN`. Optional: unset means the
   * admin endpoints are disabled (always 401) — safe default for any deploy
   * that hasn't provisioned it.
   */
  WAITLIST_ADMIN_TOKEN?: string;
  /**
   * Shared-secret bearer token for the private usage-funnel rollup
   * (`GET /api/usage/funnel`, v0.9.18). Secret; set via
   * `wrangler secret put USAGE_ADMIN_TOKEN`. Deliberately separate from
   * WAITLIST_ADMIN_TOKEN so either can be rotated or revoked alone. Optional:
   * unset means the rollup is disabled (always 401).
   */
  USAGE_ADMIN_TOKEN?: string;
  /**
   * Shared-secret bearer token for the tester-access admin API (TL-9:
   * `POST /api/tester/issue`, `POST /api/tester/revoke`,
   * `GET /api/tester/grants`). Secret; set via
   * `wrangler secret put TESTER_ADMIN_TOKEN`. Separate from the waitlist and
   * usage tokens so each can be rotated alone. Optional: unset means the
   * tester routes are disabled (always 401).
   */
  TESTER_ADMIN_TOKEN?: string;
  /**
   * Fine-grained GitHub PAT used to file feedback issues on `on-par/sound-buddy`
   * (#929, epic #927). Scoped to that one repository with the single `issues:write`
   * permission — no other repo, no other permission. Secret; set via
   * `wrangler secret put GITHUB_ISSUES_TOKEN` (see
   * docs/github-issues-token-provisioning.md) and never logged. Fine-grained PATs
   * expire, so a consumer must treat an empty or rejected token as a handled path,
   * not an assertion.
   */
  GITHUB_ISSUES_TOKEN: string;
  /**
   * Private R2 bucket holding audio clips users attach to feedback, under
   * `feedback/<uuid>/<filename>` (see docs/adr, feedback audio upload). Never
   * public; a lifecycle rule deletes `feedback/` after 30 days. Optional: unset
   * means audio attachments are disabled (503 on upload-url, `audioKey` rejected).
   */
  FEEDBACK_AUDIO?: R2Bucket;
  /** Cloudflare account id for the R2 S3 endpoint
   * `<id>.r2.cloudflarestorage.com`. Set out-of-band (`wrangler secret put`). */
  R2_ACCOUNT_ID?: string;
  /** R2 API token access key id, scoped to the feedback bucket (secret). */
  R2_ACCESS_KEY_ID?: string;
  /** R2 API token secret access key (secret; never logged). */
  R2_SECRET_ACCESS_KEY?: string;
  /** Bucket name behind FEEDBACK_AUDIO, used to build S3 presigned URLs.
   * Non-secret; set in wrangler `vars`. Must match the binding's bucket. */
  R2_FEEDBACK_BUCKET?: string;
  /**
   * Shared-secret bearer token for `DELETE /api/feedback/audio` (admin delete
   * by key). Same pattern as WAITLIST_ADMIN_TOKEN, separate secret so the two
   * admin scopes don't share a credential. Set via `wrangler secret put
   * FEEDBACK_ADMIN_TOKEN`. Optional: unset means the endpoint always 401s.
   */
  FEEDBACK_ADMIN_TOKEN?: string;
  /**
   * Flag (ADR-0164): `"1"` turns on filing feedback as a public GitHub issue
   * via GITHUB_ISSUES_TOKEN, alongside the Linear ticket. Default OFF — unset,
   * empty, or any other value means no GitHub call. Non-secret; set in wrangler
   * `vars`.
   */
  FEEDBACK_GITHUB_ISSUES_ENABLED?: string;
  /**
   * ADR-0164 receipt gate: only the exact value "true" lets the Worker email a
   * feedback receipt (it also needs RESEND_API_KEY). Unset, empty, or any
   * other value means no receipt. Default off until the receipt copy is
   * approved. Non-secret; set in wrangler `vars`.
   */
  FEEDBACK_RECEIPT_ENABLED?: string;
  /**
   * Linear API key used to file private feedback tickets (ADR-0164). Secret;
   * set via `wrangler secret put LINEAR_API_KEY` and never logged. Optional:
   * unset means no Linear call and feedback falls back to EVENTS_KV.
   */
  LINEAR_API_KEY?: string;
  /**
   * Linear team id that feedback tickets are filed into (ADR-0164). The
   * `sb-feedback` label and the `Triage` state are resolved by name inside this
   * team. Account-specific; set out-of-band like LINEAR_API_KEY. Optional:
   * unset means no Linear call and feedback falls back to EVENTS_KV.
   */
  LINEAR_TEAM_ID?: string;
}

type RouteHandler = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

interface Route {
  method: string;
  path: string;
  handler: RouteHandler;
}

/** Liveness probe — no bindings, no secrets, always 200. */
const health: RouteHandler = () => json({ status: "ok", service: "sound-buddy-api" });

// Exact-path routes. Kept as a flat table so later stories append their own
// handlers without touching the dispatcher below.
const routes: Route[] = [
  { method: "GET", path: "/api/stripe/health", handler: health },
  { method: "GET", path: "/api/stripe/founding-count", handler: handleFoundingCount },
  { method: "GET", path: FOUNDING_CHECKOUT_PATH, handler: handleFoundingCheckout },
  { method: "POST", path: "/api/stripe/webhook", handler: handleStripeWebhook },
  { method: "GET", path: "/api/license", handler: handleGetLicense },
  { method: "POST", path: "/api/license/refresh", handler: handleRefreshLicense },
  { method: "GET", path: "/activate", handler: handleActivate },
  { method: "POST", path: "/api/ingest", handler: handleIngestEvent },
  { method: "POST", path: "/api/waitlist", handler: handleWaitlistSignup },
  { method: "GET", path: "/api/waitlist/invitees", handler: handleListInvitees },
  { method: "POST", path: "/api/waitlist/invite", handler: handleInvite },
  { method: "POST", path: "/api/feedback/upload-url", handler: handleFeedbackUploadUrl },
  { method: "DELETE", path: "/api/feedback/audio", handler: handleDeleteFeedbackAudio },
  { method: "GET", path: "/api/usage/funnel", handler: handleUsageFunnel },
  { method: "POST", path: "/api/tester/issue", handler: handleTesterIssue },
  { method: "POST", path: "/api/tester/revoke", handler: handleTesterRevoke },
  { method: "GET", path: "/api/tester/grants", handler: handleTesterGrants },
];

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  const byPath = routes.filter((route) => route.path === pathname);
  if (byPath.length === 0) {
    return json({ error: "not_found" }, 404);
  }

  const route = byPath.find((r) => r.method === request.method);
  if (!route) {
    const allow = byPath.map((r) => r.method).join(", ");
    return json({ error: "method_not_allowed" }, 405, { allow });
  }

  return route.handler(request, env, ctx);
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
