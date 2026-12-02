import { describe, expect, it, vi } from "vitest";
import {
  countFoundingKeys,
  foundingStatusFor,
  handleFoundingCount,
  parseFoundingCap,
  readFoundingStatus,
} from "./founding-count";
import { sessionRecordKey } from "./checkout-completed";
import { revocationRecordKey, revokedEmailKey, revokedKeyHashKey } from "../revocation";
import type { Env } from "../index";

/** In-memory KV double exposing `list({ prefix, cursor })` with pagination,
 *  mirroring founding-mint.test.ts's Map-backed double. */
function makeKv(
  keys: string[],
  pageSize = 1000,
): { kv: KVNamespace; list: ReturnType<typeof vi.fn> } {
  const list = vi.fn(
    async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
      const matching = keys.filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number.parseInt(cursor, 10) : 0;
      const page = matching.slice(start, start + pageSize);
      const nextStart = start + page.length;
      const list_complete = nextStart >= matching.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete,
        ...(list_complete ? {} : { cursor: String(nextStart) }),
      };
    },
  );
  const kv = { list } as unknown as KVNamespace;
  return { kv, list };
}

/** In-memory Cache double backed by a Map. */
function makeCache(): { store: Map<string, Response>; cache: Pick<Cache, "match" | "put"> } {
  const store = new Map<string, Response>();
  const cache: Pick<Cache, "match" | "put"> = {
    match: async (req) => store.get(new Request(req).url)?.clone(),
    put: async (req, res) => {
      store.set(new Request(req).url, res.clone());
    },
  };
  return { store, cache };
}

function makeEnv(kv: KVNamespace, foundingCap = "300"): Env {
  return {
    LICENSE_KV: kv,
    EVENTS_KV: {} as KVNamespace,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: foundingCap,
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
  } satisfies Env;
}

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    void p;
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function request(): Request {
  return new Request("https://soundbuddy.online/api/stripe/founding-count");
}

describe("countFoundingKeys", () => {
  it("returns 0 for an empty KV", async () => {
    const { kv } = makeKv([]);
    expect(await countFoundingKeys(kv)).toBe(0);
  });

  it("counts only sess: prefixed keys, ignoring other prefixes", async () => {
    const { kv } = makeKv([
      sessionRecordKey("cs_1"),
      sessionRecordKey("cs_2"),
      "evt:123",
      "sub:456",
      "refund:789",
    ]);
    expect(await countFoundingKeys(kv)).toBe(2);
  });

  it("follows the cursor across multiple list() pages", async () => {
    const keys = Array.from({ length: 5 }, (_, i) => sessionRecordKey(`cs_${i}`));
    const { kv, list } = makeKv(keys, 2);
    expect(await countFoundingKeys(kv)).toBe(5);
    const sessPages = list.mock.calls.filter(([opts]) => opts.prefix === "sess:");
    expect(sessPages).toHaveLength(3);
  });

  it("stops counting a session revoked by a full refund, so its seat is available again", async () => {
    const { kv } = makeKv([
      sessionRecordKey("cs_kept"),
      sessionRecordKey("cs_refunded"),
      revocationRecordKey("cs_refunded"),
      revokedKeyHashKey("somehash"),
      revokedEmailKey("someemailhash"),
    ]);
    expect(await countFoundingKeys(kv)).toBe(1);
  });

  it("a revocation with no matching sess: record subtracts nothing", async () => {
    const { kv } = makeKv([
      sessionRecordKey("cs_1"),
      sessionRecordKey("cs_2"),
      revocationRecordKey("cs_never_minted"),
    ]);
    expect(await countFoundingKeys(kv)).toBe(2);
  });
});

describe("parseFoundingCap", () => {
  it("parses a decimal cap", () => {
    expect(parseFoundingCap("10")).toBe(10);
  });

  it("degrades an unparseable or negative cap to 0 (sold out, fail closed)", () => {
    expect(parseFoundingCap("")).toBe(0);
    expect(parseFoundingCap("ten")).toBe(0);
    expect(parseFoundingCap("-1")).toBe(0);
  });
});

describe("foundingStatusFor", () => {
  it("is some_left while sold is under the cap", () => {
    expect(foundingStatusFor(0, 10)).toBe("some_left");
    expect(foundingStatusFor(9, 10)).toBe("some_left");
  });

  it("is sold_out at the cap and when oversold", () => {
    expect(foundingStatusFor(10, 10)).toBe("sold_out");
    expect(foundingStatusFor(11, 10)).toBe("sold_out");
  });

  it("is sold_out with a zero cap", () => {
    expect(foundingStatusFor(0, 0)).toBe("sold_out");
  });
});

describe("readFoundingStatus", () => {
  it("flips from some_left to sold_out as the last seat is minted", async () => {
    const keys = [sessionRecordKey("cs_1")];
    const { kv } = makeKv(keys);
    const env = makeEnv(kv, "2");
    expect(await readFoundingStatus(env)).toBe("some_left");

    keys.push(sessionRecordKey("cs_2"));
    expect(await readFoundingStatus(env)).toBe("sold_out");
  });

  it("flips back to some_left when a full refund revokes a seat", async () => {
    const keys = [sessionRecordKey("cs_1"), sessionRecordKey("cs_2")];
    const { kv } = makeKv(keys);
    const env = makeEnv(kv, "2");
    expect(await readFoundingStatus(env)).toBe("sold_out");

    keys.push(revocationRecordKey("cs_2"));
    expect(await readFoundingStatus(env)).toBe("some_left");
  });
});

describe("handleFoundingCount", () => {
  it("returns some_left on an empty store", async () => {
    const { kv } = makeKv([]);
    const { cache } = makeCache();
    const env = makeEnv(kv);

    const res = await handleFoundingCount(request(), env, ctx, { cache });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "some_left" });
  });

  it("returns sold_out once minted sess: records reach the cap", async () => {
    const { kv } = makeKv([
      sessionRecordKey("cs_1"),
      sessionRecordKey("cs_2"),
      sessionRecordKey("cs_3"),
      "evt:should-not-count",
    ]);
    const { cache } = makeCache();

    const res = await handleFoundingCount(request(), makeEnv(kv, "3"), ctx, { cache });

    expect(await res.json()).toEqual({ status: "sold_out" });
  });

  it("returns some_left one seat under the cap", async () => {
    const { kv } = makeKv([sessionRecordKey("cs_1"), sessionRecordKey("cs_2")]);
    const { cache } = makeCache();

    const res = await handleFoundingCount(request(), makeEnv(kv, "3"), ctx, { cache });

    expect(await res.json()).toEqual({ status: "some_left" });
  });

  it("returns sold_out (fail closed) on an unparseable FOUNDING_CAP", async () => {
    const { kv } = makeKv([]);
    const { cache } = makeCache();

    const res = await handleFoundingCount(request(), makeEnv(kv, ""), ctx, { cache });

    expect(await res.json()).toEqual({ status: "sold_out" });
  });

  it("exposes only the status: no cap, sold, or remaining fields in the JSON", async () => {
    for (const [keys, cap] of [
      [[], "10"],
      [[sessionRecordKey("cs_1")], "10"],
      [Array.from({ length: 10 }, (_, i) => sessionRecordKey(`cs_${i}`)), "10"],
    ] as const) {
      const { kv } = makeKv([...keys]);
      const { cache } = makeCache();

      const res = await handleFoundingCount(request(), makeEnv(kv, cap), ctx, { cache });
      const raw = await res.text();
      const body = JSON.parse(raw) as Record<string, unknown>;

      expect(Object.keys(body)).toEqual(["status"]);
      expect(body).not.toHaveProperty("cap");
      expect(body).not.toHaveProperty("sold");
      expect(body).not.toHaveProperty("remaining");
      // No count leaks in any form: the body carries no digits at all.
      expect(raw).not.toMatch(/\d/);
    }
  });

  it("sets a 60s public Cache-Control header", async () => {
    const { kv } = makeKv([]);
    const { cache } = makeCache();
    const env = makeEnv(kv);

    const res = await handleFoundingCount(request(), env, ctx, { cache });

    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("serves a cache hit without calling KV list again", async () => {
    const { kv, list } = makeKv([sessionRecordKey("cs_1")]);
    const { cache } = makeCache();
    const env = makeEnv(kv);

    const first = await handleFoundingCount(request(), env, ctx, { cache });
    expect(await first.json()).toEqual({ status: "some_left" });
    const listCallsAfterMiss = list.mock.calls.length;
    expect(listCallsAfterMiss).toBeGreaterThan(0);

    const second = await handleFoundingCount(request(), env, ctx, { cache });
    expect(await second.json()).toEqual({ status: "some_left" });
    expect(list).toHaveBeenCalledTimes(listCallsAfterMiss);
  });
});
