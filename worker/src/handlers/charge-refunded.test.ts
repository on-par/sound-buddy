import { describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import {
  handleChargeRefunded,
  refundRecordKey,
  type ChargeRefundedDeps,
  type RefundRecord,
} from "./charge-refunded";
import { sessionRecordKey, type SessionRecord } from "./checkout-completed";
import { handleFoundingCount } from "./founding-count";
import { eventHandlers, handleStripeWebhook } from "../webhook";
import {
  emailHashOf,
  revocationRecordKey,
  revokedEmailKey,
  revokedKeyHashKey,
  type RevocationRecord,
} from "../revocation";
import type { Env } from "../index";

const WEBHOOK_SECRET = "whsec_test_secret_123";
const signer = new Stripe("sk_test_signer", {
  httpClient: Stripe.createFetchHttpClient(),
});

/** In-memory KV double backed by a Map: get/put plus a single-page list(). */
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

/** In-memory Cache double keyed by URL, with match/put/delete. */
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

/** Stripe double: checkout.sessions.list({ payment_intent }) returns `sessions`. */
function stubStripe(
  sessions: Record<string, unknown>[] | (() => never),
): { getStripe: ChargeRefundedDeps["getStripe"]; list: ReturnType<typeof vi.fn> } {
  const list = vi.fn(async () => {
    if (typeof sessions === "function") return sessions();
    return { data: sessions };
  });
  const getStripe = () => ({ checkout: { sessions: { list } } }) as unknown as Stripe;
  return { getStripe, list };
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
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_SECRET_KEY: "sk_test_unused",
    LICENSE_SIGNING_PRIVATE_KEY: "",
    RESEND_API_KEY: "re_test_unused",
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
  } satisfies Env;
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/**
 * Build a `charge.refunded` event. `purchaseCreated` (the charge's original
 * creation time) is deliberately distinct from `refundCreated` (the refund's
 * own timestamp) and `eventCreated` (webhook emission time), so a test
 * asserting on `refundedAt` proves which field the handler actually used.
 * Pass `refundCreated: null` to omit the field from the refund object
 * entirely (exercises the fallback to `eventCreated`).
 */
function chargeRefundedEvent(
  id: string,
  {
    purchaseCreated = 1_780_000_000,
    refundCreated = 1_790_000_050,
    eventCreated = 1_790_000_100,
  }: {
    purchaseCreated?: number;
    refundCreated?: number | null;
    eventCreated?: number;
  } = {},
): Stripe.Event {
  const refund: Record<string, unknown> = { reason: "requested_by_customer" };
  if (refundCreated !== null) refund.created = refundCreated;

  return {
    id,
    object: "event",
    type: "charge.refunded",
    created: eventCreated,
    data: {
      object: {
        id: "ch_1",
        object: "charge",
        amount: 19900,
        amount_refunded: 19900,
        currency: "usd",
        created: purchaseCreated,
        receipt_email: "a@b.c",
        refunds: { data: [refund] },
      },
    },
  } as unknown as Stripe.Event;
}

function post(body: string, signature: string): Request {
  return new Request("https://sound-buddy-api.test/api/stripe/webhook", {
    method: "POST",
    body,
    headers: { "stripe-signature": signature },
  });
}

/** Assert no KV value leaks a signed key (sign-on-demand invariant). */
function expectNoSignedKeyInKv(store: Map<string, string>): void {
  for (const value of store.values()) {
    expect(value).not.toContain("SB1.");
  }
}

describe("charge.refunded handler (#119)", () => {
  it("Scenario: refund is recorded, key not revoked", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);

    await handleChargeRefunded(chargeRefundedEvent("evt_refund_recorded"), env, ctx);

    expect(store.size).toBe(1);
    expect([...store.keys()]).toEqual([refundRecordKey("ch_1")]);
    const record = JSON.parse(store.get("refund:ch_1")!) as RefundRecord;
    expect(record).toMatchObject({
      followUp: true,
      chargeId: "ch_1",
      amountRefunded: 19900,
      currency: "usd",
      reason: "requested_by_customer",
      email: "a@b.c",
      refundedAt: new Date(1_790_000_050 * 1000).toISOString(),
    });
    expect([...store.keys()].filter((key) => key.startsWith("sub:"))).toHaveLength(0);
    expect([...store.keys()].filter((key) => key.startsWith("sess:"))).toHaveLength(0);
    expectNoSignedKeyInKv(store);
  });

  it("Scenario: refundedAt falls back to the event's created time when the refund object omits one", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);

    await handleChargeRefunded(
      chargeRefundedEvent("evt_refund_no_refund_created", {
        purchaseCreated: 1_780_000_000,
        refundCreated: null,
        eventCreated: 1_790_000_100,
      }),
      env,
      ctx,
    );

    const record = JSON.parse(store.get("refund:ch_1")!) as RefundRecord;
    expect(record.refundedAt).toBe(new Date(1_790_000_100 * 1000).toISOString());
  });

  it("Scenario: duplicate events record once", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const body = JSON.stringify(chargeRefundedEvent("evt_refund_replayed"));
    const signature = signer.webhooks.generateTestHeaderString({
      payload: body,
      secret: WEBHOOK_SECRET,
    });

    const first = await handleStripeWebhook(post(body, signature), env, ctx, {
      handlers: { "charge.refunded": handleChargeRefunded },
    });
    expect(first.status).toBe(200);

    const second = await handleStripeWebhook(post(body, signature), env, ctx, {
      handlers: { "charge.refunded": handleChargeRefunded },
    });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({ duplicate: true });
    expect([...store.keys()].filter((key) => key === "refund:ch_1")).toHaveLength(1);
  });
});

/** A `charge.refunded` event for a Founding charge paid via `pi_founding`. */
function foundingRefundEvent(
  id: string,
  { amountRefunded = 19900, refunded = true }: { amountRefunded?: number; refunded?: boolean } = {},
): Stripe.Event {
  return {
    id,
    object: "event",
    type: "charge.refunded",
    created: 1_790_000_100,
    data: {
      object: {
        id: "ch_founding",
        object: "charge",
        amount: 19900,
        amount_refunded: amountRefunded,
        refunded,
        currency: "usd",
        created: 1_780_000_000,
        payment_intent: "pi_founding",
        receipt_email: "receipt@example.test",
        refunds: { data: [{ reason: "requested_by_customer", created: 1_790_000_050 }] },
      },
    },
  } as unknown as Stripe.Event;
}

const FOUNDING_SESSION = {
  id: "cs_founding",
  mode: "payment",
  payment_status: "paid",
  customer_details: { email: "Buyer@Example.test" },
};

function seedSession(store: Map<string, string>, id: string, record: SessionRecord): void {
  store.set(sessionRecordKey(id), JSON.stringify(record));
}

function foundingCountRequest(): Request {
  return new Request("https://example.test/api/stripe/founding-count");
}

describe("charge.refunded — Founding revocation", () => {
  it("a full refund revokes the Founding session, indexed by key hash and email hash", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    seedSession(store, "cs_founding", {
      latestKeyHash: "webhookkeyhash",
      email: "Buyer@Example.test",
      kind: "lifetime",
    });
    const { getStripe, list } = stubStripe([FOUNDING_SESSION]);

    await handleChargeRefunded(foundingRefundEvent("evt_full"), env, ctx, {
      getStripe,
      cache: makeCache(),
    });

    expect(list).toHaveBeenCalledWith({ payment_intent: "pi_founding", limit: 1 });
    const record = JSON.parse(store.get(revocationRecordKey("cs_founding"))!) as RevocationRecord;
    const emailHash = await emailHashOf("buyer@example.test");
    expect(record).toMatchObject({
      sessionId: "cs_founding",
      chargeId: "ch_founding",
      paymentIntentId: "pi_founding",
      keyHash: "webhookkeyhash",
      emailHash,
      reason: "refund",
      amount: 19900,
      amountRefunded: 19900,
    });
    expect(store.get(revokedKeyHashKey("webhookkeyhash"))).toBe("cs_founding");
    expect(store.get(revokedEmailKey(emailHash))).toBe("cs_founding");
    // The refund follow-up record is still written alongside.
    expect(store.has(refundRecordKey("ch_founding"))).toBe(true);
    expectNoSignedKeyInKv(store);
  });

  it("a full refund returns the seat: founding-count flips sold_out → some_left immediately despite the 60s cache", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv, "2");
    seedSession(store, "cs_founding", { latestKeyHash: "h1", kind: "lifetime" });
    seedSession(store, "cs_other", { latestKeyHash: "h2", kind: "lifetime" });
    const cache = makeCache();

    const before = await handleFoundingCount(foundingCountRequest(), env, ctx, { cache });
    expect(await before.json()).toEqual({ status: "sold_out" });

    const { getStripe } = stubStripe([FOUNDING_SESSION]);
    await handleChargeRefunded(foundingRefundEvent("evt_seat"), env, ctx, { getStripe, cache });

    const after = await handleFoundingCount(foundingCountRequest(), env, ctx, { cache });
    expect(await after.json()).toEqual({ status: "some_left" });
  });

  it("a partial refund neither revokes nor returns the seat", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv, "1");
    seedSession(store, "cs_founding", { latestKeyHash: "h1", kind: "lifetime" });
    const cache = makeCache();
    const { getStripe, list } = stubStripe([FOUNDING_SESSION]);

    const before = await handleFoundingCount(foundingCountRequest(), env, ctx, { cache });
    expect(await before.json()).toEqual({ status: "sold_out" });

    await handleChargeRefunded(
      foundingRefundEvent("evt_partial", { amountRefunded: 5000, refunded: false }),
      env,
      ctx,
      { getStripe, cache },
    );

    expect(list).not.toHaveBeenCalled();
    expect([...store.keys()].some((k) => k.startsWith("revoked:"))).toBe(false);
    cache.store.clear();
    const after = await handleFoundingCount(foundingCountRequest(), env, ctx, { cache });
    expect(await after.json()).toEqual({ status: "sold_out" });
    // The partial refund is still recorded for manual follow-up.
    expect(JSON.parse(store.get(refundRecordKey("ch_founding"))!)).toMatchObject({
      amountRefunded: 5000,
    });
  });

  it("a full refund whose charge has no Checkout Session (e.g. a subscription invoice) revokes nothing", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe, list } = stubStripe([]);

    await handleChargeRefunded(foundingRefundEvent("evt_no_session"), env, ctx, {
      getStripe,
      cache: makeCache(),
    });

    expect(list).toHaveBeenCalledTimes(1);
    expect([...store.keys()].some((k) => k.startsWith("revoked:"))).toBe(false);
  });

  it("a full refund on a subscription-mode session revokes nothing", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe } = stubStripe([{ ...FOUNDING_SESSION, mode: "subscription" }]);

    await handleChargeRefunded(foundingRefundEvent("evt_sub_mode"), env, ctx, {
      getStripe,
      cache: makeCache(),
    });

    expect([...store.keys()].some((k) => k.startsWith("revoked:"))).toBe(false);
  });

  it("a full refund on a charge with no payment_intent skips the Stripe lookup", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe, list } = stubStripe([FOUNDING_SESSION]);

    await handleChargeRefunded(chargeRefundedEvent("evt_no_pi"), env, ctx, {
      getStripe,
      cache: makeCache(),
    });

    expect(list).not.toHaveBeenCalled();
    expect([...store.keys()].some((k) => k.startsWith("revoked:"))).toBe(false);
  });

  it("falls back to the charge email when neither the sess: record nor the session carries one", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe } = stubStripe([{ id: "cs_founding", mode: "payment" }]);

    await handleChargeRefunded(foundingRefundEvent("evt_charge_email"), env, ctx, {
      getStripe,
      cache: makeCache(),
    });

    const record = JSON.parse(store.get(revocationRecordKey("cs_founding"))!) as RevocationRecord;
    expect(record.emailHash).toBe(await emailHashOf("receipt@example.test"));
    expect(record.keyHash).toBeUndefined();
  });

  it.each([
    {
      name: "the session's customer_email",
      session: { id: "cs_founding", mode: "payment", customer_email: "Session@Example.test" },
      receiptEmail: "receipt@example.test",
      expected: "session@example.test",
    },
    {
      name: "no email anywhere (no email hash recorded)",
      session: { id: "cs_founding", mode: "payment" },
      receiptEmail: null,
      expected: undefined,
    },
  ])("email index falls back to $name", async ({ session, receiptEmail, expected }) => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe } = stubStripe([session]);
    const event = foundingRefundEvent("evt_email_chain");
    (event.data.object as unknown as Record<string, unknown>).receipt_email = receiptEmail;

    await handleChargeRefunded(event, env, ctx, { getStripe, cache: makeCache() });

    const record = JSON.parse(store.get(revocationRecordKey("cs_founding"))!) as RevocationRecord;
    expect(record.emailHash).toBe(expected ? await emailHashOf(expected) : undefined);
  });

  it("a Stripe lookup failure propagates so the webhook 500s and Stripe retries", async () => {
    const { kv } = makeKv();
    const env = makeEnv(kv);
    const { getStripe } = stubStripe(() => {
      throw new Error("stripe down");
    });

    await expect(
      handleChargeRefunded(foundingRefundEvent("evt_stripe_down"), env, ctx, {
        getStripe,
        cache: makeCache(),
      }),
    ).rejects.toThrow("stripe down");
  });

  it("a cache purge failure does not fail the revocation", async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    const { getStripe } = stubStripe([FOUNDING_SESSION]);
    const cache = makeCache();
    cache.delete = async () => {
      throw new Error("cache unavailable");
    };

    await handleChargeRefunded(foundingRefundEvent("evt_cache_fail"), env, ctx, { getStripe, cache });

    expect(store.has(revocationRecordKey("cs_founding"))).toBe(true);
  });
});

describe("dispatch wiring (#119)", () => {
  it("registers charge.refunded", () => {
    expect(eventHandlers["charge.refunded"]).toBe(handleChargeRefunded);
  });
});
