import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleUsageFunnel,
  parseRollupQuery,
  receivedAtFromKey,
  scanUsageEvents,
  MAX_WEEKS,
} from "./usage-rollup";
import type { Env } from "../index";

// Test-only token, generated per run — not a real credential.
const TOKEN = `test-${crypto.randomUUID()}`;
const NOW = new Date("2026-11-30T00:00:00.000Z");
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

interface FakeKey {
  name: string;
  metadata?: unknown;
}

/** KV double whose `list` pages through `keys` `pageSize` at a time. */
function makeKv(keys: FakeKey[], pageSize = 1000) {
  const listSpy = vi.fn(async (opts: { prefix?: string; cursor?: string; limit?: number }) => {
    const matching = keys.filter((k) => k.name.startsWith(opts.prefix ?? ""));
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const page = matching.slice(start, start + pageSize);
    const next = start + pageSize;
    return next >= matching.length
      ? { keys: page, list_complete: true, cacheStatus: null }
      : { keys: page, list_complete: false, cursor: String(next), cacheStatus: null };
  });
  const getSpy = vi.fn();
  return { kv: { list: listSpy, get: getSpy } as unknown as KVNamespace, listSpy, getSpy };
}

function makeEnv(kv: KVNamespace, token: string | null = TOKEN): Env {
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
    ...(token !== null ? { USAGE_ADMIN_TOKEN: token } : {}),
  } satisfies Env;
}

const request = (query = "", auth: string | null = `Bearer ${TOKEN}`): Request =>
  new Request(`https://sound-buddy-api.test/api/usage/funnel${query}`, {
    method: "GET",
    headers: auth === null ? {} : { Authorization: auth },
  });

const INSTALL_A = "11111111-1111-4111-8111-111111111111";
const INSTALL_B = "22222222-2222-4222-8222-222222222222";

function key(receivedAt: string, id: string, metadata?: unknown): FakeKey {
  return { name: `ingest:telemetry:${receivedAt}:${id}`, ...(metadata !== undefined ? { metadata } : {}) };
}

const FULL_FUNNEL_KEYS: FakeKey[] = [
  key("2026-11-20T10:00:00.000Z", "e1", { n: "app_opened", i: INSTALL_A, t: "2026-11-20T10:00:00Z" }),
  key("2026-11-20T10:01:00.000Z", "e2", {
    n: "coaching_shown",
    i: INSTALL_B,
    t: "2026-11-20T10:00:00Z",
    p: { category: "tonal", band: "bass" },
  }),
  key("2026-11-20T10:02:00.000Z", "e3", {
    n: "eq_change",
    i: INSTALL_B,
    t: "2026-11-20T10:00:00Z",
    p: { band: "bass", source: "coaching" },
  }),
  key("2026-11-20T11:02:00.000Z", "e4", {
    n: "eq_moved_toward_target",
    i: INSTALL_B,
    t: "2026-11-20T11:00:00Z",
    p: { band: "bass", value: true },
  }),
];

describe("GET /api/usage/funnel", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  describe("auth", () => {
    it("no USAGE_ADMIN_TOKEN configured → 401 and nothing is listed", async () => {
      const { kv, listSpy } = makeKv(FULL_FUNNEL_KEYS);
      const res = await handleUsageFunnel(request(), makeEnv(kv, null), ctx, { now: () => NOW });
      expect(res.status).toBe(401);
      expect(listSpy).not.toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("USAGE_ADMIN_TOKEN");
    });

    it("missing Authorization header → 401", async () => {
      const { kv, listSpy } = makeKv(FULL_FUNNEL_KEYS);
      const res = await handleUsageFunnel(request("", null), makeEnv(kv), ctx, { now: () => NOW });
      expect(res.status).toBe(401);
      expect(listSpy).not.toHaveBeenCalled();
    });

    it("non-Bearer scheme → 401", async () => {
      const { kv } = makeKv(FULL_FUNNEL_KEYS);
      const res = await handleUsageFunnel(request("", `Basic ${TOKEN}`), makeEnv(kv), ctx, { now: () => NOW });
      expect(res.status).toBe(401);
    });

    it("wrong bearer token → 401", async () => {
      const { kv } = makeKv(FULL_FUNNEL_KEYS);
      const res = await handleUsageFunnel(request("", "Bearer nope"), makeEnv(kv), ctx, { now: () => NOW });
      expect(res.status).toBe(401);
    });
  });

  it("returns weekly funnel counts only — no install ids — with no-store caching", async () => {
    const { kv, getSpy } = makeKv(FULL_FUNNEL_KEYS);

    const res = await handleUsageFunnel(request(), makeEnv(kv), ctx, { now: () => NOW });

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain(INSTALL_A);
    expect(text).not.toContain(INSTALL_B);
    const body = JSON.parse(text) as {
      asOf: string;
      weeks: Array<Record<string, unknown>>;
      scannedEvents: number;
      eventsWithoutMetadata: number;
      truncated: boolean;
    };
    expect(body.asOf).toBe(NOW.toISOString());
    expect(body.weeks).toHaveLength(1);
    expect(body.weeks[0]).toMatchObject({
      activeInstalls: 2,
      coachingShown: 1,
      eqChangeSameBand: 1,
      movedTowardTarget: 1,
    });
    expect(body.scannedEvents).toBe(4);
    expect(body.eventsWithoutMetadata).toBe(0);
    expect(body.truncated).toBe(false);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("honors weeks and asOf", async () => {
    const { kv } = makeKv(FULL_FUNNEL_KEYS);

    const res = await handleUsageFunnel(
      request("?weeks=3&asOf=2026-11-21T00:00:00Z"),
      makeEnv(kv),
      ctx,
      { now: () => NOW },
    );

    const body = (await res.json()) as { asOf: string; weeks: Array<{ windowEnd: string }> };
    expect(body.asOf).toBe("2026-11-21T00:00:00.000Z");
    expect(body.weeks.map((w) => w.windowEnd)).toEqual([
      "2026-11-21T00:00:00.000Z",
      "2026-11-14T00:00:00.000Z",
      "2026-11-07T00:00:00.000Z",
    ]);
  });

  it("an invalid query → 400 naming the parameter", async () => {
    const { kv, listSpy } = makeKv(FULL_FUNNEL_KEYS);
    const res = await handleUsageFunnel(request("?weeks=99"), makeEnv(kv), ctx, { now: () => NOW });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_query", field: "weeks" });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("uses the real clock when no now is injected", async () => {
    const { kv } = makeKv([]);
    const res = await handleUsageFunnel(request(), makeEnv(kv), ctx);
    const body = (await res.json()) as { asOf: string };
    expect(Number.isNaN(Date.parse(body.asOf))).toBe(false);
  });
});

describe("parseRollupQuery", () => {
  const parse = (q: string) => parseRollupQuery(new URL(`https://x.test/api/usage/funnel${q}`));

  it("defaults to one week and no asOf", () => {
    expect(parse("")).toEqual({ ok: true, weeks: 1, asOf: null });
  });

  it("accepts weeks 1..MAX_WEEKS", () => {
    expect(parse(`?weeks=${MAX_WEEKS}`)).toEqual({ ok: true, weeks: MAX_WEEKS, asOf: null });
  });

  it.each(["0", String(MAX_WEEKS + 1), "-1", "2.5", "abc", ""])("rejects weeks=%s", (weeks) => {
    expect(parse(`?weeks=${weeks}`)).toEqual({ ok: false, field: "weeks" });
  });

  it("rejects an unparseable asOf", () => {
    expect(parse("?asOf=yesterday")).toEqual({ ok: false, field: "asOf" });
  });
});

describe("receivedAtFromKey", () => {
  it("extracts the ISO receipt time between the prefix and the id", () => {
    expect(receivedAtFromKey("ingest:telemetry:2026-11-20T10:00:00.000Z:abc")).toBe(
      "2026-11-20T10:00:00.000Z",
    );
  });

  it("returns null for a non-telemetry key or one with no id segment", () => {
    expect(receivedAtFromKey("ingest:crash:2026-11-20T10:00:00.000Z:abc")).toBeNull();
    expect(receivedAtFromKey("ingest:telemetry:nocolon")).toBeNull();
  });
});

describe("scanUsageEvents", () => {
  it("follows cursors across pages", async () => {
    const keys = Array.from({ length: 5 }, (_, i) =>
      key(`2026-11-20T10:0${i}:00.000Z`, `e${i}`, { n: "app_opened", i: INSTALL_A, t: "2026-11-20T10:00:00Z" }),
    );
    const { kv, listSpy } = makeKv(keys, 2);

    const scan = await scanUsageEvents(kv);

    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(scan.events).toHaveLength(5);
    expect(scan.truncated).toBe(false);
  });

  it("counts (and skips) keys written before metadata existed", async () => {
    const { kv } = makeKv([
      key("2026-11-20T10:00:00.000Z", "legacy"),
      key("2026-11-20T10:01:00.000Z", "bad", { n: 1 }),
      key("2026-11-20T10:02:00.000Z", "ok", { n: "app_opened", i: INSTALL_A, t: "2026-11-20T10:00:00Z" }),
    ]);

    const scan = await scanUsageEvents(kv);

    expect(scan.scannedKeys).toBe(3);
    expect(scan.keysWithoutMetadata).toBe(2);
    expect(scan.events).toEqual([
      { name: "app_opened", installId: INSTALL_A, occurredAt: "2026-11-20T10:00:00Z", receivedAt: "2026-11-20T10:02:00.000Z" },
    ]);
  });

  it("stops after the page cap and reports truncated", async () => {
    // A list that never completes: every call returns one key and a cursor.
    const listSpy = vi.fn(async () => ({
      keys: [key("2026-11-20T10:00:00.000Z", "x", { n: "app_opened", i: INSTALL_A, t: "2026-11-20T10:00:00Z" })],
      list_complete: false,
      cursor: "next",
      cacheStatus: null,
    }));
    const kv = { list: listSpy } as unknown as KVNamespace;

    const scan = await scanUsageEvents(kv);

    expect(scan.truncated).toBe(true);
    expect(listSpy.mock.calls.length).toBeGreaterThan(1);
    expect(scan.events.length).toBe(listSpy.mock.calls.length);
  });
});
