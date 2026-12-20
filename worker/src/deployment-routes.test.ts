import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { matchRoutes, parseRoutes } from "miniflare";
import { unstable_readConfig } from "wrangler";
import { expect, it } from "vitest";
import { FEEDBACK_AUDIO_PREFIX } from "./feedback-audio";

// Use Cloudflare's own URL matcher: handler tests alone cannot detect a
// deployment route that sends Stripe's query-bearing redirect to the website.
const config = unstable_readConfig({
  config: join(dirname(fileURLToPath(import.meta.url)), "../wrangler.jsonc"),
});
const routes = parseRoutes(new Map([["licensing", (config.routes ?? []).map(
  (route: string | { pattern: string }) => typeof route === "string" ? route : route.pattern,
)]]));

it.each(["/activate", "/api/license"])(
  "routes Stripe's %s URL, including its checkout session, to licensing",
  (path) => {
    expect(matchRoutes(routes, new URL(
      `https://soundbuddy.online${path}?session_id=cs_live_example`,
    ))).toBe("licensing");
  },
);

// Feedback audio endpoints must reach this worker, including the admin
// delete's ?key= query string.
it.each(["/api/feedback/upload-url", "/api/feedback/audio?key=feedback/x/y.wav"])(
  "routes %s to licensing",
  (path) => {
    expect(matchRoutes(routes, new URL(`https://soundbuddy.online${path}`))).toBe("licensing");
  },
);

// The browser auth gate is gone (apps only): no route may send /api/auth/* to
// this worker.
it.each(["/api/auth/start", "/api/auth/verify", "/api/auth/session"])(
  "does not route %s",
  (path) => {
    expect(matchRoutes(routes, new URL(`https://soundbuddy.online${path}`))).toBeNull();
  },
);

// Presigned URLs are built from the R2_FEEDBACK_BUCKET var while existence
// checks and admin deletes go through the FEEDBACK_AUDIO binding — they must
// point at the same bucket or an uploaded clip would never be found.
it("R2_FEEDBACK_BUCKET names the bucket behind the FEEDBACK_AUDIO binding", () => {
  const binding = (config.r2_buckets ?? []).find((b: { binding: string }) => b.binding === "FEEDBACK_AUDIO");
  expect(binding?.bucket_name).toBeTruthy();
  expect((config.vars as Record<string, unknown>).R2_FEEDBACK_BUCKET).toBe(binding?.bucket_name);
});

// The 30-day retention promise for feedback audio is enforced by an R2
// lifecycle rule kept in the repo and applied by hand (see
// docs/feedback-audio-r2-provisioning.md). Pin it to the key prefix the Worker
// writes under, so renaming one without the other fails here.
it("the R2 lifecycle rule deletes everything under the feedback key prefix after 30 days", () => {
  const lifecycle = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../r2/feedback-audio-lifecycle.json"), "utf8"),
  ) as {
    rules: Array<{
      enabled: boolean;
      conditions: { prefix: string };
      deleteObjectsTransition?: { condition: { type: string; maxAge: number } };
    }>;
  };
  const SECONDS_PER_DAY = 24 * 60 * 60;
  const rule = lifecycle.rules.find((r) => r.conditions.prefix === FEEDBACK_AUDIO_PREFIX);
  expect(rule?.enabled).toBe(true);
  expect(rule?.deleteObjectsTransition?.condition).toEqual({ type: "Age", maxAge: 30 * SECONDS_PER_DAY });
});

// The private usage rollup (v0.9.18) is called with a query string.
it("routes the usage funnel URL, including its query string, to licensing", () => {
  expect(matchRoutes(routes, new URL(
    "https://soundbuddy.online/api/usage/funnel?weeks=4&asOf=2026-11-30T00:00:00Z",
  ))).toBe("licensing");
});

// The site's Founding CTA moves to this route after the Worker deploys (ADR
// 0170); it must reach the Worker on the production zone.
it("routes the Founding checkout URL to licensing", () => {
  expect(matchRoutes(routes, new URL(
    "https://soundbuddy.online/api/stripe/founding-checkout",
  ))).toBe("licensing");
});

// The checkout route fails closed (503) without a Founding price, so the
// committed config must carry one, next to a numeric cap.
it("configures a Founding Stripe Price and a numeric cap for the checkout route", () => {
  const vars = config.vars as Record<string, unknown>;
  expect(vars.FOUNDING_PRICE_ID).toMatch(/^price_[A-Za-z0-9]+$/);
  expect(vars.FOUNDING_CAP).toMatch(/^\d+$/);
});

// ADR-0164: both feedback side channels ship declared and OFF. The receipt
// gate matters most: RESEND_API_KEY already exists for license email, so an
// "on" value here would mail unapproved placeholder copy on the next deploy.
it.each(["FEEDBACK_RECEIPT_ENABLED", "FEEDBACK_GITHUB_ISSUES_ENABLED"])(
  "declares %s as an empty (off) var",
  (name) => {
    expect((config.vars ?? {})[name]).toBe("");
  },
);

// Tester-access admin API (TL-9), bearer-authed by TESTER_ADMIN_TOKEN; the
// grants list carries an ?emailHash= query string.
it.each([
  "/api/tester/issue",
  "/api/tester/revoke",
  "/api/tester/grants",
  "/api/tester/grants?emailHash=0000000000000000000000000000000000000000000000000000000000000000",
])("routes the tester admin URL %s to licensing", (path) => {
  expect(matchRoutes(routes, new URL(`https://soundbuddy.online${path}`))).toBe("licensing");
});
