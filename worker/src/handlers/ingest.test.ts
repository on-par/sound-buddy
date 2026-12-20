import { describe, expect, it, vi } from "vitest";
import {
  handleIngestEvent,
  redactIngestEvent,
  redactText,
  validateIngestEvent,
  type IngestDeps,
  type IngestEvent,
  type StoredIngestEvent,
} from "./ingest";
import type { Env } from "../index";

/** In-memory KV double backed by a Map, with spy-able `get`/`put` (`put`
 * captures its options argument so TTL is assertable). */
function makeKv(): {
  kv: KVNamespace;
  store: Map<string, string>;
  getSpy: ReturnType<typeof vi.fn>;
  putSpy: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, string>();
  const getSpy = vi.fn(async (key: string) => (store.has(key) ? store.get(key)! : null));
  const putSpy = vi.fn(async (key: string, value: string, options?: { expirationTtl?: number }) => {
    store.set(key, value);
    return options;
  });
  const kv = { get: getSpy, put: putSpy } as unknown as KVNamespace;
  return { kv, store, getSpy, putSpy };
}

function makeEnv(kv: KVNamespace, overrides: Partial<Env> = {}): Env {
  return {
    LICENSE_KV: {} as KVNamespace,
    EVENTS_KV: kv,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: "300",
    FROM_EMAIL: "hello@example.test",
    SUPPORT_EMAIL: "support@example.test",
    CUSTOMER_PORTAL_URL: "https://portal.example.test",
    APP_ORIGIN: "https://example.test",
    STRIPE_WEBHOOK_SECRET: "whsec_unused",
    STRIPE_SECRET_KEY: "sk_test_unused",
    LICENSE_SIGNING_PRIVATE_KEY: "",
    RESEND_API_KEY: "re_test_unused",
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
    ...overrides,
  } satisfies Env;
}

/** `fetch` double that always resolves the given `Response`. */
function makeFetch(response: Response): ReturnType<typeof vi.fn> {
  return vi.fn(async () => response);
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/** GitHub filing configured AND switched on (ADR-0164 default-off flag). */
const GITHUB_ON: Partial<Env> = {
  GITHUB_ISSUES_TOKEN: "ghp_test_token",
  FEEDBACK_GITHUB_ISSUES_ENABLED: "1",
};

const NOW = new Date("2026-07-16T12:00:00.000Z");
const FIXED_ID = "fixed-id-123";
const deps: IngestDeps = { now: () => NOW, randomId: () => FIXED_ID };

const request = (body: unknown, ip = "1.2.3.4"): Request =>
  new Request("https://sound-buddy-api.test/api/ingest", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "CF-Connecting-IP": ip },
  });

const rawRequest = (rawBody: string, ip = "1.2.3.4"): Request =>
  new Request("https://sound-buddy-api.test/api/ingest", {
    method: "POST",
    body: rawBody,
    headers: { "CF-Connecting-IP": ip },
  });

/** Linear configured (ADR-0164). Values are fake test fixtures, not secrets. */
const LINEAR_ON: Partial<Env> = {
  LINEAR_API_KEY: "linear-test-key-not-real",
  LINEAR_TEAM_ID: "team-test",
};
const LINEAR_TICKET = { id: "issue-uuid-1", identifier: "SB-123" };
/** Receipt email switched on (ADR-0164 default-off gate). RESEND_API_KEY is
 * already set by makeEnv. */
const RECEIPT_ON: Partial<Env> = { FEEDBACK_RECEIPT_ENABLED: "true" };

interface RoutedCall {
  url: string;
  body: Record<string, unknown>;
}

/** One injectable fetch standing in for Linear, Resend, and GitHub, routed by
 * host. Linear answers the id lookup (no `variables.input`) and the create
 * mutation; each upstream's status can be overridden. Records every call. */
function makeUpstreams(
  options: { linearStatus?: number; resendStatus?: number; githubStatus?: number } = {},
): { fetch: typeof fetch; calls: RoutedCall[]; callsTo: (host: string) => RoutedCall[] } {
  const calls: RoutedCall[] = [];
  const impl = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    calls.push({ url, body });
    const host = new URL(url).host;
    if (host === "api.linear.app") {
      if (options.linearStatus) return new Response("", { status: options.linearStatus });
      const variables = body.variables as { input?: unknown; teamId?: string };
      if (variables.input !== undefined) {
        return Response.json({ data: { issueCreate: { success: true, issue: LINEAR_TICKET } } });
      }
      return Response.json({
        data: {
          team: {
            id: variables.teamId,
            states: { nodes: [{ id: "state-triage", name: "Triage" }] },
          },
          issueLabels: {
            nodes: [{ id: "label-fb", name: "sb-feedback", team: { id: variables.teamId } }],
          },
        },
      });
    }
    if (host === "api.resend.com") {
      return new Response("{}", { status: options.resendStatus ?? 200 });
    }
    return new Response(JSON.stringify({ number: 5 }), { status: options.githubStatus ?? 201 });
  });
  return {
    fetch: impl as unknown as typeof fetch,
    calls,
    callsTo: (host) => calls.filter((c) => new URL(c.url).host === host),
  };
}

const ingestPuts = (putSpy: ReturnType<typeof vi.fn>): unknown[][] =>
  putSpy.mock.calls.filter((call) => String(call[0]).startsWith("ingest:"));

/** Description of the Linear issueCreate call, if one was made. */
const linearDescription = (upstreams: ReturnType<typeof makeUpstreams>): string | undefined => {
  const create = upstreams
    .callsTo("api.linear.app")
    .find((c) => (c.body.variables as { input?: unknown }).input !== undefined);
  return (create?.body.variables as { input?: { description: string } } | undefined)?.input
    ?.description;
};

const validFeedback = { type: "feedback", appVersion: "1.2.3", message: "it works great" };
const validCrash = {
  type: "crash",
  appVersion: "1.2.3",
  message: "boom",
  stack: "Error: boom\n  at x",
  processType: "renderer",
};
const validTelemetry = {
  type: "telemetry",
  appVersion: "1.2.3",
  name: "app_opened",
  platform: "darwin-arm64",
  installId: "11111111-1111-1111-1111-111111111111",
  sessionId: "22222222-2222-2222-2222-222222222222",
  occurredAt: "2026-07-16T12:00:00Z",
  value: 42,
};

describe("POST /api/ingest (#475)", () => {
  describe("body parsing", () => {
    it("non-JSON body → 400 invalid_json, KV untouched", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(rawRequest("not json"), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_json" });
      expect(putSpy).not.toHaveBeenCalled();
    });

    it("body over 32 KB → 413 payload_too_large, KV untouched", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);
      const big = "x".repeat(32 * 1024 + 1);

      const res = await handleIngestEvent(rawRequest(big), env, ctx, deps);

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "payload_too_large" });
      expect(putSpy).not.toHaveBeenCalled();
    });
  });

  describe("event type", () => {
    it("unknown type → 400 unknown_event_type", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ type: "nope", appVersion: "1.0.0" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_event_type" });
    });

    it("missing type → 400 unknown_event_type", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request({ appVersion: "1.0.0" }), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_event_type" });
    });

    it.each([["a string"], [null], [[]]])("non-object body %j → 400 invalid_event", async (body) => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(body), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_event" });
    });
  });

  describe("appVersion", () => {
    it("missing appVersion → 400 invalid_field appVersion", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ type: "feedback", message: "hi" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "appVersion" });
    });

    it("empty appVersion → 400 invalid_field appVersion", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, appVersion: "" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "appVersion" });
    });

    it("oversize appVersion → 400 invalid_field appVersion", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, appVersion: "x".repeat(33) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "appVersion" });
    });

    it("whitespace in appVersion → 400 invalid_field appVersion", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, appVersion: "1.2 3" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "appVersion" });
    });

    it("oversize osVersion → 400 invalid_field osVersion", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, osVersion: "x".repeat(33) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "osVersion" });
    });

    it("valid osVersion accepted", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, osVersion: "14.5" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
    });
  });

  describe("unknown fields", () => {
    it("unknown field on feedback → 400 unknown_field", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, extra: 1 }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_field", field: "extra" });
    });
  });

  describe("sensitive fields (deny list runs before unknown-field check)", () => {
    it("email on feedback → 400 sensitive_field email", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, email: "pat@example.test" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sensitive_field", field: "email" });
    });

    it("licenseKey on crash → 400 sensitive_field licenseKey", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, licenseKey: "SB1.abc.def" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sensitive_field", field: "licenseKey" });
    });

    it("userId inside telemetry props → 400 sensitive_field userId", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props: { userId: "abc123" } }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sensitive_field", field: "userId" });
    });
  });

  describe("feedback message", () => {
    it("missing message → 400 invalid_field message", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ type: "feedback", appVersion: "1.0.0" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "message" });
    });

    it("empty message → 400 invalid_field message", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, message: "" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "message" });
    });

    it("message over 4000 chars → 400 invalid_field message", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, message: "x".repeat(4001) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "message" });
    });

    it.each([["   "], ["too short"], ["\n\t "]])(
      "below-minimum-length message %j → 400 invalid_field message, no fetch call, no KV write",
      async (message) => {
        const { kv, putSpy } = makeKv();
        const fetchSpy = makeFetch(new Response(JSON.stringify({ number: 1 }), { status: 201 }));
        const env = makeEnv(kv, GITHUB_ON);

        const res = await handleIngestEvent(
          request({ ...validFeedback, message }),
          env,
          ctx,
          { ...deps, fetch: fetchSpy as unknown as typeof fetch },
        );

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_field", field: "message" });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(putSpy.mock.calls.some((call) => String(call[0]).startsWith("ingest:"))).toBe(
          false,
        );
      },
    );
  });

  describe("feedback category/contactEmail/platform (#472)", () => {
    it("accepts a feedback event with category, contactEmail, and platform and stores all but contactEmail", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({
          ...validFeedback,
          category: "bug",
          contactEmail: "pat@example.test",
          platform: "darwin-arm64",
        }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      // ADR-0164: the reply address is never written to KV, even on fallback.
      expect(stored.event).toEqual({
        ...validFeedback,
        category: "bug",
        platform: "darwin-arm64",
      });
    });

    it("bare {type, appVersion, message} feedback events are still accepted (back-compat)", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validFeedback), env, ctx, deps);

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(Object.keys(stored.event).sort()).toEqual(["appVersion", "message", "type"].sort());
    });

    it("category outside the allowed set → 400 invalid_field category", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, category: "rant" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "category" });
    });

    it("malformed contactEmail → 400 invalid_field contactEmail", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: "not-an-email" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "contactEmail" });
    });

    it("overlong contactEmail → 400 invalid_field contactEmail", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const overlong = `${"a".repeat(250)}@x.com`; // > 254 chars

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: overlong }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "contactEmail" });
    });

    it("whitespace-containing platform → 400 invalid_field platform", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, platform: "darwin arm64" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "platform" });
    });

    it("an email inside message is redacted and the contactEmail is kept out of KV storage", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({
          type: "feedback",
          appVersion: "1.0.0",
          message: "reach me at other@example.test if needed",
          contactEmail: "pat@example.test",
        }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      const event = stored.event as { message: string; contactEmail?: string };
      expect(event.message).toBe("reach me at [redacted-email] if needed");
      expect(event.contactEmail).toBeUndefined();
      expect(store.get(ingestPutCall![0] as string)).not.toContain("pat@example.test");
    });

    it("email/userEmail top-level keys are still rejected as sensitive_field alongside category/contactEmail", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, category: "bug", email: "pat@example.test" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sensitive_field", field: "email" });
    });
  });

  describe("feedback diagnosticLog (#931)", () => {
    it("accepts a feedback event with a diagnosticLog string and carries it into the rebuilt event", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, diagnosticLog: "line one\nline two" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      const event = stored.event as { diagnosticLog: string };
      expect(event.diagnosticLog).toBe("line one\nline two");
    });

    it("a non-string diagnosticLog → 400 invalid_field diagnosticLog", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, diagnosticLog: 12345 }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "diagnosticLog" });
    });

    it("a diagnosticLog longer than 8192 chars → 400 invalid_field diagnosticLog", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, diagnosticLog: "x".repeat(8193) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "diagnosticLog" });
    });

    it("accepts a diagnosticLog exactly 8192 chars", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validFeedback, diagnosticLog: "x".repeat(8192) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
    });

    it("redacts emails, license strings, and home paths inside diagnosticLog and keeps contactEmail out of KV", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({
          ...validFeedback,
          contactEmail: "pat@example.test",
          diagnosticLog: "seen pat@leak.test, key SB1.abc.def, at /Users/patrick/x",
        }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      const event = stored.event as { diagnosticLog: string; contactEmail?: string };
      expect(event.diagnosticLog).toBe(
        "seen [redacted-email], key [redacted-license], at /Users/[redacted]/x",
      );
      expect(event.contactEmail).toBeUndefined();
    });
  });

  describe("crash fields", () => {
    it("stack over 8000 chars → 400 invalid_field stack", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, stack: "x".repeat(8001) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "stack" });
    });

    it("invalid processType → 400 invalid_field processType", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, processType: "gpu" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "processType" });
    });

    it("valid crash with stack accepted", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validCrash), env, ctx, deps);

      expect(res.status).toBe(202);
    });

    it("valid crash with no stack accepted", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ type: "crash", appVersion: "1.2.3", message: "boom" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
    });

    it("crash message over 2000 chars → 400 invalid_field message", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, message: "x".repeat(2001) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "message" });
    });

    it("valid crash with osVersion accepted", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, osVersion: "14.5" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
    });

    it("crash with platform/route/recentEvents accepted and stored verbatim", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({
          ...validCrash,
          platform: "darwin-arm64",
          route: "screen.live",
          recentEvents: ["app.launch", "screen.live"],
        }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      const event = stored.event as {
        platform: string;
        route: string;
        recentEvents: string[];
      };
      expect(event.platform).toBe("darwin-arm64");
      expect(event.route).toBe("screen.live");
      expect(event.recentEvents).toEqual(["app.launch", "screen.live"]);
    });

    it("whitespace-containing platform → 400 invalid_field platform", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, platform: "darwin arm64" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "platform" });
    });

    it("route with spaces → 400 invalid_field route", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, route: "Has Spaces" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "route" });
    });

    it("21 recentEvents → 400 invalid_field recentEvents", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, recentEvents: Array.from({ length: 21 }, () => "app.tick") }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "recentEvents" });
    });

    it("non-string entry in recentEvents → 400 invalid_field recentEvents", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, recentEvents: ["app.launch", 42] }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "recentEvents" });
    });

    it("non-array recentEvents → 400 invalid_field recentEvents", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validCrash, recentEvents: "app.launch" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "recentEvents" });
    });

    it("old minimal crash events (no platform/route/recentEvents) still accepted (back-compat)", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ type: "crash", appVersion: "1.2.3", message: "boom" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(Object.keys(stored.event).sort()).toEqual(["appVersion", "message", "type"].sort());
    });
  });

  describe("telemetry fields", () => {
    it("uppercase name → 400 invalid_field name", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, name: "App.Launch" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "name" });
    });

    it("leading dot in name → 400 invalid_field name", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, name: ".launch" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "name" });
    });

    it("name over 64 chars → 400 invalid_field name", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, name: "a".repeat(65) }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "name" });
    });

    it("wrong-type value (string instead of number) → 400 invalid_field value", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, value: "1" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "value" });
    });

    it("validateIngestEvent rejects non-finite value directly (Infinity)", () => {
      const result = validateIngestEvent({ ...validTelemetry, value: Infinity });
      expect(result).toEqual({ error: "invalid_field", field: "value", status: 400, ok: false });
    });

    it("validateIngestEvent rejects non-finite value directly (NaN)", () => {
      const result = validateIngestEvent({ ...validTelemetry, value: NaN });
      expect(result).toEqual({ error: "invalid_field", field: "value", status: 400, ok: false });
    });

    it("validateIngestEvent rejects a non-object props value directly (array)", () => {
      const result = validateIngestEvent({ ...validTelemetry, props: ["not", "an", "object"] });
      expect(result).toEqual({ error: "invalid_field", field: "props", status: 400, ok: false });
    });

    it("validateIngestEvent rejects a non-finite number prop value directly", () => {
      const result = validateIngestEvent({ ...validTelemetry, props: { latency: Infinity } });
      expect(result).toEqual({ error: "invalid_field", field: "props", status: 400, ok: false });
    });

    it("props with 21 keys → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const props: Record<string, string> = {};
      for (let i = 0; i < 21; i++) props[`k${i}`] = "v";

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("prop key with a space → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props: { "Bad Key": "v" } }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("prop value over 256 chars → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props: { long: "x".repeat(257) } }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("nested object prop value → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props: { nested: { a: 1 } } }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("props on an event whose schema allows none → 400 unknown_prop, nothing stored", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, props: { channel: "stable", ok: true, count: 3 } }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_prop", field: "props.channel" });
      expect(putSpy.mock.calls.some((call) => String(call[0]).startsWith("ingest:"))).toBe(false);
    });

    it("valid telemetry with osVersion and no props accepted", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({
          type: "telemetry",
          appVersion: "1.2.3",
          osVersion: "14.5",
          name: "app_opened",
          platform: "darwin-arm64",
          installId: "11111111-1111-1111-1111-111111111111",
          sessionId: "22222222-2222-2222-2222-222222222222",
          occurredAt: "2026-07-16T12:00:00Z",
        }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
    });
  });

  describe("usage-signal allowlist (v0.9.18)", () => {
    const usageEvent = (name: string, props?: Record<string, unknown>) => ({
      type: "telemetry",
      appVersion: "0.9.18",
      name,
      platform: "darwin-arm64",
      installId: "11111111-1111-1111-1111-111111111111",
      sessionId: "22222222-2222-2222-2222-222222222222",
      occurredAt: "2026-07-16T12:00:00Z",
      ...(props !== undefined ? { props } : {}),
    });

    it.each([
      ["coaching_shown", { category: "tonal", band: "bass" }],
      ["eq_change", { band: "bass", source: "coaching" }],
      ["eq_moved_toward_target", { band: "bass", value: true }],
      ["license_activated", { plan: "tester" }],
      ["license_activated", { plan: "subscription" }],
      ["license_activated", { plan: "lifetime" }],
    ])("%s with its allowlisted props → 202, stored with exactly those props", async (name, props) => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(usageEvent(name, props)), env, ctx, deps);

      expect(res.status).toBe(202);
      const call = putSpy.mock.calls.find((c) => String(c[0]).startsWith("ingest:telemetry:"));
      const stored = JSON.parse(store.get(call![0] as string)!) as StoredIngestEvent;
      expect((stored.event as { props?: unknown }).props).toEqual(props);
    });

    it("stores compact funnel metadata on the KV key alongside the TTL", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);

      await handleIngestEvent(
        request(usageEvent("eq_change", { band: "mid", source: "manual" })),
        env,
        ctx,
        deps,
      );

      const call = putSpy.mock.calls.find((c) => String(c[0]).startsWith("ingest:telemetry:"));
      expect(call?.[2]).toEqual({
        expirationTtl: 90 * 24 * 60 * 60,
        metadata: {
          n: "eq_change",
          i: "11111111-1111-1111-1111-111111111111",
          t: "2026-07-16T12:00:00Z",
          p: { band: "mid", source: "manual" },
        },
      });
    });

    it("an event without props stores metadata without a props entry", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);

      await handleIngestEvent(request(usageEvent("app_opened")), env, ctx, deps);

      const call = putSpy.mock.calls.find((c) => String(c[0]).startsWith("ingest:telemetry:"));
      expect((call?.[2] as { metadata: unknown }).metadata).toEqual({
        n: "app_opened",
        i: "11111111-1111-1111-1111-111111111111",
        t: "2026-07-16T12:00:00Z",
      });
    });

    it("an extra prop on an allowlisted event → 400 unknown_prop, nothing stored", async () => {
      const { kv, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request(usageEvent("coaching_shown", { category: "tonal", band: "bass", channel: "3" })),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_prop", field: "props.channel" });
      expect(putSpy.mock.calls.some((c) => String(c[0]).startsWith("ingest:"))).toBe(false);
    });

    it("a missing required prop → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request(usageEvent("eq_change", { band: "bass" })),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("a usage event with no props at all → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(usageEvent("coaching_shown")), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("an out-of-enum band → 400 invalid_field props", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request(usageEvent("eq_moved_toward_target", { band: "1kHz", value: true })),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "props" });
    });

    it("a file path smuggled into props hits the sensitive-field deny list first", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request(usageEvent("eq_change", { band: "bass", source: "manual", filePath: "/x.wav" })),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sensitive_field", field: "filePath" });
    });

    it("an unlisted usage-style name → 400 unknown_event_name", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request(usageEvent("eq_applied", { band: "bass" })),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_event_name", field: "name" });
    });
  });

  describe("telemetry allowlist + envelope fields (#474)", () => {
    it("an approved name with platform/installId/sessionId/occurredAt → 202", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validTelemetry), env, ctx, deps);

      expect(res.status).toBe(202);
    });

    it("a pattern-valid but unapproved name → 400 unknown_event_name", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, name: "app.launch" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "unknown_event_name", field: "name" });
    });

    it("missing platform → 400 invalid_field platform", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const { platform: _platform, ...withoutPlatform } = validTelemetry;

      const res = await handleIngestEvent(request(withoutPlatform), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "platform" });
    });

    it("missing installId → 400 invalid_field installId", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const { installId: _installId, ...withoutInstallId } = validTelemetry;

      const res = await handleIngestEvent(request(withoutInstallId), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "installId" });
    });

    it("missing sessionId → 400 invalid_field sessionId", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const { sessionId: _sessionId, ...withoutSessionId } = validTelemetry;

      const res = await handleIngestEvent(request(withoutSessionId), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "sessionId" });
    });

    it("missing occurredAt → 400 invalid_field occurredAt", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const { occurredAt: _occurredAt, ...withoutOccurredAt } = validTelemetry;

      const res = await handleIngestEvent(request(withoutOccurredAt), env, ctx, deps);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "occurredAt" });
    });

    it("minute-precision occurredAt → 400 invalid_field occurredAt", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, occurredAt: "2026-07-17T14:23:00Z" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "occurredAt" });
    });

    it("non-UUID installId → 400 invalid_field installId", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, installId: "not-a-uuid" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "installId" });
    });

    it("non-UUID sessionId → 400 invalid_field sessionId", async () => {
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(
        request({ ...validTelemetry, sessionId: "not-a-uuid" }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_field", field: "sessionId" });
    });

    it("stores the four new fields verbatim alongside the existing telemetry shape", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validTelemetry), env, ctx, deps);

      expect(res.status).toBe(202);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(stored.event).toEqual(validTelemetry);
    });
  });

  describe("rate limiting", () => {
    it("30 requests from one IP accepted, 31st → 429; another IP unaffected; missing header buckets under 'unknown'", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      let last!: Response;
      for (let i = 0; i < 31; i++) {
        last = await handleIngestEvent(
          request({ ...validCrash, message: `msg ${i}` }, "1.2.3.4"),
          env,
          ctx,
          deps,
        );
      }
      expect(last.status).toBe(429);
      expect(await last.json()).toEqual({ error: "rate_limited" });

      const other = await handleIngestEvent(
        request(validFeedback, "5.6.7.8"),
        env,
        ctx,
        deps,
      );
      expect(other.status).toBe(503);

      const unknownIpRes = await handleIngestEvent(
        new Request("https://sound-buddy-api.test/api/ingest", {
          method: "POST",
          body: JSON.stringify(validFeedback),
        }),
        env,
        ctx,
        deps,
      );
      expect(unknownIpRes.status).toBe(503);
      expect(store.has("rl:ingest:unknown")).toBe(true);

      expect(store.has("rl:ingest:1.2.3.4")).toBe(true);
      const rateLimitPutCall = putSpy.mock.calls.find(
        (call) => call[0] === "rl:ingest:1.2.3.4",
      );
      expect(rateLimitPutCall?.[2]).toEqual({ expirationTtl: 60 });
    });

    it("feedback-specific bucket: second feedback from the same IP within the window → 429 before any fetch/KV write; crash from the same IP is unaffected", async () => {
      const { kv, store, putSpy } = makeKv();
      const fetchSpy = makeFetch(new Response(JSON.stringify({ number: 1 }), { status: 201 }));
      const env = makeEnv(kv, GITHUB_ON);
      const feedbackDeps = { ...deps, fetch: fetchSpy as unknown as typeof fetch };

      const first = await handleIngestEvent(
        request(validFeedback, "1.2.3.4"),
        env,
        ctx,
        feedbackDeps,
      );
      expect(first.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const fetchCallsBeforeSecond = fetchSpy.mock.calls.length;
      const ingestPutCallsBeforeSecond = putSpy.mock.calls.filter((call) =>
        String(call[0]).startsWith("ingest:"),
      ).length;

      const second = await handleIngestEvent(
        request(validFeedback, "1.2.3.4"),
        env,
        ctx,
        feedbackDeps,
      );
      expect(second.status).toBe(429);
      expect(await second.json()).toEqual({ error: "rate_limited" });
      expect(fetchSpy).toHaveBeenCalledTimes(fetchCallsBeforeSecond);
      const ingestPutCallsAfterSecond = putSpy.mock.calls.filter((call) =>
        String(call[0]).startsWith("ingest:"),
      ).length;
      expect(ingestPutCallsAfterSecond).toBe(ingestPutCallsBeforeSecond);

      const third = await handleIngestEvent(
        request(validCrash, "1.2.3.4"),
        env,
        ctx,
        feedbackDeps,
      );
      expect(third.status).toBe(202);

      expect(store.has("rl:ingest:feedback:1.2.3.4")).toBe(true);
      const feedbackRateLimitPutCall = putSpy.mock.calls.find(
        (call) => call[0] === "rl:ingest:feedback:1.2.3.4",
      );
      expect(feedbackRateLimitPutCall?.[2]).toEqual({ expirationTtl: 60 });
    });
  });

  describe("feedback audioKey (R2 audio upload)", () => {
    const AUDIO_KEY = "feedback/0b5f3c1e-8d2a-4f6b-9c3d-1a2b3c4d5e6f/take.wav";

    function bucketWith(keys: string[]): R2Bucket & { head: ReturnType<typeof vi.fn> } {
      return {
        head: vi.fn(async (key: string) => (keys.includes(key) ? ({ key } as R2Object) : null)),
      } as unknown as R2Bucket & { head: ReturnType<typeof vi.fn> };
    }

    it("validateIngestEvent carries a well-formed audioKey into the rebuilt event", () => {
      const result = validateIngestEvent({ ...validFeedback, audioKey: AUDIO_KEY });
      expect(result).toEqual({ ok: true, event: { ...validFeedback, audioKey: AUDIO_KEY } });
    });

    it.each([
      ["wrong prefix", "uploads/0b5f3c1e-8d2a-4f6b-9c3d-1a2b3c4d5e6f/take.wav"],
      ["not a uuid", "feedback/abc/take.wav"],
      ["traversal", "feedback/0b5f3c1e-8d2a-4f6b-9c3d-1a2b3c4d5e6f/../x"],
      ["non-string", 7],
    ])("validateIngestEvent rejects a malformed audioKey (%s)", (_label, audioKey) => {
      expect(validateIngestEvent({ ...validFeedback, audioKey })).toEqual({
        ok: false,
        error: "invalid_field",
        field: "audioKey",
        status: 400,
      });
    });

    it("audioKey is feedback-only: a crash event carrying one is an unknown field", () => {
      expect(validateIngestEvent({ ...validCrash, audioKey: AUDIO_KEY })).toMatchObject({
        ok: false,
        error: "unknown_field",
        field: "audioKey",
      });
    });

    const R2_ON: Partial<Env> = {
      R2_ACCOUNT_ID: "acct123",
      R2_ACCESS_KEY_ID: "test-access-key-id",
      R2_SECRET_ACCESS_KEY: "test-secret-access-key",
      R2_FEEDBACK_BUCKET: "feedback-bucket",
    };

    it("an audioKey that exists in the bucket puts a presigned link and the key in the private Linear ticket", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();
      const bucket = bucketWith([AUDIO_KEY]);
      const env = makeEnv(kv, { ...LINEAR_ON, ...R2_ON, FEEDBACK_AUDIO: bucket });

      const res = await handleIngestEvent(
        request({ ...validFeedback, audioKey: AUDIO_KEY }),
        env,
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      expect(bucket.head).toHaveBeenCalledWith(AUDIO_KEY);
      const description = linearDescription(upstreams)!;
      expect(description).toContain(AUDIO_KEY);
      expect(description).toContain("acct123.r2.cloudflarestorage.com");
      expect(description).toContain("X-Amz-Signature");
    });

    it("an audioKey never reaches the public GitHub issue when that opt-in is on", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();
      const env = makeEnv(kv, {
        ...LINEAR_ON,
        ...R2_ON,
        FEEDBACK_AUDIO: bucketWith([AUDIO_KEY]),
        GITHUB_ISSUES_TOKEN: "ghp_test_token",
        FEEDBACK_GITHUB_ISSUES_ENABLED: "1",
      });

      const res = await handleIngestEvent(
        request({ ...validFeedback, audioKey: AUDIO_KEY }),
        env,
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      const github = upstreams.callsTo("api.github.com");
      expect(github).toHaveLength(1);
      const issueBody = JSON.stringify(github[0].body);
      expect(issueBody).not.toContain(AUDIO_KEY);
      expect(issueBody).not.toContain("r2.cloudflarestorage.com");
      expect(issueBody).not.toContain("X-Amz-Signature");
    });

    it("an audioKey that is not in the bucket → 400 audio_not_found, no issue filed, nothing stored", async () => {
      const { kv, putSpy } = makeKv();
      const fetchSpy = vi.fn();
      const env = makeEnv(kv, { GITHUB_ISSUES_TOKEN: "ghp_test_token", FEEDBACK_AUDIO: bucketWith([]) });

      const res = await handleIngestEvent(
        request({ ...validFeedback, audioKey: AUDIO_KEY }),
        env,
        ctx,
        { ...deps, fetch: fetchSpy as unknown as typeof fetch },
      );

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: "audio_not_found", field: "audioKey" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(putSpy.mock.calls.some((call) => String(call[0]).startsWith("ingest:"))).toBe(false);
    });

    it("an audioKey with no bucket binding configured → 503, no issue filed", async () => {
      const { kv } = makeKv();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchSpy = vi.fn();
      const env = makeEnv(kv, { GITHUB_ISSUES_TOKEN: "ghp_test_token" });

      const res = await handleIngestEvent(
        request({ ...validFeedback, audioKey: AUDIO_KEY }),
        env,
        ctx,
        { ...deps, fetch: fetchSpy as unknown as typeof fetch },
      );

      expect(res.status).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it("feedback without an audioKey never touches the bucket", async () => {
      const { kv } = makeKv();
      const bucket = bucketWith([]);
      const env = makeEnv(kv, { ...LINEAR_ON, FEEDBACK_AUDIO: bucket });

      const res = await handleIngestEvent(request(validFeedback), env, ctx, {
        ...deps,
        fetch: makeUpstreams().fetch,
      });

      expect(res.status).toBe(202);
      expect(bucket.head).not.toHaveBeenCalled();
    });
  });

  describe("feedback → GitHub issue routing (#930, behind FEEDBACK_GITHUB_ISSUES_ENABLED)", () => {
    it("successful issue creation → 202, fetch called once with the GitHub URL, no ingest:* KV write for that event", async () => {
      const { kv, putSpy } = makeKv();
      const fetchSpy = makeFetch(new Response(JSON.stringify({ number: 7 }), { status: 201 }));
      const env = makeEnv(kv, GITHUB_ON);

      const res = await handleIngestEvent(request(validFeedback), env, ctx, {
        ...deps,
        fetch: fetchSpy as unknown as typeof fetch,
      });

      expect(res.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url] = fetchSpy.mock.calls[0] as [string];
      expect(url).toBe("https://api.github.com/repos/on-par/sound-buddy/issues");
      expect(putSpy.mock.calls.some((call) => String(call[0]).startsWith("ingest:"))).toBe(false);
    });

    it("KV fallback on non-2xx GitHub response: 503, event stored in KV with the existing key/ttl, and a status-only console.error (no message text)", async () => {
      const { kv, store, putSpy } = makeKv();
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchSpy = makeFetch(new Response("", { status: 500 }));
      const env = makeEnv(kv, GITHUB_ON);

      const res = await handleIngestEvent(request(validFeedback), env, ctx, {
        ...deps,
        fetch: fetchSpy as unknown as typeof fetch,
      });

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      expect(ingestPutCall?.[0]).toBe(`ingest:feedback:${NOW.toISOString()}:${FIXED_ID}`);
      expect(ingestPutCall?.[2]).toEqual({ expirationTtl: 90 * 24 * 60 * 60 });
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(stored.event).toEqual(validFeedback);

      expect(consoleErrorSpy).toHaveBeenCalled();
      const errorArgs = consoleErrorSpy.mock.calls.flat().map((arg) => JSON.stringify(arg));
      expect(errorArgs.some((s) => s.includes(validFeedback.message))).toBe(false);

      consoleErrorSpy.mockRestore();
    });

    it("KV fallback on fetch rejection: same 503 + KV-write behavior as a non-2xx response", async () => {
      const { kv, store, putSpy } = makeKv();
      const fetchSpy = vi.fn(async () => {
        throw new Error("timeout");
      });
      const env = makeEnv(kv, GITHUB_ON);

      const res = await handleIngestEvent(request(validFeedback), env, ctx, {
        ...deps,
        fetch: fetchSpy as unknown as typeof fetch,
      });

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      expect(ingestPutCall).toBeDefined();
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(stored.event).toEqual(validFeedback);
    });

    it("unset GITHUB_ISSUES_TOKEN makes no network call, keeps a KV copy, and returns 503", async () => {
      const { kv, store, putSpy } = makeKv();
      const fetchSpy = vi.fn();
      const env = makeEnv(kv); // default empty token

      const res = await handleIngestEvent(request(validFeedback), env, ctx, {
        ...deps,
        fetch: fetchSpy as unknown as typeof fetch,
      });

      expect(res.status).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      expect(ingestPutCall).toBeDefined();
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(stored.event).toEqual(validFeedback);
    });

    it("a contactEmail never reaches KV: a filed GitHub issue means no KV write at all (ADR-0164)", async () => {
      const { kv, store, putSpy } = makeKv();
      const fetchSpy = makeFetch(new Response(JSON.stringify({ number: 9 }), { status: 201 }));
      const env = makeEnv(kv, GITHUB_ON);

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: "pat@example.test" }),
        env,
        ctx,
        { ...deps, fetch: fetchSpy as unknown as typeof fetch },
      );

      expect(res.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(putSpy.mock.calls.some((call) => String(call[0]).startsWith("ingest:"))).toBe(false);
      expect([...store.values()].some((v) => v.includes("pat@example.test"))).toBe(false);
    });

    it("a feedback POST carrying a diagnosticLog files an issue with the redacted value (#931)", async () => {
      const { kv } = makeKv();
      const fetchSpy = makeFetch(new Response(JSON.stringify({ number: 11 }), { status: 201 }));
      const env = makeEnv(kv, GITHUB_ON);

      const res = await handleIngestEvent(
        request({ ...validFeedback, diagnosticLog: "log line with pat@example.test" }),
        env,
        ctx,
        { ...deps, fetch: fetchSpy as unknown as typeof fetch },
      );

      expect(res.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      const issueBody = JSON.parse(init.body as string) as { body: string };
      expect(issueBody.body).toContain("[redacted-email]");
      expect(issueBody.body).not.toContain("pat@example.test");
    });

    it("crash and telemetry make no GitHub call and are stored exactly as before, even with a token configured", async () => {
      const { kv, store, putSpy } = makeKv();
      const fetchSpy = vi.fn();
      const env = makeEnv(kv, GITHUB_ON);
      const routedDeps = { ...deps, fetch: fetchSpy as unknown as typeof fetch };

      const crashRes = await handleIngestEvent(request(validCrash), env, ctx, routedDeps);
      const telemetryRes = await handleIngestEvent(request(validTelemetry), env, ctx, routedDeps);

      expect(crashRes.status).toBe(202);
      expect(telemetryRes.status).toBe(202);
      expect(fetchSpy).not.toHaveBeenCalled();

      const crashPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:crash:"),
      );
      const telemetryPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:telemetry:"),
      );
      expect(crashPutCall).toBeDefined();
      expect(telemetryPutCall).toBeDefined();
      const storedCrash = JSON.parse(store.get(crashPutCall![0] as string)!) as StoredIngestEvent;
      const storedTelemetry = JSON.parse(
        store.get(telemetryPutCall![0] as string)!,
      ) as StoredIngestEvent;
      expect(storedCrash.event).toEqual(validCrash);
      expect(storedTelemetry.event).toEqual(validTelemetry);
    });
  });

  describe("feedback → private Linear ticket (ADR-0164)", () => {
    it("files a Linear ticket, returns its id/identifier in the 202, and writes nothing to KV", async () => {
      const { kv, putSpy } = makeKv();
      const upstreams = makeUpstreams();

      const res = await handleIngestEvent(request(validFeedback), makeEnv(kv, LINEAR_ON), ctx, {
        ...deps,
        fetch: upstreams.fetch,
      });

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: "accepted", id: FIXED_ID, ticket: LINEAR_TICKET });
      expect(linearDescription(upstreams)).toContain(validFeedback.message);
      expect(ingestPuts(putSpy)).toHaveLength(0);
    });

    it("sends no receipt when the submission has no contactEmail", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();

      await handleIngestEvent(request(validFeedback), makeEnv(kv, LINEAR_ON), ctx, {
        ...deps,
        fetch: upstreams.fetch,
      });

      expect(upstreams.callsTo("api.resend.com")).toHaveLength(0);
    });

    it("receipt gate off (default) with RESEND_API_KEY set: the ticket is filed and the 202 carries it, but no receipt is sent", async () => {
      const { kv } = makeKv();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const upstreams = makeUpstreams();
      const env = makeEnv(kv, LINEAR_ON);
      expect(env.RESEND_API_KEY).toBeTruthy();
      expect(env.FEEDBACK_RECEIPT_ENABLED).toBeUndefined();

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: "pat@example.test" }),
        env,
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ ticket: LINEAR_TICKET });
      expect(upstreams.callsTo("api.resend.com")).toHaveLength(0);
      logSpy.mockRestore();
    });

    it("with a contactEmail and the receipt gate on: the address goes in the ticket body and a receipt with the ticket number goes to it", async () => {
      const { kv, store } = makeKv();
      const upstreams = makeUpstreams();

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: "pat@example.test" }),
        makeEnv(kv, { ...LINEAR_ON, ...RECEIPT_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      expect(linearDescription(upstreams)).toContain("pat@example.test");
      const receipts = upstreams.callsTo("api.resend.com");
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.body.to).toEqual(["pat@example.test"]);
      expect(receipts[0]!.body.text).toContain(LINEAR_TICKET.identifier);
      expect([...store.values()].some((v) => v.includes("pat@example.test"))).toBe(false);
    });

    it("a failed receipt does not change the 202 or the returned ticket", async () => {
      const { kv } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams({ resendStatus: 500 });

      const res = await handleIngestEvent(
        request({ ...validFeedback, contactEmail: "pat@example.test" }),
        makeEnv(kv, { ...LINEAR_ON, ...RECEIPT_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ ticket: LINEAR_TICKET });
      expect(upstreams.callsTo("api.resend.com")).toHaveLength(1);
      errorSpy.mockRestore();
    });

    it("the ticket body carries the redacted message and diagnostic log, never the raw PII", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();

      await handleIngestEvent(
        request({
          ...validFeedback,
          message: "mail me at leak@example.test about SB1.abc.def",
          diagnosticLog: "opened /Users/patrick/show.wav",
        }),
        makeEnv(kv, LINEAR_ON),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      const description = linearDescription(upstreams)!;
      expect(description).toContain("[redacted-email]");
      expect(description).toContain("[redacted-license]");
      expect(description).toContain("/Users/[redacted]/show.wav");
      expect(description).not.toContain("leak@example.test");
      expect(description).not.toContain("SB1.abc.def");
      expect(description).not.toContain("/Users/patrick");
    });

    it("Linear failure keeps a KV copy without the contactEmail, sends no receipt, and returns 503 feedback_unavailable", async () => {
      const { kv, store, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams({ linearStatus: 500 });

      const res = await handleIngestEvent(
        request({ ...validFeedback, category: "bug", contactEmail: "pat@example.test" }),
        makeEnv(kv, LINEAR_ON),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "feedback_unavailable" });
      expect(upstreams.callsTo("api.resend.com")).toHaveLength(0);
      const puts = ingestPuts(putSpy);
      expect(puts).toHaveLength(1);
      expect(puts[0]![0]).toBe(`ingest:feedback:${NOW.toISOString()}:${FIXED_ID}`);
      expect(puts[0]![2]).toEqual({ expirationTtl: 90 * 24 * 60 * 60 });
      const stored = JSON.parse(store.get(puts[0]![0] as string)!) as StoredIngestEvent;
      expect(stored.event).toEqual({ ...validFeedback, category: "bug" });
      expect([...store.values()].some((v) => v.includes("pat@example.test"))).toBe(false);
      errorSpy.mockRestore();
    });

    it.each([
      ["both unset", {}],
      ["LINEAR_TEAM_ID unset", { LINEAR_API_KEY: "linear-test-key-not-real" }],
      ["LINEAR_API_KEY unset", { LINEAR_TEAM_ID: "team-test" }],
      ["both empty", { LINEAR_API_KEY: "", LINEAR_TEAM_ID: "" }],
    ])(
      "Linear %s (GitHub flag off): no network call, 503, and the event lands in EVENTS_KV with the pre-ADR-0164 key and 90-day TTL",
      async (_label, linear) => {
        const { kv, store, putSpy } = makeKv();
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const upstreams = makeUpstreams();
        const env = makeEnv(kv, linear);
        expect(env.FEEDBACK_GITHUB_ISSUES_ENABLED).toBeUndefined();

        const res = await handleIngestEvent(request(validFeedback), env, ctx, {
          ...deps,
          fetch: upstreams.fetch,
        });

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: "feedback_unavailable" });
        expect(upstreams.calls).toHaveLength(0);
        const puts = ingestPuts(putSpy);
        expect(puts).toHaveLength(1);
        const key = `ingest:feedback:${NOW.toISOString()}:${FIXED_ID}`;
        expect(puts[0]![0]).toBe(key);
        // Exactly the old options: the 90-day TTL and no telemetry metadata.
        expect(puts[0]![2]).toEqual({ expirationTtl: 90 * 24 * 60 * 60 });
        const stored = JSON.parse(store.get(key)!) as StoredIngestEvent;
        expect(stored).toEqual({ receivedAt: NOW.toISOString(), event: validFeedback });
        errorSpy.mockRestore();
      },
    );

    it("unconfigured Linear makes no Linear call, keeps a KV copy, and returns 503", async () => {
      const { kv, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams();

      const res = await handleIngestEvent(request(validFeedback), makeEnv(kv), ctx, {
        ...deps,
        fetch: upstreams.fetch,
      });

      expect(res.status).toBe(503);
      expect(upstreams.calls).toHaveLength(0);
      expect(ingestPuts(putSpy)).toHaveLength(1);
      errorSpy.mockRestore();
    });

    it.each([
      ["unset", {}],
      ["empty", { FEEDBACK_GITHUB_ISSUES_ENABLED: "" }],
      ["not exactly 1", { FEEDBACK_GITHUB_ISSUES_ENABLED: "true" }],
    ])("GitHub filing stays off when the flag is %s, even with a token", async (_label, flag) => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();

      await handleIngestEvent(
        request(validFeedback),
        makeEnv(kv, { ...LINEAR_ON, GITHUB_ISSUES_TOKEN: "ghp_test_token", ...flag }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(upstreams.callsTo("api.github.com")).toHaveLength(0);
      expect(upstreams.callsTo("api.linear.app").length).toBeGreaterThan(0);
    });

    it("with the flag on, files both the Linear ticket and the GitHub issue and returns the ticket", async () => {
      const { kv, putSpy } = makeKv();
      const upstreams = makeUpstreams();

      const res = await handleIngestEvent(
        request(validFeedback),
        makeEnv(kv, { ...LINEAR_ON, ...GITHUB_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(await res.json()).toMatchObject({ ticket: LINEAR_TICKET });
      expect(upstreams.callsTo("api.github.com")).toHaveLength(1);
      expect(ingestPuts(putSpy)).toHaveLength(0);
    });

    it("with the flag on, a Linear failure covered by a filed GitHub issue skips the KV write", async () => {
      const { kv, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams({ linearStatus: 503 });

      const res = await handleIngestEvent(
        request(validFeedback),
        makeEnv(kv, { ...LINEAR_ON, ...GITHUB_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: "accepted", id: FIXED_ID });
      expect(ingestPuts(putSpy)).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it("with the flag on, both destinations failing keeps a KV copy and returns 503", async () => {
      const { kv, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams({ linearStatus: 500, githubStatus: 500 });

      const res = await handleIngestEvent(
        request(validFeedback),
        makeEnv(kv, { ...LINEAR_ON, ...GITHUB_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(503);
      expect(ingestPuts(putSpy)).toHaveLength(1);
      errorSpy.mockRestore();
    });

    it("keeps the 1-per-minute feedback limit: a second submission is 429 before any Linear call", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();
      const env = makeEnv(kv, LINEAR_ON);
      const routedDeps = { ...deps, fetch: upstreams.fetch };

      const first = await handleIngestEvent(request(validFeedback), env, ctx, routedDeps);
      const linearCallsAfterFirst = upstreams.callsTo("api.linear.app").length;
      const second = await handleIngestEvent(request(validFeedback), env, ctx, routedDeps);

      expect(first.status).toBe(202);
      expect(second.status).toBe(429);
      expect(upstreams.callsTo("api.linear.app")).toHaveLength(linearCallsAfterFirst);
    });

    it("crash and telemetry never reach Linear", async () => {
      const { kv } = makeKv();
      const upstreams = makeUpstreams();
      const env = makeEnv(kv, LINEAR_ON);

      await handleIngestEvent(request(validCrash), env, ctx, { ...deps, fetch: upstreams.fetch });
      await handleIngestEvent(request(validTelemetry), env, ctx, { ...deps, fetch: upstreams.fetch });

      expect(upstreams.calls).toHaveLength(0);
    });
  });

  describe("feedback no destination accepted → 503 feedback_unavailable (ADR-0164)", () => {
    const FEEDBACK_KEY = `ingest:feedback:${NOW.toISOString()}:${FIXED_ID}`;
    const withEmail = { ...validFeedback, contactEmail: "pat@example.test" };
    const logged = (spy: { mock: { calls: unknown[][] } }): string =>
      spy.mock.calls.map((call) => JSON.stringify(call)).join("\n");

    it("Linear unset and GitHub off: 503, and the KV copy is written without the contactEmail", async () => {
      const { kv, store, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await handleIngestEvent(request(withEmail), makeEnv(kv), ctx, deps);

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "feedback_unavailable" });
      const puts = ingestPuts(putSpy);
      expect(puts).toHaveLength(1);
      expect(puts[0]![0]).toBe(FEEDBACK_KEY);
      expect(puts[0]![2]).toEqual({ expirationTtl: 90 * 24 * 60 * 60 });
      const stored = JSON.parse(store.get(FEEDBACK_KEY)!) as StoredIngestEvent;
      expect(stored.event).toEqual(validFeedback);
      expect([...store.values()].some((v) => v.includes(withEmail.contactEmail))).toBe(false);
      errorSpy.mockRestore();
    });

    it.each([
      ["without a contactEmail", validFeedback],
      ["with a contactEmail", withEmail],
    ])("Linear down (fetch rejects) %s: 503 and a KV copy", async (_label, body) => {
      const { kv, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const failingFetch = vi.fn(async () => {
        throw new TypeError("network down");
      });

      const res = await handleIngestEvent(request(body), makeEnv(kv, LINEAR_ON), ctx, {
        ...deps,
        fetch: failingFetch as unknown as typeof fetch,
      });

      expect(failingFetch).toHaveBeenCalled();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "feedback_unavailable" });
      expect(ingestPuts(putSpy)).toHaveLength(1);
      errorSpy.mockRestore();
    });

    it("the 503 feedback_unavailable response tells the client to retry after 60 seconds", async () => {
      const { kv } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await handleIngestEvent(request(validFeedback), makeEnv(kv), ctx, deps);

      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("60");
      errorSpy.mockRestore();
    });

    it("sends no receipt on the 503 path, even with a contactEmail and the receipt gate on", async () => {
      const { kv } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const upstreams = makeUpstreams({ linearStatus: 500 });

      const res = await handleIngestEvent(
        request(withEmail),
        makeEnv(kv, { ...LINEAR_ON, ...RECEIPT_ON }),
        ctx,
        { ...deps, fetch: upstreams.fetch },
      );

      expect(res.status).toBe(503);
      expect(upstreams.callsTo("api.resend.com")).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it("logs the event id and feedback_unavailable, never the message or the contactEmail", async () => {
      const { kv } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await handleIngestEvent(request(withEmail), makeEnv(kv), ctx, deps);

      const line = errorSpy.mock.calls.find((call) =>
        JSON.stringify(call).includes("feedback_unavailable"),
      );
      expect(JSON.stringify(line)).toContain(FIXED_ID);
      expect(logged(errorSpy)).not.toContain(validFeedback.message);
      expect(logged(errorSpy)).not.toContain(withEmail.contactEmail);
      errorSpy.mockRestore();
    });

    it.each([
      ["an Error", (value: string) => new RangeError(`KV refused ${value}`), "RangeError"],
      ["a non-Error value", (value: string) => `KV refused ${value}`, "unknown"],
    ])("a KV put throwing %s still returns 503 and warns with the error name only", async (_label, makeThrown, expectedName) => {
      const { kv, store, putSpy } = makeKv();
      putSpy.mockImplementation(async (key: string, value: string) => {
        if (key.startsWith("ingest:")) throw makeThrown(value);
        store.set(key, value);
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await handleIngestEvent(request(withEmail), makeEnv(kv), ctx, deps);

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "feedback_unavailable" });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warning = logged(warnSpy);
      expect(warning).toContain(expectedName);
      expect(warning).toContain(FIXED_ID);
      expect(warning).not.toContain("KV refused");
      expect(warning).not.toContain(validFeedback.message);
      expect(warning).not.toContain(withEmail.contactEmail);
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("Linear failing but GitHub filed: still 202, no KV copy", async () => {
      const { kv, putSpy } = makeKv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const failingLinear = vi.fn(async (url: string) => {
        if (new URL(url).host === "api.linear.app") throw new TypeError("network down");
        return new Response(JSON.stringify({ number: 5 }), { status: 201 });
      });

      const res = await handleIngestEvent(request(withEmail), makeEnv(kv, { ...LINEAR_ON, ...GITHUB_ON }), ctx, {
        ...deps,
        fetch: failingLinear as unknown as typeof fetch,
      });

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: "accepted", id: FIXED_ID });
      expect(ingestPuts(putSpy)).toHaveLength(0);
      errorSpy.mockRestore();
    });
  });

  describe("accepted event storage", () => {
    it("unrouted feedback → 503 feedback_unavailable, KV put once with expected key/value/ttl", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validFeedback), env, ctx, deps);

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "feedback_unavailable" });

      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      expect(ingestPutCall?.[0]).toBe(`ingest:feedback:${NOW.toISOString()}:${FIXED_ID}`);
      expect(ingestPutCall?.[2]).toEqual({ expirationTtl: 90 * 24 * 60 * 60 });

      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(stored.receivedAt).toBe(NOW.toISOString());
      expect(stored.event).toEqual(validFeedback);
      expect(Object.keys(stored.event).sort()).toEqual(
        ["appVersion", "message", "type"].sort(),
      );
    });
  });

  describe("redaction end-to-end", () => {
    it("feedback message is redacted before storage", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);
      const message =
        "mail me at pat@x.com, key SB1.abc.def, log in /Users/patrick/Library";

      const res = await handleIngestEvent(
        request({ type: "feedback", appVersion: "1.0.0", message }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(503);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect((stored.event as { message: string }).message).toBe(
        "mail me at [redacted-email], key [redacted-license], log in /Users/[redacted]/Library",
      );
    });

    it("crash stack is redacted before storage", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);
      const stack = "Error at /Users/patrick/app.js reported by pat@x.com";

      const res = await handleIngestEvent(
        request({ type: "crash", appVersion: "1.0.0", message: "boom", stack }),
        env,
        ctx,
        deps,
      );

      expect(res.status).toBe(202);
      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect((stored.event as { stack: string }).stack).toBe(
        "Error at /Users/[redacted]/app.js reported by [redacted-email]",
      );
    });

    it("telemetry passes through unredacted: its props are closed enums only", () => {
      const event = {
        type: "telemetry",
        appVersion: "1.0.0",
        name: "eq_change",
        platform: "darwin-arm64",
        installId: "11111111-1111-1111-1111-111111111111",
        sessionId: "22222222-2222-2222-2222-222222222222",
        occurredAt: "2026-07-16T12:00:00Z",
        props: { band: "mid", source: "manual" },
      } as IngestEvent;
      expect(redactIngestEvent(event)).toBe(event);
    });
  });

  describe("redactText", () => {
    it("redacts an email address", () => {
      expect(redactText("contact pat@example.com now")).toBe(
        "contact [redacted-email] now",
      );
    });

    it("redacts a signed license string", () => {
      expect(redactText("key SB1.abcDEF_123-x.sig")).toBe("key [redacted-license]");
    });

    it("redacts a macOS home path", () => {
      expect(redactText("see /Users/patrick/Library/logs")).toBe(
        "see /Users/[redacted]/Library/logs",
      );
    });

    it("redacts all patterns combined", () => {
      expect(
        redactText("pat@example.com SB1.a.b /Users/pat/file"),
      ).toBe("[redacted-email] [redacted-license] /Users/[redacted]/file");
    });

    it("passes through a string with no sensitive content unchanged", () => {
      expect(redactText("everything is fine here")).toBe("everything is fine here");
    });
  });

  describe("redactIngestEvent", () => {
    it("redacts message, stack, and every string prop value", () => {
      const event = {
        type: "crash",
        appVersion: "1.0.0",
        message: "hit pat@example.com",
        stack: "at /Users/pat/x.js",
      } as IngestEvent;
      const redacted = redactIngestEvent(event);
      expect(redacted).toEqual({
        type: "crash",
        appVersion: "1.0.0",
        message: "hit [redacted-email]",
        stack: "at /Users/[redacted]/x.js",
      });
    });

    it("crash event with no stack is left without a stack field", () => {
      const event = {
        type: "crash",
        appVersion: "1.0.0",
        message: "hit pat@example.com",
      } as IngestEvent;
      expect(redactIngestEvent(event)).toEqual({
        type: "crash",
        appVersion: "1.0.0",
        message: "hit [redacted-email]",
      });
    });

    it("redacts diagnosticLog alongside message on a feedback event", () => {
      const event = {
        type: "feedback",
        appVersion: "1.0.0",
        message: "hit pat@example.com",
        diagnosticLog: "log line with pat@example.com and /Users/pat/x",
      } as IngestEvent;
      expect(redactIngestEvent(event)).toEqual({
        type: "feedback",
        appVersion: "1.0.0",
        message: "hit [redacted-email]",
        diagnosticLog: "log line with [redacted-email] and /Users/[redacted]/x",
      });
    });

    it("feedback event with no diagnosticLog is left without a diagnosticLog field", () => {
      const event = {
        type: "feedback",
        appVersion: "1.0.0",
        message: "hit pat@example.com",
      } as IngestEvent;
      expect(redactIngestEvent(event)).toEqual({
        type: "feedback",
        appVersion: "1.0.0",
        message: "hit [redacted-email]",
      });
    });

    it("telemetry event with no props is returned unchanged", () => {
      const event = {
        type: "telemetry",
        appVersion: "1.0.0",
        name: "app_opened",
        platform: "darwin-arm64",
        installId: "11111111-1111-1111-1111-111111111111",
        sessionId: "22222222-2222-2222-2222-222222222222",
        occurredAt: "2026-07-16T12:00:00Z",
      } as IngestEvent;
      expect(redactIngestEvent(event)).toEqual(event);
    });
  });

  describe("default deps (real clock and crypto.randomUUID)", () => {
    it("accepted event stores a real ISO timestamp and a UUID id when deps are omitted", async () => {
      const { kv, store, putSpy } = makeKv();
      const env = makeEnv(kv);

      const res = await handleIngestEvent(request(validCrash), env, ctx);

      expect(res.status).toBe(202);
      const body = (await res.json()) as { status: string; id: string };
      expect(body.id).toMatch(/^[0-9a-f-]{36}$/);

      const ingestPutCall = putSpy.mock.calls.find((call) =>
        String(call[0]).startsWith("ingest:"),
      );
      expect(ingestPutCall).toBeDefined();
      const stored = JSON.parse(store.get(ingestPutCall![0] as string)!) as StoredIngestEvent;
      expect(() => new Date(stored.receivedAt).toISOString()).not.toThrow();
      expect(new Date(stored.receivedAt).toISOString()).toBe(stored.receivedAt);
    });
  });
});
