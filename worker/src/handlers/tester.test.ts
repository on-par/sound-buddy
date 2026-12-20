import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  handleTesterGrants,
  handleTesterIssue,
  handleTesterRevoke,
  isTesterAdminAuthorized,
  digestsEqual,
  type TesterDeps,
} from "./tester";
import worker, { type Env } from "../index";
import { importVerifyKey, sha256Hex, verifyLicenseKey, verifySignedPayload } from "../license-sign";

// --- helpers -----------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-04T16:00:00.000Z");

/** Map-backed KV double honoring put metadata and prefix/cursor list. */
function makeKv(failing = false) {
  const store = new Map<string, { value: string; metadata?: unknown }>();
  const boom = async () => {
    throw new Error("kv down");
  };
  const kv = {
    get: vi.fn(failing ? boom : async (key: string) => store.get(key)?.value ?? null),
    put: vi.fn(async (key: string, value: string, opts?: { metadata?: unknown }) => {
      store.set(key, { value, ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}) });
    }),
    list: vi.fn(
      failing
        ? boom
        : async (opts?: { prefix?: string }) => {
            const prefix = opts?.prefix ?? "";
            const keys = [...store.keys()]
              .filter((k) => k.startsWith(prefix))
              .sort()
              .map((name) => ({ name, metadata: store.get(name)?.metadata }));
            return { keys, list_complete: true };
          },
    ),
  };
  return { kv: kv as unknown as KVNamespace, store };
}

/** Throwaway keypair and admin token generated inside the test only. */
function throwaway() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    pkcs8Pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    spkiPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    token: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  };
}

function makeEnv(kv: KVNamespace, overrides: Partial<Env> = {}): Env {
  return {
    LICENSE_KV: kv,
    EVENTS_KV: {} as KVNamespace,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: "10",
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
  };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`https://api.example.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function get(path: string, token?: string): Request {
  return new Request(`https://api.example.test${path}`, {
    headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
  });
}

const issueBody = (overrides: Record<string, unknown> = {}) => ({
  email: "tester@example.test",
  type: "tester",
  issuer: "patrick",
  reason: "beta feedback",
  ...overrides,
});

async function setup() {
  const { kv, store } = makeKv();
  const keys = throwaway();
  const env = makeEnv(kv, {
    TESTER_ADMIN_TOKEN: keys.token,
    LICENSE_SIGNING_PRIVATE_KEY: keys.pkcs8Pem,
    LICENSE_PUBLIC_KEY: keys.spkiPem,
  });
  let clock = T0;
  const deps: TesterDeps = { now: () => clock };
  return {
    kv,
    store,
    env,
    keys,
    deps,
    setNow: (d: Date) => {
      clock = d;
    },
  };
}

// --- auth --------------------------------------------------------------------

describe("digestsEqual — constant-time digest compare (review #5)", () => {
  const a = "ab".repeat(32);
  it("is true for identical digests", () => {
    expect(digestsEqual(a, `${a}`)).toBe(true);
  });
  it("is false when any character differs, including the last", () => {
    expect(digestsEqual(a, `${a.slice(0, -1)}c`)).toBe(false);
    expect(digestsEqual(a, `c${a.slice(1)}`)).toBe(false);
  });
  it("is false for different lengths", () => {
    expect(digestsEqual(a, a.slice(1))).toBe(false);
    expect(digestsEqual("", a)).toBe(false);
  });
});

describe("isTesterAdminAuthorized — TESTER_ADMIN_TOKEN bearer gate", () => {
  it("is false when the secret is unset, even with a header", async () => {
    const { kv } = makeKv();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isTesterAdminAuthorized(get("/x", "anything"), makeEnv(kv))).toBe(false);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
  it("is false with no Authorization header", async () => {
    const t = await setup();
    expect(await isTesterAdminAuthorized(get("/x"), t.env)).toBe(false);
  });
  it("is false with a non-Bearer scheme", async () => {
    const t = await setup();
    const r = new Request("https://x.test/", { headers: { authorization: `Basic ${t.keys.token}` } });
    expect(await isTesterAdminAuthorized(r, t.env)).toBe(false);
  });
  it("is false with a wrong token", async () => {
    const t = await setup();
    expect(await isTesterAdminAuthorized(get("/x", "wrong"), t.env)).toBe(false);
  });
  it("is true with the right token", async () => {
    const t = await setup();
    expect(await isTesterAdminAuthorized(get("/x", t.keys.token), t.env)).toBe(true);
  });
});

describe("every tester route returns 401 without valid auth, and writes nothing", () => {
  const cases: [string, (env: Env, token?: string) => Promise<Response>][] = [
    ["issue", (env, token) => handleTesterIssue(post("/api/tester/issue", issueBody(), token), env, ctx)],
    [
      "revoke",
      (env, token) =>
        handleTesterRevoke(post("/api/tester/revoke", { jti: "j", issuer: "p", reason: "r" }, token), env, ctx),
    ],
    ["grants", (env, token) => handleTesterGrants(get("/api/tester/grants", token), env, ctx)],
  ];

  it.each(cases)("%s: secret unset", async (_name, call) => {
    const t = await setup();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call({ ...t.env, TESTER_ADMIN_TOKEN: undefined }, t.keys.token);
    errSpy.mockRestore();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(t.store.size).toBe(0);
  });
  it.each(cases)("%s: missing header", async (_name, call) => {
    const t = await setup();
    expect((await call(t.env)).status).toBe(401);
    expect(t.store.size).toBe(0);
  });
  it.each(cases)("%s: wrong token", async (_name, call) => {
    const t = await setup();
    expect((await call(t.env, "not-the-token")).status).toBe(401);
    expect(t.store.size).toBe(0);
  });
});

// --- issue -------------------------------------------------------------------

describe("POST /api/tester/issue", () => {
  it("201: returns the key once with expiresAt, jti and status; no-store", async () => {
    const t = await setup();
    const res = await handleTesterIssue(post("/api/tester/issue", issueBody(), t.keys.token), t.env, ctx, t.deps);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown> & { grant: { jti: string } };
    expect(body).toMatchObject({
      status: "active",
      path: "new",
      expiresAt: new Date(T0.getTime() + 30 * DAY_MS).toISOString(),
    });
    expect(body.jti).toBe(body.grant.jti);
    const verifyKey = await importVerifyKey(t.keys.spkiPem);
    expect(await verifyLicenseKey(body.key as string, verifyKey, T0)).toMatchObject({
      status: "valid",
      kind: "subscription",
    });
  });

  it("uses the injected jti seam", async () => {
    const t = await setup();
    const res = await handleTesterIssue(post("/api/tester/issue", issueBody(), t.keys.token), t.env, ctx, {
      ...t.deps,
      newJti: () => "jti-from-seam",
    });
    expect(((await res.json()) as { jti: string }).jti).toBe("jti-from-seam");
    expect(t.store.has("tester:grant:jti-from-seam")).toBe(true);
  });

  it("400 on invalid JSON", async () => {
    const t = await setup();
    const res = await handleTesterIssue(post("/api/tester/issue", "{nope", t.keys.token), t.env, ctx, t.deps);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_json" });
  });

  it("413 on an oversized body", async () => {
    const t = await setup();
    const res = await handleTesterIssue(
      post("/api/tester/issue", issueBody({ reason: "x".repeat(20_000) }), t.keys.token),
      t.env,
      ctx,
      t.deps,
    );
    expect(res.status).toBe(413);
  });

  it("400 naming the field when Replace is sent without a reason", async () => {
    const t = await setup();
    await handleTesterIssue(post("/api/tester/issue", issueBody(), t.keys.token), t.env, ctx, t.deps);
    const res = await handleTesterIssue(
      post("/api/tester/issue", issueBody({ replace: true, reason: "" }), t.keys.token),
      t.env,
      ctx,
      t.deps,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_field", field: "reason" });
  });

  it("400 for a non-object body without a field name", async () => {
    const t = await setup();
    const res = await handleTesterIssue(post("/api/tester/issue", [], t.keys.token), t.env, ctx, t.deps);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_body" });
  });

  it("400 unsupported_type for comp (seam only in this slice)", async () => {
    const t = await setup();
    const res = await handleTesterIssue(
      post("/api/tester/issue", issueBody({ type: "comp" }), t.keys.token),
      t.env,
      ctx,
      t.deps,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unsupported_type", type: "comp" });
  });

  it("409 active_grant_exists offers Replace; 409 confirmation_required after revoke; 409 cap_reached", async () => {
    const t = await setup();
    const call = (b: Record<string, unknown>) =>
      handleTesterIssue(post("/api/tester/issue", issueBody(b), t.keys.token), t.env, ctx, t.deps);

    const first = (await (await call({})).json()) as { jti: string };
    const dup = await call({});
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ error: "active_grant_exists", canReplace: true, grant: { status: "active" } });

    await handleTesterRevoke(
      post("/api/tester/revoke", { jti: first.jti, issuer: "patrick", reason: "r" }, t.keys.token),
      t.env,
      ctx,
      t.deps,
    );
    const needsConfirm = await call({});
    expect(needsConfirm.status).toBe(409);
    expect(await needsConfirm.json()).toMatchObject({ error: "confirmation_required", grant: { status: "revoked" } });

    for (let n = 1; n <= 15; n++) expect((await call({ email: `t${n}@example.test` })).status).toBe(201);
    const full = await call({ email: "t16@example.test" });
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ error: "cap_reached", outstanding: 15, cap: 15 });
  });

  it("500 signing_unavailable when the signing key is not configured", async () => {
    const t = await setup();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleTesterIssue(
      post("/api/tester/issue", issueBody(), t.keys.token),
      { ...t.env, LICENSE_SIGNING_PRIVATE_KEY: "" },
      ctx,
      t.deps,
    );
    errSpy.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "signing_unavailable" });
    expect(t.store.size).toBe(0);
  });

  it("500 server_error when KV fails", async () => {
    const t = await setup();
    const { kv } = makeKv(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleTesterIssue(
      post("/api/tester/issue", issueBody(), t.keys.token),
      { ...t.env, LICENSE_KV: kv },
      ctx,
      t.deps,
    );
    errSpy.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "server_error" });
  });
});

// --- revoke ------------------------------------------------------------------

describe("POST /api/tester/revoke", () => {
  it("200 revoked, then 409 already_revoked; 404 for an unknown jti", async () => {
    const t = await setup();
    const issued = (await (
      await handleTesterIssue(post("/api/tester/issue", issueBody(), t.keys.token), t.env, ctx, t.deps)
    ).json()) as { jti: string };
    const revoke = (jti: string) =>
      handleTesterRevoke(
        post("/api/tester/revoke", { jti, issuer: "patrick", reason: "left" }, t.keys.token),
        t.env,
        ctx,
        t.deps,
      );

    const ok = await revoke(issued.jti);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      status: "revoked",
      grant: { jti: issued.jti, revoked: { revokedBy: "patrick", reason: "left", revokedAt: T0.toISOString() } },
    });
    const again = await revoke(issued.jti);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "already_revoked" });
    expect((await revoke("missing")).status).toBe(404);
  });

  it("400 on invalid JSON, invalid fields, and oversized bodies", async () => {
    const t = await setup();
    const call = (body: unknown) =>
      handleTesterRevoke(post("/api/tester/revoke", body, t.keys.token), t.env, ctx, t.deps);
    expect((await call("{")).status).toBe(400);
    const missingReason = await call({ jti: "j", issuer: "p" });
    expect(missingReason.status).toBe(400);
    expect(await missingReason.json()).toEqual({ error: "invalid_field", field: "reason" });
    expect((await call({ jti: "j", issuer: "p", reason: "x".repeat(20_000) })).status).toBe(413);
  });

  it("500 server_error when KV fails", async () => {
    const t = await setup();
    const { kv } = makeKv(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleTesterRevoke(
      post("/api/tester/revoke", { jti: "j", issuer: "p", reason: "r" }, t.keys.token),
      { ...t.env, LICENSE_KV: kv },
      ctx,
      t.deps,
    );
    errSpy.mockRestore();
    expect(res.status).toBe(500);
  });
});

// --- grants ------------------------------------------------------------------

describe("GET /api/tester/grants", () => {
  it("lists hashed grants, optionally filtered by emailHash, with no key or plaintext email", async () => {
    const t = await setup();
    for (const email of ["a@example.test", "b@example.test"]) {
      await handleTesterIssue(post("/api/tester/issue", issueBody({ email }), t.keys.token), t.env, ctx, t.deps);
    }
    const all = await handleTesterGrants(get("/api/tester/grants", t.keys.token), t.env, ctx, t.deps);
    expect(all.status).toBe(200);
    expect(all.headers.get("cache-control")).toBe("no-store");
    const allBody = (await all.json()) as { grants: unknown[]; outstanding: number; cap: number };
    expect(allBody).toMatchObject({ outstanding: 2, cap: 15, truncated: false });
    expect(allBody.grants).toHaveLength(2);
    expect(JSON.stringify(allBody)).not.toMatch(/SB1\.|@example\.test/);

    const hashA = await sha256Hex("a@example.test");
    const url = `/api/tester/grants?emailHash=${hashA}`;
    expect(url).not.toContain("@");
    const one = await handleTesterGrants(get(url, t.keys.token), t.env, ctx, t.deps);
    expect(one.status).toBe(200);
    const oneBody = (await one.json()) as { grants: { emailHash: string }[] };
    expect(oneBody.grants.map((g) => g.emailHash)).toEqual([hashA]);
  });

  it("an emailHash with no grants returns an empty list, not an error", async () => {
    const t = await setup();
    const res = await handleTesterGrants(
      get(`/api/tester/grants?emailHash=${"0".repeat(64)}`, t.keys.token),
      t.env,
      ctx,
      t.deps,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { grants: unknown[] }).grants).toEqual([]);
  });

  it("refuses the removed ?email= filter with 400 and never echoes or logs the address", async () => {
    const t = await setup();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await handleTesterGrants(
        get(`/api/tester/grants?email=${encodeURIComponent("a@example.test")}`, t.keys.token),
        t.env,
        ctx,
        t.deps,
      );
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "unknown_field", field: "email" });
      expect(text).not.toContain("example.test");
      const logged = JSON.stringify([...errSpy.mock.calls, ...logSpy.mock.calls, ...warnSpy.mock.calls]);
      expect(logged).not.toContain("example.test");
      expect(t.kv.list).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("refuses a malformed emailHash with 400 before touching KV", async () => {
    const t = await setup();
    const res = await handleTesterGrants(get("/api/tester/grants?emailHash=nothex", t.keys.token), t.env, ctx, t.deps);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_field", field: "emailHash" });
    expect(t.kv.list).not.toHaveBeenCalled();
  });

  it("authorizes before validating the query", async () => {
    const t = await setup();
    const res = await handleTesterGrants(get("/api/tester/grants?email=x", "wrong"), t.env, ctx, t.deps);
    expect(res.status).toBe(401);
  });

  it("500 server_error when KV fails", async () => {
    const t = await setup();
    const { kv } = makeKv(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleTesterGrants(get("/api/tester/grants", t.keys.token), { ...t.env, LICENSE_KV: kv }, ctx);
    errSpy.mockRestore();
    expect(res.status).toBe(500);
  });
});

// --- end-to-end scenario through the Worker's real fetch entrypoint -----------

describe("scenario: tester grants end to end via worker.fetch (in-memory KV, throwaway keypair)", () => {
  it("walks new, day-30 boundary, expired renewal, active/replace, revoked reissue, and the cap of 15", async () => {
    const realNow = Date.now;
    const t = await setup();
    let clock = T0.getTime();
    // The Worker entrypoint takes no deps, so the scenario drives its clock
    // through Date.now (Date() without args reads it).
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (ms: number) => {
      clock = ms;
      vi.setSystemTime(ms);
    };
    at(clock);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const log: string[] = [];
    const verifyKey = await importVerifyKey(t.keys.spkiPem);

    const call = async (req: Request) => worker.fetch(req, t.env, ctx);
    const issue = async (b: Record<string, unknown>) => {
      const res = await call(post("/api/tester/issue", issueBody(b), t.keys.token));
      return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- test-only JSON probe
    };
    const foundingCount = async () => {
      const res = await call(get("/api/stripe/founding-count"));
      return res.json();
    };
    const iso = () => new Date(clock).toISOString();

    try {
      // founding-count reads caches.default; give it a no-op cache for this run.
      vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
      const foundingBefore = await foundingCount();

      // Path 1: new
      const first = await issue({});
      expect(first.status).toBe(201);
      const firstPayload = (await verifySignedPayload(first.body.key, verifyKey)) as unknown as Record<string, unknown>;
      expect(firstPayload).toMatchObject({ kind: "subscription", typ: "tester" });
      expect(firstPayload).not.toHaveProperty("sub");
      expect(Date.parse(first.body.expiresAt) - Date.parse(first.body.grant.issuedAt)).toBe(30 * DAY_MS);
      log.push(`${iso()} issue new            -> ${first.status} ${first.body.path} jti=${first.body.jti.slice(0, 8)} expiresAt=${first.body.expiresAt} (CT ${first.body.grant.expiresAtCentral})`);

      // Day-30 boundary: still active 1 ms before, expired exactly at expiresAt.
      const expiresMs = Date.parse(first.body.expiresAt);
      at(expiresMs - 1);
      const justBefore = await issue({});
      expect(justBefore.status).toBe(409);
      expect(justBefore.body.error).toBe("active_grant_exists");
      log.push(`${iso()} issue at expiry-1ms  -> ${justBefore.status} ${justBefore.body.error} (status=${justBefore.body.grant.status})`);

      // Path 2: expired -> fresh jti linked by prevJti, at exactly expiresAt.
      at(expiresMs);
      const oldRecord = t.store.get(`tester:grant:${first.body.jti}`)!.value;
      const renewed = await issue({ email: "  TESTER@Example.test " });
      expect(renewed.status).toBe(201);
      expect(renewed.body.path).toBe("renewed");
      expect(renewed.body.jti).not.toBe(first.body.jti);
      expect(renewed.body.grant.prevJti).toBe(first.body.jti);
      expect(t.store.get(`tester:grant:${first.body.jti}`)!.value).toBe(oldRecord);
      log.push(`${iso()} issue at expiresAt   -> ${renewed.status} ${renewed.body.path} jti=${renewed.body.jti.slice(0, 8)} prevJti=${renewed.body.grant.prevJti.slice(0, 8)} (old record untouched)`);

      // Path 3: active -> refused, Replace without reason refused, Replace with reason works.
      at(expiresMs + 2 * DAY_MS);
      const active = await issue({});
      expect(active.body.error).toBe("active_grant_exists");
      const noReason = await issue({ replace: true, reason: "" });
      expect(noReason.status).toBe(400);
      const replaced = await issue({ replace: true, reason: "lost key" });
      expect(replaced.status).toBe(201);
      expect(replaced.body.path).toBe("replaced");
      expect(replaced.body.grant.prevJti).toBe(renewed.body.jti);
      expect(t.store.has(`tester:revoked:${renewed.body.jti}`)).toBe(true);
      log.push(`${iso()} issue (active)       -> ${active.status} ${active.body.error} canReplace=${active.body.canReplace}`);
      log.push(`${iso()} replace, no reason   -> ${noReason.status} ${noReason.body.error} field=${noReason.body.field}`);
      log.push(`${iso()} replace with reason  -> ${replaced.status} ${replaced.body.path} jti=${replaced.body.jti.slice(0, 8)} prevJti=${replaced.body.grant.prevJti.slice(0, 8)} (old revoked)`);

      // Path 4: revoked -> confirmation + reason required.
      const revokeRes = await call(
        post("/api/tester/revoke", { jti: replaced.body.jti, issuer: "patrick", reason: "abuse" }, t.keys.token),
      );
      expect(revokeRes.status).toBe(200);
      const noConfirm = await issue({});
      expect(noConfirm.body.error).toBe("confirmation_required");
      const confirmed = await issue({ confirm: "tester@example.test", reason: "second chance" });
      expect(confirmed.status).toBe(201);
      expect(confirmed.body.path).toBe("reissued");
      log.push(`${iso()} revoke               -> ${revokeRes.status} revoked`);
      log.push(`${iso()} issue, no confirm    -> ${noConfirm.status} ${noConfirm.body.error}`);
      log.push(`${iso()} issue with confirm   -> ${confirmed.status} ${confirmed.body.path} prevJti=${confirmed.body.grant.prevJti.slice(0, 8)}`);

      // Cap: 1 outstanding so far; fill to 15, 16th refused, a revoke frees a slot.
      for (let n = 2; n <= 15; n++) expect((await issue({ email: `t${n}@example.test` })).status).toBe(201);
      const sixteenth = await issue({ email: "t16@example.test" });
      expect(sixteenth.body).toEqual({ error: "cap_reached", outstanding: 15, cap: 15 });
      log.push(`${iso()} issue #2..#15        -> 201 x14`);
      log.push(`${iso()} issue #16            -> ${sixteenth.status} ${sixteenth.body.error} outstanding=${sixteenth.body.outstanding}/${sixteenth.body.cap}`);
      await call(post("/api/tester/revoke", { jti: confirmed.body.jti, issuer: "patrick", reason: "done" }, t.keys.token));
      const afterFree = await issue({ email: "t16@example.test" });
      expect(afterFree.status).toBe(201);
      log.push(`${iso()} revoke one, #16      -> ${afterFree.status} ${afterFree.body.path}`);

      // Expiry frees slots too: at day 30 of the batch, all of it is expired.
      at(Date.parse(afterFree.body.expiresAt));
      const afterExpiry = await issue({ email: "t17@example.test" });
      expect(afterExpiry.status).toBe(201);
      log.push(`${iso()} all expired, #17     -> ${afterExpiry.status} ${afterExpiry.body.path}`);

      const grantsRes = await call(get("/api/tester/grants", t.keys.token));
      const grants = (await grantsRes.json()) as { grants: unknown[]; outstanding: number };
      log.push(`${iso()} GET grants           -> ${grantsRes.status} grants=${grants.grants.length} outstanding=${grants.outstanding}`);

      // Isolation from Stripe and Founding.
      const foundingAfter = await foundingCount();
      expect(foundingAfter).toEqual(foundingBefore);
      expect(fetchSpy).not.toHaveBeenCalled();
      const names = [...t.store.keys()];
      expect(names.some((k) => k.startsWith("sess:") || k.startsWith("sub:"))).toBe(false);
      expect(names.every((k) => k.startsWith("tester:"))).toBe(true);
      const dump = JSON.stringify([...t.store.entries()]);
      expect(dump).not.toContain("SB1.");
      expect(dump.toLowerCase()).not.toContain("@example.test");
      log.push(`founding-count before=${JSON.stringify(foundingBefore)} after=${JSON.stringify(foundingAfter)}`);
      log.push(`fetch calls=${fetchSpy.mock.calls.length}; KV rows=${names.length}, all under tester:; sess:/sub: rows=0; "SB1." in KV=no; plaintext email in KV=no`);

      if (process.env.TESTER_SCENARIO_LOG) console.log(["", ...log].join("\n"));
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      expect(Date.now).toBe(realNow);
    }
  });
});

// --- slice 2: refresh + revocation end to end through worker.fetch ------------

describe("scenario: tester refresh and revocation via worker.fetch (in-memory KV, throwaway keypair and token)", () => {
  it("issue → refresh 200, revoke → 403, replace → old 403 / new 200, expiresAt → expired with no mint, grants by emailHash", async () => {
    const realNow = Date.now;
    const t = await setup();
    let clock = T0.getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (ms: number) => {
      clock = ms;
      vi.setSystemTime(ms);
    };
    at(clock);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const log: string[] = [];
    const iso = () => new Date(clock).toISOString();
    const call = (req: Request) => worker.fetch(req, t.env, ctx);
    type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- test-only JSON probe
    const issue = async (b: Record<string, unknown>) => {
      const res = await call(post("/api/tester/issue", issueBody(b), t.keys.token));
      return { status: res.status, body: (await res.json()) as Json };
    };
    const refresh = async (key: string) => {
      const res = await call(post("/api/license/refresh", { key }));
      return { status: res.status, body: (await res.json()) as Json };
    };
    const show = (r: { status: number; body: Json }) => `${r.status} ${JSON.stringify(r.body)}`;

    try {
      // Issue and refresh while entitled.
      const first = await issue({});
      expect(first.status).toBe(201);
      const r1 = await refresh(first.body.key);
      expect(r1).toEqual({ status: 200, body: { status: "tester" } });
      log.push(`${iso()} issue                 -> ${first.status} ${first.body.path} jti=${first.body.jti.slice(0, 8)}`);
      log.push(`${iso()} refresh(key1)         -> ${show(r1)}`);

      // Revoke, then refresh the same key.
      const revoke = await call(
        post("/api/tester/revoke", { jti: first.body.jti, issuer: "patrick", reason: "test revoke" }, t.keys.token),
      );
      expect(revoke.status).toBe(200);
      const r2 = await refresh(first.body.key);
      expect(r2).toEqual({ status: 403, body: { error: "revoked" } });
      log.push(`${iso()} revoke(key1)          -> ${revoke.status}`);
      log.push(`${iso()} refresh(key1)         -> ${show(r2)}`);

      // Reissue (typed confirmation), then Replace: the old jti dies, the new one lives.
      const second = await issue({ confirm: "tester@example.test", reason: "second chance" });
      expect(second.body.path).toBe("reissued");
      const replaced = await issue({ replace: true, reason: "lost key" });
      expect(replaced.body.path).toBe("replaced");
      const rOld = await refresh(second.body.key);
      const rNew = await refresh(replaced.body.key);
      expect(rOld).toEqual({ status: 403, body: { error: "revoked" } });
      expect(rNew).toEqual({ status: 200, body: { status: "tester" } });
      log.push(`${iso()} reissue               -> ${second.status} ${second.body.path} jti=${second.body.jti.slice(0, 8)}`);
      log.push(`${iso()} replace               -> ${replaced.status} ${replaced.body.path} jti=${replaced.body.jti.slice(0, 8)} prevJti=${replaced.body.grant.prevJti.slice(0, 8)}`);
      log.push(`${iso()} refresh(old, replaced) -> ${show(rOld)}`);
      log.push(`${iso()} refresh(new)          -> ${show(rNew)}`);

      // Day-30 hard stop on the replacement: entitled 1 ms before, expired at, never minted.
      const expiresMs = Date.parse(replaced.body.expiresAt);
      at(expiresMs - 1);
      const rBefore = await refresh(replaced.body.key);
      expect(rBefore).toEqual({ status: 200, body: { status: "tester" } });
      log.push(`${iso()} refresh(new) at -1ms  -> ${show(rBefore)}`);
      at(expiresMs);
      const rowsBefore = JSON.stringify([...t.store.entries()]);
      const rAt = await refresh(replaced.body.key);
      expect(rAt).toEqual({ status: 403, body: { error: "expired" } });
      expect(rAt.body).not.toHaveProperty("key");
      expect(JSON.stringify([...t.store.entries()])).toBe(rowsBefore);
      log.push(`${iso()} refresh(new) at expiry -> ${show(rAt)} (no key in body, KV unchanged)`);

      // Grants by email hash; the plaintext email never goes in a URL.
      const hash = await sha256Hex("tester@example.test");
      const grantsUrl = `/api/tester/grants?emailHash=${hash}`;
      expect(grantsUrl).not.toContain("@");
      const grantsRes = await call(get(grantsUrl, t.keys.token));
      const grants = (await grantsRes.json()) as { grants: { jti: string; status: string }[] };
      expect(grantsRes.status).toBe(200);
      const byJti = Object.fromEntries(grants.grants.map((g) => [g.jti, g.status]));
      expect(byJti).toEqual({
        [first.body.jti]: "revoked",
        [second.body.jti]: "revoked",
        [replaced.body.jti]: "expired",
      });
      const legacy = await call(get(`/api/tester/grants?email=${encodeURIComponent("tester@example.test")}`, t.keys.token));
      expect(legacy.status).toBe(400);
      log.push(`${iso()} GET grants?emailHash=${hash.slice(0, 8)}… -> ${grantsRes.status} statuses=${grants.grants.map((g) => g.status).join(",")}`);
      log.push(`${iso()} GET grants?email=…    -> ${legacy.status} ${JSON.stringify(await legacy.json())}`);

      // Isolation: no Stripe (no outbound fetch at all), no sess:/sub:, hashes only.
      expect(fetchSpy).not.toHaveBeenCalled();
      const names = [...t.store.keys()];
      expect(names.every((k) => k.startsWith("tester:"))).toBe(true);
      const dump = JSON.stringify([...t.store.entries()]);
      expect(dump).not.toContain("SB1.");
      expect(dump.toLowerCase()).not.toContain("@example.test");
      log.push(`fetch (Stripe) calls=${fetchSpy.mock.calls.length}; KV rows=${names.length}, all under tester:; sess:/sub: rows=0; "SB1." in KV=no; plaintext email in KV=no`);

      if (process.env.TESTER_SCENARIO_LOG) console.log(["", ...log].join("\n"));
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
      expect(Date.now).toBe(realNow);
    }
  });
});
