import { describe, expect, it } from "vitest";
import {
  REVOCATION_PREFIX,
  isFullRefund,
  isLifetimeKeyRevoked,
  isSessionRevoked,
  listRevokedSessionIds,
  recordRevocation,
  revocationRecordKey,
  revokedEmailKey,
  revokedKeyHashKey,
  type RevocationRecord,
} from "./revocation";
import { sha256Hex } from "./license-sign";

/** In-memory KV double: get/put plus a paging list({ prefix, cursor }). */
function makeKv(pageSize = 1000): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => (store.has(key) ? store.get(key)! : null),
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
      const matching = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number.parseInt(cursor, 10) : 0;
      const page = matching.slice(start, start + pageSize);
      const next = start + page.length;
      const list_complete = next >= matching.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete,
        ...(list_complete ? {} : { cursor: String(next) }),
      };
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

const RECORD: RevocationRecord = {
  sessionId: "cs_refunded",
  chargeId: "ch_1",
  paymentIntentId: "pi_1",
  reason: "refund",
  amount: 19900,
  amountRefunded: 19900,
  currency: "usd",
  revokedAt: "2026-11-30T00:00:00.000Z",
};

describe("isFullRefund", () => {
  it("is true when Stripe marks the charge fully refunded", () => {
    expect(isFullRefund({ refunded: true, amount: 19900, amount_refunded: 19900 })).toBe(true);
  });

  it("is true when the refunded amount reaches the charge amount even if `refunded` is absent", () => {
    expect(isFullRefund({ amount: 19900, amount_refunded: 19900 })).toBe(true);
  });

  it("is false for a partial refund", () => {
    expect(isFullRefund({ refunded: false, amount: 19900, amount_refunded: 5000 })).toBe(false);
  });

  it("is false when the amounts are missing", () => {
    expect(isFullRefund({ refunded: null, amount: null, amount_refunded: null })).toBe(false);
    expect(isFullRefund({ amount: 19900, amount_refunded: null })).toBe(false);
  });

  it("is false for a zero-amount charge with nothing refunded", () => {
    expect(isFullRefund({ amount: 0, amount_refunded: 0 })).toBe(false);
  });
});

describe("recordRevocation", () => {
  it("writes the session record plus key-hash and email-hash indexes", async () => {
    const { kv, store } = makeKv();
    const emailHash = await sha256Hex("buyer@example.test");

    await recordRevocation(kv, { ...RECORD, keyHash: "abc", emailHash });

    expect(JSON.parse(store.get(revocationRecordKey("cs_refunded"))!)).toMatchObject({
      sessionId: "cs_refunded",
      keyHash: "abc",
      emailHash,
    });
    expect(store.get(revokedKeyHashKey("abc"))).toBe("cs_refunded");
    expect(store.get(revokedEmailKey(emailHash))).toBe("cs_refunded");
  });

  it("writes only the session record when no key hash or email hash is known", async () => {
    const { kv, store } = makeKv();

    await recordRevocation(kv, RECORD);

    expect([...store.keys()]).toEqual([revocationRecordKey("cs_refunded")]);
    for (const value of store.values()) expect(value).not.toContain("SB1.");
  });
});

describe("isSessionRevoked", () => {
  it("is true only for a recorded session", async () => {
    const { kv } = makeKv();
    await recordRevocation(kv, RECORD);

    expect(await isSessionRevoked(kv, "cs_refunded")).toBe(true);
    expect(await isSessionRevoked(kv, "cs_other")).toBe(false);
  });
});

describe("listRevokedSessionIds", () => {
  it("returns every revoked session id across list() pages, ignoring the index keys", async () => {
    const { kv } = makeKv(2);
    for (const id of ["cs_a", "cs_b", "cs_c"]) {
      await recordRevocation(kv, { ...RECORD, sessionId: id, keyHash: `h_${id}` });
    }

    const ids = await listRevokedSessionIds(kv);

    expect(ids).toEqual(new Set(["cs_a", "cs_b", "cs_c"]));
    expect(REVOCATION_PREFIX).toBe("revoked:sess:");
  });
});

describe("isLifetimeKeyRevoked", () => {
  it("keys with a `sid` claim are revoked exactly when their session is", async () => {
    const { kv } = makeKv();
    await recordRevocation(kv, RECORD);

    expect(await isLifetimeKeyRevoked(kv, "SB1.x.y", { sid: "cs_refunded" })).toBe(true);
    expect(await isLifetimeKeyRevoked(kv, "SB1.x.y", { sid: "cs_kept" })).toBe(false);
  });

  it("a key with a `sid` claim ignores the legacy email index", async () => {
    const { kv } = makeKv();
    const emailHash = await sha256Hex("buyer@example.test");
    await recordRevocation(kv, { ...RECORD, emailHash });

    expect(
      await isLifetimeKeyRevoked(kv, "SB1.x.y", { sid: "cs_second_purchase", email: "buyer@example.test" }),
    ).toBe(false);
  });

  it("a legacy key (no `sid`) is revoked by its webhook-minted key hash", async () => {
    const { kv } = makeKv();
    const legacyKey = "SB1.legacy.key";
    await recordRevocation(kv, { ...RECORD, keyHash: await sha256Hex(legacyKey) });

    expect(await isLifetimeKeyRevoked(kv, legacyKey, {})).toBe(true);
    expect(await isLifetimeKeyRevoked(kv, "SB1.other.key", {})).toBe(false);
  });

  it("a legacy key (no `sid`) falls back to its email, case-insensitively", async () => {
    const { kv } = makeKv();
    await recordRevocation(kv, { ...RECORD, emailHash: await sha256Hex("buyer@example.test") });

    expect(await isLifetimeKeyRevoked(kv, "SB1.a.b", { email: "Buyer@Example.test" })).toBe(true);
    expect(await isLifetimeKeyRevoked(kv, "SB1.a.b", { email: "someone@example.test" })).toBe(false);
  });
});
