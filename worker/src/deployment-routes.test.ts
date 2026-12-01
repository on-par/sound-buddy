import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { matchRoutes, parseRoutes } from "miniflare";
import { unstable_readConfig } from "wrangler";
import { expect, it } from "vitest";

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
