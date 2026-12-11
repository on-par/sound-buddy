import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import Stripe from "stripe";
import {
  FOUNDING_CHECKOUT_PATH,
  FOUNDING_CHECKOUT_TTL_SECONDS,
  FOUNDING_SUBMIT_MESSAGE,
  STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS,
  handleFoundingCheckout,
  type FoundingCheckoutDeps,
} from "./founding-checkout";
import { handleCheckoutCompleted, sessionRecordKey } from "./checkout-completed";
import { handleChargeRefunded } from "./charge-refunded";
import { foundingCountCacheKey, handleFoundingCount } from "./founding-count";
import { handleRequest, type Env } from "../index";

// Stripe is mocked at the fetch boundary: the handler builds a real Stripe SDK
// client over the injected `fetch`, so these specs exercise the exact
// form-encoded request the SDK would send to api.stripe.com, and never hit the
// network.

const PRICE_ID = "price_test_founding";
const STRIPE_API = "https://api.stripe.com";
const NOW_MS = Date.UTC(2026, 11, 1, 18, 0, 0);
const { privateKey } = generateKeyPairSync("ed25519");
const PKCS8_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** In-memory KV double: get/put plus a single-page list(). */
function makeKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => (store.has(key) ? store.get(key)! : null),
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
  return { kv, store };
}

/** In-memory Cache double keyed by URL. */
function makeCache(): Pick<Cache, "match" | "put" | "delete"> & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (req) => store.get(new Request(req).url)?.clone(),
    put: async (req, res) => {
      store.set(new Request(req).url, res.clone());
    },
    delete: async (req) => store.delete(new Request(req).url),
  };
}

function makeEnv(kv: KVNamespace, overrides: Partial<Env> = {}): Env {
  return {
    LICENSE_KV: kv,
    EVENTS_KV: {} as KVNamespace,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: "2",
    FOUNDING_PRICE_ID: PRICE_ID,
    FROM_EMAIL: "hello@example.test",
    SUPPORT_EMAIL: "support@example.test",
    CUSTOMER_PORTAL_URL: "https://portal.example.test",
    APP_ORIGIN: "https://soundbuddy.example",
    STRIPE_WEBHOOK_SECRET: "whsec_unused",
    STRIPE_SECRET_KEY: "sk_test_unused",
    LICENSE_SIGNING_PRIVATE_KEY: PKCS8_PEM,
    RESEND_API_KEY: "re_test_unused",
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
    ...overrides,
  } satisfies Env;
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface StripeCall {
  method: string;
  path: string;
  params: URLSearchParams;
  authorization: string | null;
}

/**
 * Fake api.stripe.com at the fetch boundary. Handles the two calls this flow
 * makes: POST /v1/checkout/sessions (create) and GET /v1/checkout/sessions
 * (the refund handler's payment_intent lookup).
 */
function fakeStripe(opts: {
  createError?: { status: number; type: string };
  createUrl?: string | null;
  sessionsForPaymentIntent?: Record<string, unknown>[];
} = {}) {
  const calls: StripeCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      path: url.pathname,
      params: method === "GET" ? url.searchParams : new URLSearchParams(String(init?.body ?? "")),
      authorization: headers.get("authorization"),
    });
    if (url.origin !== STRIPE_API) throw new Error(`unexpected host ${url.origin}`);
    if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
      if (opts.createError) {
        return jsonResponse(
          { error: { type: opts.createError.type, message: "No such price" } },
          opts.createError.status,
        );
      }
      const id = `cs_test_route_${calls.length}`;
      return jsonResponse({
        id,
        object: "checkout.session",
        mode: "payment",
        url: opts.createUrl === undefined ? `https://checkout.stripe.com/c/pay/${id}` : opts.createUrl,
      });
    }
    if (method === "GET" && url.pathname === "/v1/checkout/sessions") {
      return jsonResponse({
        object: "list",
        url: "/v1/checkout/sessions",
        has_more: false,
        data: opts.sessionsForPaymentIntent ?? [],
      });
    }
    return jsonResponse({ error: { type: "invalid_request_error", message: "unexpected" } }, 404);
  });
  const creates = () =>
    calls.filter((c) => c.method === "POST" && c.path === "/v1/checkout/sessions");
  return { fetch: fetchMock as unknown as typeof fetch, fetchMock, calls, creates };
}

function checkoutRequest(): Request {
  return new Request(`https://soundbuddy.example${FOUNDING_CHECKOUT_PATH}`);
}

function deps(stripe: ReturnType<typeof fakeStripe>, extra: Partial<FoundingCheckoutDeps> = {}) {
  return { fetch: stripe.fetch, now: () => NOW_MS, cache: makeCache(), ...extra };
}

function seedMinted(store: Map<string, string>, ...ids: string[]): void {
  for (const id of ids) {
    store.set(sessionRecordKey(id), JSON.stringify({ latestKeyHash: `h_${id}`, kind: "lifetime" }));
  }
}

describe("GET /api/stripe/founding-checkout — seat left", () => {
  it("creates one Founding Checkout Session and 303-redirects to it", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(stripe.creates()).toHaveLength(1);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_test_route_1");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("asks Stripe for the same purchase the Payment Link sold: one Founding price, payment mode, no promo codes, no automatic tax", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    const { params, authorization } = stripe.creates()[0]!;
    expect(params.get("mode")).toBe("payment");
    expect(params.get("line_items[0][price]")).toBe(PRICE_ID);
    expect(params.get("line_items[0][quantity]")).toBe("1");
    expect(params.has("line_items[1][price]")).toBe(false);
    expect(params.has("line_items[0][adjustable_quantity][enabled]")).toBe(false);
    expect(params.get("allow_promotion_codes")).toBe("false");
    expect(params.has("discounts[0][coupon]")).toBe(false);
    expect(params.get("automatic_tax[enabled]")).toBe("false");
    expect(authorization).toBe("Bearer sk_test_unused");
  });

  it("shows the exact 14-day money-back guarantee next to Stripe's pay button", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    const { params } = stripe.creates()[0]!;
    expect(params.get("custom_text[submit][message]")).toBe(
      "A 14-day money-back guarantee covers this purchase. Email support@soundbuddy.online and we refund it in full. No questions asked.",
    );
    expect(FOUNDING_SUBMIT_MESSAGE).toBe(params.get("custom_text[submit][message]"));
    // The guarantee text does not change tax: automatic tax stays off.
    expect(params.get("automatic_tax[enabled]")).toBe("false");
  });

  it("returns the buyer to /activate with the session id template Stripe fills in", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    const { params } = stripe.creates()[0]!;
    expect(params.get("success_url")).toBe(
      "https://soundbuddy.example/activate?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(params.get("cancel_url")).toBe("https://soundbuddy.example/#pricing");
  });

  it("expires the session shortly after Stripe's 30-minute minimum", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    const expiresAt = Number(stripe.creates()[0]!.params.get("expires_at"));
    const ttl = expiresAt - Math.floor(NOW_MS / 1000);
    expect(ttl).toBe(FOUNDING_CHECKOUT_TTL_SECONDS);
    expect(ttl).toBeGreaterThan(STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS);
    expect(ttl).toBeLessThanOrEqual(STRIPE_MIN_CHECKOUT_EXPIRY_SECONDS * 2);
  });

  it("uses the real clock for expires_at when no clock is injected", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();
    const before = Math.floor(Date.now() / 1000);

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, {
      fetch: stripe.fetch,
      cache: makeCache(),
    });

    const expiresAt = Number(stripe.creates()[0]!.params.get("expires_at"));
    expect(expiresAt - before).toBeGreaterThanOrEqual(FOUNDING_CHECKOUT_TTL_SECONDS);
    expect(expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(
      FOUNDING_CHECKOUT_TTL_SECONDS,
    );
  });

  it("tags the session as a Founding purchase in metadata", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(stripe.creates()[0]!.params.get("metadata[sb_product]")).toBe("founding_lifetime");
  });

  it("opens a session for the last seat (one under the cap)", async () => {
    const { kv, store } = makeKv();
    seedMinted(store, "cs_1");
    const stripe = fakeStripe();

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(res.status).toBe(303);
    expect(stripe.creates()).toHaveLength(1);
  });
});

describe("GET /api/stripe/founding-checkout — sold out", () => {
  it("at the cap: creates no Stripe session and never calls Stripe at all", async () => {
    const { kv, store } = makeKv();
    seedMinted(store, "cs_1", "cs_2");
    const stripe = fakeStripe();

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(stripe.fetchMock).not.toHaveBeenCalled();
    expect(stripe.creates()).toHaveLength(0);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("oversold (past the cap) is still sold out with no Stripe call", async () => {
    const { kv, store } = makeKv();
    seedMinted(store, "cs_1", "cs_2", "cs_3");
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(stripe.fetchMock).not.toHaveBeenCalled();
  });

  it("an unparseable FOUNDING_CAP fails closed: sold out, no Stripe call", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe();

    const res = await handleFoundingCheckout(
      checkoutRequest(),
      makeEnv(kv, { FOUNDING_CAP: "" }),
      ctx,
      deps(stripe),
    );

    expect(res.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    expect(stripe.fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a stale cached some_left: the seat check reads KV live", async () => {
    const { kv, store } = makeKv();
    const cache = makeCache();
    const env = makeEnv(kv);
    // Warm the public count cache while a seat is still left…
    const warm = await handleFoundingCount(
      new Request(foundingCountCacheKey(env.APP_ORIGIN).url),
      env,
      ctx,
      { cache },
    );
    expect(await warm.json()).toEqual({ status: "some_left" });
    // …then the cap fills before the cache expires.
    seedMinted(store, "cs_1", "cs_2");
    const stripe = fakeStripe();

    await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(stripe, { cache }));

    expect(stripe.fetchMock).not.toHaveBeenCalled();
  });

  it("purges the cached count so the pricing section it redirects to says sold out", async () => {
    const { kv, store } = makeKv();
    const cache = makeCache();
    const env = makeEnv(kv);
    const countRequest = () => new Request(foundingCountCacheKey(env.APP_ORIGIN).url);
    await handleFoundingCount(countRequest(), env, ctx, { cache });
    seedMinted(store, "cs_1", "cs_2");

    await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(fakeStripe(), { cache }));

    const after = await handleFoundingCount(countRequest(), env, ctx, { cache });
    expect(await after.json()).toEqual({ status: "sold_out" });
  });

  it("still redirects sold out when the cache purge throws", async () => {
    const { kv, store } = makeKv();
    seedMinted(store, "cs_1", "cs_2");
    const cache = {
      delete: async () => {
        throw new Error("cache unavailable");
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await handleFoundingCheckout(
      checkoutRequest(),
      makeEnv(kv),
      ctx,
      deps(fakeStripe(), { cache }),
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    expect(warn.mock.calls.flat().join(" ")).toContain("cache purge failed (Error)");
    warn.mockRestore();
  });
});

describe("GET /api/stripe/founding-checkout — fails closed", () => {
  it("refuses with 503 and no Stripe call when FOUNDING_PRICE_ID is unset", async () => {
    for (const priceId of [undefined, "", "   "]) {
      const { kv } = makeKv();
      const stripe = fakeStripe();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await handleFoundingCheckout(
        checkoutRequest(),
        makeEnv(kv, { FOUNDING_PRICE_ID: priceId }),
        ctx,
        deps(stripe),
      );

      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toContain("support@example.test");
      expect(stripe.fetchMock).not.toHaveBeenCalled();
      error.mockRestore();
    }
  });

  it("returns 503 with a support contact when Stripe rejects the session", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe({ createError: { status: 400, type: "invalid_request_error" } });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toContain("support@example.test");
    expect(body).not.toContain("sk_test_unused");
    expect(error.mock.calls.flat().join(" ")).not.toContain("sk_test_unused");
    error.mockRestore();
  });

  it("returns 503 when Stripe returns a session without a URL", async () => {
    const { kv } = makeKv();
    const stripe = fakeStripe({ createUrl: null });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(res.status).toBe(503);
    error.mockRestore();
  });

  it("never logs a Checkout Session id: /api/license signs a key for whoever holds one", async () => {
    for (const createUrl of [undefined, null]) {
      const { kv } = makeKv();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(fakeStripe({ createUrl })));

      const logged = [...log.mock.calls, ...error.mock.calls].flat().join(" ");
      expect(logged).toContain("founding-checkout");
      expect(logged).not.toContain("cs_test_route");
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("returns 503 and never calls Stripe when the seat count cannot be read", async () => {
    const { kv } = makeKv();
    kv.list = async () => {
      throw new Error("KV list failed");
    };
    const stripe = fakeStripe();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await handleFoundingCheckout(checkoutRequest(), makeEnv(kv), ctx, deps(stripe));

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(stripe.fetchMock).not.toHaveBeenCalled();
    expect(error.mock.calls.flat().join(" ")).toContain("founding-checkout: seat count read failed (Error)");
    error.mockRestore();
  });

  it("HTML-escapes the support address in the error page", async () => {
    const { kv } = makeKv();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await handleFoundingCheckout(
      checkoutRequest(),
      makeEnv(kv, { FOUNDING_PRICE_ID: "", SUPPORT_EMAIL: "<x>@example.test" }),
      ctx,
      deps(fakeStripe()),
    );

    const body = await res.text();
    expect(body).toContain("&lt;x&gt;@example.test");
    expect(body).not.toContain("<x>");
    error.mockRestore();
  });
});

describe("Founding seat lifecycle through the checkout route", () => {
  /** A Stripe SDK client over the same fetch-boundary fake, for the refund handler. */
  const sdkOver = (stripe: ReturnType<typeof fakeStripe>) => () =>
    new Stripe("sk_test_unused", { httpClient: Stripe.createFetchHttpClient(stripe.fetch) });

  function completedEvent(sessionId: string): Stripe.Event {
    return {
      id: `evt_${sessionId}`,
      object: "event",
      type: "checkout.session.completed",
      // The shape Stripe sends for a session this route created.
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          metadata: { sb_product: "founding_lifetime" },
          customer_details: { email: `${sessionId}@example.test` },
        },
      },
    } as unknown as Stripe.Event;
  }

  function fullRefundEvent(sessionId: string): Stripe.Event {
    return {
      id: `evt_refund_${sessionId}`,
      object: "event",
      type: "charge.refunded",
      created: NOW_MS / 1000,
      data: {
        object: {
          id: `ch_${sessionId}`,
          object: "charge",
          amount: 19900,
          amount_refunded: 19900,
          refunded: true,
          currency: "usd",
          payment_intent: `pi_${sessionId}`,
          refunds: { data: [{ created: NOW_MS / 1000, reason: "requested_by_customer" }] },
        },
      },
    } as unknown as Stripe.Event;
  }

  const sendEmail = async () => ({ ok: true as const });

  it("sessions the route creates mint exactly like Payment Link sessions and count against the cap", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const stripe = fakeStripe();

    for (const id of ["cs_route_a", "cs_route_b"]) {
      const res = await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(stripe));
      expect(res.status).toBe(303);
      await handleCheckoutCompleted(completedEvent(id), env, ctx, { sendEmail });
      expect(JSON.parse(store.get(sessionRecordKey(id))!)).toMatchObject({ kind: "lifetime" });
    }

    expect(stripe.creates()).toHaveLength(2);
    const sold = await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(stripe));
    expect(sold.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    expect(stripe.creates()).toHaveLength(2);
  });

  it("sold out at the cap → full refund → the route creates a session again", async () => {
    const { kv } = makeKv();
    const env = makeEnv(kv);
    const cache = makeCache();
    await handleCheckoutCompleted(completedEvent("cs_kept"), env, ctx, { sendEmail });
    await handleCheckoutCompleted(completedEvent("cs_refunded"), env, ctx, { sendEmail });

    // Sold out: no session, no Stripe call.
    const atCap = fakeStripe();
    const blocked = await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(atCap, { cache }));
    expect(blocked.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    expect(atCap.fetchMock).not.toHaveBeenCalled();
    const countAtCap = await handleFoundingCount(
      new Request(foundingCountCacheKey(env.APP_ORIGIN).url),
      env,
      ctx,
      { cache },
    );
    expect(await countAtCap.json()).toEqual({ status: "sold_out" });

    // Full refund of one Founding session. Stripe still counts that session
    // against the old Payment Link's limit; our count returns the seat.
    const refundStripe = fakeStripe({
      sessionsForPaymentIntent: [{ id: "cs_refunded", object: "checkout.session", mode: "payment" }],
    });
    await handleChargeRefunded(fullRefundEvent("cs_refunded"), env, ctx, {
      getStripe: sdkOver(refundStripe),
      cache,
    });

    const countAfter = await handleFoundingCount(
      new Request(foundingCountCacheKey(env.APP_ORIGIN).url),
      env,
      ctx,
      { cache },
    );
    expect(await countAfter.json()).toEqual({ status: "some_left" });

    const reopened = fakeStripe();
    const res = await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(reopened, { cache }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(reopened.creates()).toHaveLength(1);
  });

  it("a partial refund keeps the seat sold: the route still creates nothing", async () => {
    const { kv } = makeKv();
    const env = makeEnv(kv, { FOUNDING_CAP: "1" });
    await handleCheckoutCompleted(completedEvent("cs_partial"), env, ctx, { sendEmail });
    const partial = fullRefundEvent("cs_partial");
    Object.assign(partial.data.object, { amount_refunded: 5000, refunded: false });
    const refundStripe = fakeStripe();
    await handleChargeRefunded(partial, env, ctx, {
      getStripe: sdkOver(refundStripe),
      cache: makeCache(),
    });

    const stripe = fakeStripe();
    await handleFoundingCheckout(checkoutRequest(), env, ctx, deps(stripe));

    expect(stripe.fetchMock).not.toHaveBeenCalled();
  });
});

describe("router wiring", () => {
  it("routes GET /api/stripe/founding-checkout to the checkout handler", async () => {
    const { kv, store } = makeKv();
    seedMinted(store, "cs_1", "cs_2");
    // Sold out, so the real handler answers without Stripe. Its default cache
    // seam (caches.default) is Workers-only and throws in Node; the purge is
    // best-effort, so the redirect still comes back.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await handleRequest(checkoutRequest(), makeEnv(kv), ctx);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://soundbuddy.example/#pricing");
    warn.mockRestore();
  });

  it("rejects POST with 405", async () => {
    const { kv } = makeKv();
    const res = await handleRequest(
      new Request(`https://soundbuddy.example${FOUNDING_CHECKOUT_PATH}`, { method: "POST" }),
      makeEnv(kv),
      ctx,
    );
    expect(res.status).toBe(405);
  });
});
