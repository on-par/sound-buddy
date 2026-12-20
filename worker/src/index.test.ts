import { describe, expect, it } from "vitest";
import worker, { type Env } from "./index";

// Minimal stub Env — the scaffold's routes don't touch any binding yet, so a
// cast is enough. Later stories that read KV/vars will build a richer fixture.
const env = {
  LICENSE_KV: {} as KVNamespace,
  EVENTS_KV: {} as KVNamespace,
  WAITLIST_KV: {} as KVNamespace,
  FOUNDING_CAP: "300",
  FROM_EMAIL: "hello@example.test",
  SUPPORT_EMAIL: "support@example.test",
  CUSTOMER_PORTAL_URL: "https://portal.example.test",
  APP_ORIGIN: "https://example.test",
  STRIPE_WEBHOOK_SECRET: "whsec_test_dummy",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  LICENSE_SIGNING_PRIVATE_KEY: "",
  RESEND_API_KEY: "re_test_unused",
  LICENSE_SIGNING_KID: "test-kid",
  LICENSE_PUBLIC_KEY: "",
  GITHUB_ISSUES_TOKEN: "",
} satisfies Env;

// Cloudflare passes an ExecutionContext; the scaffold never uses it.
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const call = (method: string, path: string): Promise<Response> =>
  worker.fetch(new Request(`https://sound-buddy-api.test${path}`, { method }), env, ctx);

describe("worker router", () => {
  it("health endpoint responds 200", async () => {
    const res = await call("GET", "/api/stripe/health");
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("unknown routes 404", async () => {
    const res = await call("GET", "/nope");
    expect(res.status).toBe(404);
  });

  it("GET /activate (no session_id) is reachable and returns HTML", async () => {
    // /api/stripe/webhook (#108), /api/license and /activate (#112) are now
    // implemented; their behaviour is covered in webhook.test.ts,
    // license.test.ts and activate.test.ts respectively. This is just a smoke
    // check that the route is wired.
    const res = await call("GET", "/activate");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("wrong method on a known path is 405 with an Allow header", async () => {
    const res = await call("GET", "/api/stripe/webhook");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("never leaks secret env names in a response body", async () => {
    const res = await call("GET", "/api/stripe/health");
    const body = await res.text();
    for (const secret of [
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "LICENSE_SIGNING_PRIVATE_KEY",
      "RESEND_API_KEY",
    ]) {
      expect(body).not.toContain(secret);
    }
  });

  it("POST /api/ingest is wired (behaviour covered in ingest.test.ts)", async () => {
    // Send invalid JSON so the handler responds before touching EVENTS_KV —
    // the stub binding here is a bare `{}`.
    const res = await worker.fetch(
      new Request("https://sound-buddy-api.test/api/ingest", {
        method: "POST",
        body: "not json",
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("GET /api/ingest is 405 with an Allow header", async () => {
    const res = await call("GET", "/api/ingest");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("GET /api/waitlist/invitees is wired (behaviour covered in waitlist-invite.test.ts)", async () => {
    // The stub Env has no WAITLIST_ADMIN_TOKEN, so a 401 (not 404/405) proves
    // the route reaches handleListInvitees.
    const res = await call("GET", "/api/waitlist/invitees");
    expect(res.status).toBe(401);
  });

  it("POST /api/waitlist/invite is wired (behaviour covered in waitlist-invite.test.ts)", async () => {
    // Same proof-of-wiring: no admin token configured → 401 before the body
    // is even read.
    const res = await worker.fetch(
      new Request("https://sound-buddy-api.test/api/waitlist/invite", {
        method: "POST",
        body: "not json",
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(401);
  });

  it("GET /api/usage/funnel is wired (behaviour covered in usage-rollup.test.ts)", async () => {
    // The stub Env has no USAGE_ADMIN_TOKEN, so a 401 (not 404/405) proves
    // the route reaches handleUsageFunnel.
    const res = await call("GET", "/api/usage/funnel");
    expect(res.status).toBe(401);
  });

  it("POST /api/usage/funnel is 405 with an Allow header", async () => {
    const res = await call("POST", "/api/usage/funnel");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("GET /api/waitlist/invite is 405 with an Allow header", async () => {
    const res = await call("GET", "/api/waitlist/invite");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("POST /api/feedback/upload-url is wired (behaviour covered in handlers/feedback-audio.test.ts)", async () => {
    // Invalid JSON answers 400 before the handler touches EVENTS_KV.
    const res = await worker.fetch(
      new Request("https://sound-buddy-api.test/api/feedback/upload-url", {
        method: "POST",
        body: "not json",
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("GET /api/feedback/upload-url is 405 with an Allow header", async () => {
    const res = await call("GET", "/api/feedback/upload-url");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("DELETE /api/feedback/audio is wired and admin-gated", async () => {
    // The stub Env has no FEEDBACK_ADMIN_TOKEN, so 401 (not 404/405) proves wiring.
    const res = await call("DELETE", `/api/feedback/audio?key=feedback/x`);
    expect(res.status).toBe(401);
  });
});
