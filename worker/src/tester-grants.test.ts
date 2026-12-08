import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  issueKey,
  revokeGrant,
  listGrants,
  grantStatus,
  normalizeEmail,
  toCentralIso,
  validateIssueRequest,
  validateRevokeRequest,
  validateGrantsQuery,
  testerKeyStatus,
  TESTER_POLICY,
  MAX_GRANTS_RETURNED,
  type GrantRecord,
  type IssueDeps,
  type IssueRequest,
  type IssueResult,
  type RevokedRecord,
} from "./tester-grants";
import {
  importSigningKey,
  importVerifyKey,
  sha256Hex,
  verifyLicenseKey,
  verifySignedPayload,
} from "./license-sign";

// --- helpers -----------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-04T16:00:00.000Z");

/** In-memory KV double: Map-backed, honors put metadata and list prefix +
 *  cursor pagination (`pageSize` forces multi-page lists). */
function makeKv(pageSize = Number.POSITIVE_INFINITY) {
  const store = new Map<string, { value: string; metadata?: unknown }>();
  const kv = {
    get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
    put: vi.fn(async (key: string, value: string, opts?: { metadata?: unknown }) => {
      store.set(key, { value, ...(opts?.metadata !== undefined ? { metadata: opts.metadata } : {}) });
    }),
    list: vi.fn(async (opts?: { prefix?: string; cursor?: string }) => {
      const prefix = opts?.prefix ?? "";
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = opts?.cursor ? Number.parseInt(opts.cursor, 10) : 0;
      const page = names.slice(start, start + pageSize);
      const keys = page.map((name) => ({ name, metadata: store.get(name)?.metadata }));
      const next = start + page.length;
      return next < names.length
        ? { keys, list_complete: false, cursor: String(next) }
        : { keys, list_complete: true };
    }),
  };
  return { kv: kv as unknown as KVNamespace, store, spies: kv };
}

async function throwawayKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signingKey = await importSigningKey(
    privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  );
  const verifyKey = await importVerifyKey(
    publicKey.export({ type: "spki", format: "pem" }).toString(),
  );
  return { signingKey, verifyKey };
}

async function setup(pageSize?: number) {
  const { kv, store, spies } = makeKv(pageSize);
  const { signingKey, verifyKey } = await throwawayKeys();
  let clock = T0;
  const deps = (): IssueDeps => ({ kv, signingKey, kid: "test-kid", now: clock });
  return {
    kv,
    store,
    spies,
    verifyKey,
    deps,
    setNow: (d: Date) => {
      clock = d;
    },
  };
}

const req = (overrides: Partial<IssueRequest> = {}): IssueRequest => ({
  email: "tester@example.test",
  type: "tester",
  issuer: "patrick",
  reason: "beta feedback",
  ...overrides,
});

function issued(result: IssueResult) {
  if (result.outcome !== "issued") throw new Error(`expected issued, got ${result.outcome}`);
  return result;
}

const grantKey = (jti: string) => `${TESTER_POLICY.prefix}grant:${jti}`;
const revokedKey = (jti: string) => `${TESTER_POLICY.prefix}revoked:${jti}`;

function readGrant(store: Map<string, { value: string }>, jti: string): GrantRecord {
  return JSON.parse(store.get(grantKey(jti))!.value) as GrantRecord;
}

// --- pure helpers ------------------------------------------------------------

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Tester@Example.TEST \n")).toBe("tester@example.test");
  });
});

describe("grantStatus — day-30 hard stop, no grace", () => {
  const record = { expiresAt: new Date(T0.getTime() + 30 * DAY_MS).toISOString() };
  const expiresMs = Date.parse(record.expiresAt);

  it("is active at expiresAt minus 1 ms", () => {
    expect(grantStatus(record, false, new Date(expiresMs - 1))).toBe("active");
  });
  it("is expired at exactly expiresAt", () => {
    expect(grantStatus(record, false, new Date(expiresMs))).toBe("expired");
  });
  it("revocation wins over both", () => {
    expect(grantStatus(record, true, new Date(expiresMs - 1))).toBe("revoked");
    expect(grantStatus(record, true, new Date(expiresMs))).toBe("revoked");
  });
});

describe("toCentralIso — America/Chicago display of stored ISO times", () => {
  it("renders CST (UTC-6) in winter", () => {
    expect(toCentralIso("2026-12-04T16:11:05.000Z")).toBe("2026-12-04T10:11:05-06:00");
  });
  it("renders CDT (UTC-5) in summer", () => {
    expect(toCentralIso("2026-07-04T16:11:05.000Z")).toBe("2026-07-04T11:11:05-05:00");
  });
  it("crosses the date line back to the previous Chicago day", () => {
    expect(toCentralIso("2026-12-05T03:30:00.000Z")).toBe("2026-12-04T21:30:00-06:00");
  });
});

describe("validateIssueRequest", () => {
  const base = { email: "a@example.test", type: "tester", issuer: "patrick", reason: "why" };

  it("accepts a minimal tester request and normalizes nothing but types", () => {
    expect(validateIssueRequest(base)).toEqual({ ok: true, value: base });
  });

  it("accepts replace and confirm", () => {
    const r = validateIssueRequest({ ...base, replace: true, confirm: "a@example.test" });
    expect(r).toEqual({ ok: true, value: { ...base, replace: true, confirm: "a@example.test" } });
  });

  it("accepts the comp type at the boundary (the issue function decides support)", () => {
    expect(validateIssueRequest({ ...base, type: "comp" })).toMatchObject({ ok: true });
  });

  it.each([
    ["non-object", null, undefined],
    ["array", [], undefined],
  ])("rejects a %s body", (_label, body, field) => {
    expect(validateIssueRequest(body)).toEqual({ ok: false, error: "invalid_body", field });
  });

  it("rejects unknown fields by name", () => {
    expect(validateIssueRequest({ ...base, sub: "sub_1" })).toEqual({
      ok: false,
      error: "unknown_field",
      field: "sub",
    });
  });

  it.each([
    ["email", { email: "not-an-email" }],
    ["email", { email: 5 }],
    ["email", { email: `${"a".repeat(250)}@x.test` }],
    ["type", { type: "lifetime" }],
    ["issuer", { issuer: "  " }],
    ["issuer", { issuer: "x".repeat(101) }],
    ["reason", { reason: "" }],
    ["reason", { reason: "   " }],
    ["reason", { reason: undefined }],
    ["reason", { reason: "x".repeat(501) }],
    ["replace", { replace: "yes" }],
    ["confirm", { confirm: 1 }],
  ])("rejects a bad %s", (field, patch) => {
    expect(validateIssueRequest({ ...base, ...patch })).toEqual({
      ok: false,
      error: "invalid_field",
      field,
    });
  });

  it("accepts an email with surrounding whitespace and mixed case", () => {
    expect(validateIssueRequest({ ...base, email: "  A@Example.TEST " })).toMatchObject({ ok: true });
  });
});

describe("validateRevokeRequest", () => {
  const base = { jti: "abc", issuer: "patrick", reason: "left the program" };

  it("accepts jti + issuer + reason", () => {
    expect(validateRevokeRequest(base)).toEqual({ ok: true, value: base });
  });
  it("rejects a non-object body", () => {
    expect(validateRevokeRequest("x")).toEqual({ ok: false, error: "invalid_body" });
  });
  it("rejects unknown fields", () => {
    expect(validateRevokeRequest({ ...base, email: "a@b.test" })).toEqual({
      ok: false,
      error: "unknown_field",
      field: "email",
    });
  });
  it.each([
    ["jti", { jti: "" }],
    ["jti", { jti: "x".repeat(101) }],
    ["issuer", { issuer: 1 }],
    ["reason", { reason: " " }],
  ])("rejects a bad %s", (field, patch) => {
    expect(validateRevokeRequest({ ...base, ...patch })).toEqual({
      ok: false,
      error: "invalid_field",
      field,
    });
  });
});

// --- issueKey: the four paths -----------------------------------------------

describe("issueKey — path 1: no grant mints a new tester key", () => {
  it("mints a subscription key with typ tester, no sub/sid, expiring exactly 30 days later", async () => {
    const t = await setup();
    const r = issued(await issueKey(req({ email: "  Tester@Example.TEST " }), t.deps()));

    expect(r.path).toBe("new");
    expect(r.grant.status).toBe("active");
    expect(r.grant.issuedAt).toBe(T0.toISOString());
    expect(Date.parse(r.grant.expiresAt) - Date.parse(r.grant.issuedAt)).toBe(30 * DAY_MS);
    expect(r.grant.prevJti).toBeUndefined();

    // Verifies with the existing policy verifier as a plain subscription key.
    const state = await verifyLicenseKey(r.key, t.verifyKey, T0);
    expect(state).toMatchObject({
      tier: "pro",
      status: "valid",
      kind: "subscription",
      email: "tester@example.test",
      expiresAt: r.grant.expiresAt,
    });
    const payload = (await verifySignedPayload(r.key, t.verifyKey)) as unknown as Record<string, unknown>;
    expect(payload).toMatchObject({
      kind: "subscription",
      typ: "tester",
      jti: r.grant.jti,
      kid: "test-kid",
      iss: "soundbuddy.online",
      issuedAt: r.grant.issuedAt,
    });
    expect(payload).not.toHaveProperty("sub");
    expect(payload).not.toHaveProperty("sid");
  });

  it("logs hashes and ids only: no SB1 string, no plaintext email, no sess:/sub: rows", async () => {
    const t = await setup();
    const r = issued(await issueKey(req(), t.deps()));

    const record = readGrant(t.store, r.grant.jti);
    expect(record).toEqual({
      jti: r.grant.jti,
      type: "tester",
      emailHash: await sha256Hex("tester@example.test"),
      keyHash: await sha256Hex(r.key),
      termDays: 30,
      issuedAt: T0.toISOString(),
      expiresAt: r.grant.expiresAt,
      issuer: "patrick",
      reason: "beta feedback",
    });

    for (const [name, entry] of t.store) {
      expect(name.startsWith("tester:")).toBe(true);
      const dump = name + entry.value + JSON.stringify(entry.metadata ?? null);
      expect(dump).not.toContain("SB1.");
      expect(dump.toLowerCase()).not.toContain("tester@example.test");
    }
    expect([...t.store.keys()].some((k) => k.startsWith("sess:") || k.startsWith("sub:"))).toBe(false);
  });
});

describe("issueKey — path 2: latest grant expired", () => {
  it("mints a fresh jti with a new expiry linked by prevJti, leaving the old record untouched", async () => {
    const t = await setup();
    const first = issued(await issueKey(req(), t.deps()));
    const oldRaw = t.store.get(grantKey(first.grant.jti))!.value;

    const later = new Date(Date.parse(first.grant.expiresAt)); // exactly day 30
    t.setNow(later);
    const second = issued(await issueKey(req({ email: "TESTER@example.test" }), t.deps()));

    expect(second.path).toBe("renewed");
    expect(second.grant.jti).not.toBe(first.grant.jti);
    expect(second.grant.prevJti).toBe(first.grant.jti);
    expect(second.grant.issuedAt).toBe(later.toISOString());
    expect(Date.parse(second.grant.expiresAt)).toBe(later.getTime() + 30 * DAY_MS);
    expect(t.store.get(grantKey(first.grant.jti))!.value).toBe(oldRaw);
    expect(t.store.has(revokedKey(first.grant.jti))).toBe(false);
  });
});

describe("issueKey — path 3: latest grant active", () => {
  it("refuses a second mint and returns the active grant's status", async () => {
    const t = await setup();
    const first = issued(await issueKey(req(), t.deps()));
    t.setNow(new Date(Date.parse(first.grant.expiresAt) - 1));

    const second = await issueKey(req(), t.deps());
    expect(second.outcome).toBe("active_grant_exists");
    if (second.outcome !== "active_grant_exists") return;
    expect(second.grant).toMatchObject({ jti: first.grant.jti, status: "active" });
    expect([...t.store.keys()].filter((k) => k.startsWith("tester:grant:"))).toHaveLength(1);
  });

  it("Replace revokes the old grant with who/when/why, then mints a linked new one", async () => {
    const t = await setup();
    const first = issued(await issueKey(req(), t.deps()));
    const at = new Date(T0.getTime() + 5 * DAY_MS);
    t.setNow(at);

    const second = issued(
      await issueKey(req({ replace: true, reason: "lost the key", issuer: "po-bot" }), t.deps()),
    );
    expect(second.path).toBe("replaced");
    expect(second.grant.prevJti).toBe(first.grant.jti);
    expect(second.grant.status).toBe("active");

    const revoked = JSON.parse(t.store.get(revokedKey(first.grant.jti))!.value) as RevokedRecord;
    expect(revoked).toEqual({
      jti: first.grant.jti,
      emailHash: first.grant.emailHash,
      keyHash: first.grant.keyHash,
      revokedAt: at.toISOString(),
      revokedBy: "po-bot",
      reason: "lost the key",
    });

    const list = await listGrants({}, { kv: t.kv, now: at });
    const byJti = Object.fromEntries(list.grants.map((g) => [g.jti, g.status]));
    expect(byJti).toEqual({ [first.grant.jti]: "revoked", [second.grant.jti]: "active" });
    expect(list.outstanding).toBe(1);
  });
});

describe("issueKey — path 4: latest grant revoked", () => {
  async function revokedSetup() {
    const t = await setup();
    const first = issued(await issueKey(req(), t.deps()));
    await revokeGrant({ jti: first.grant.jti, issuer: "patrick", reason: "abuse" }, { kv: t.kv, now: T0 });
    return { t, first };
  }

  it("refuses without a typed confirmation", async () => {
    const { t, first } = await revokedSetup();
    const r = await issueKey(req(), t.deps());
    expect(r.outcome).toBe("confirmation_required");
    if (r.outcome !== "confirmation_required") return;
    expect(r.grant).toMatchObject({ jti: first.grant.jti, status: "revoked" });
  });

  it("refuses when the confirmation does not match the email", async () => {
    const { t } = await revokedSetup();
    const r = await issueKey(req({ confirm: "someone-else@example.test" }), t.deps());
    expect(r.outcome).toBe("confirmation_required");
  });

  it("Replace does not bypass the confirmation", async () => {
    const { t } = await revokedSetup();
    expect((await issueKey(req({ replace: true }), t.deps())).outcome).toBe("confirmation_required");
  });

  it("mints a linked key with confirmation (case/whitespace-insensitive) plus reason", async () => {
    const { t, first } = await revokedSetup();
    const r = issued(await issueKey(req({ confirm: " TESTER@example.test " }), t.deps()));
    expect(r.path).toBe("reissued");
    expect(r.grant.prevJti).toBe(first.grant.jti);
  });
});

describe("issueKey — one active grant per email", () => {
  it("treats case and whitespace variants as the same address", async () => {
    const t = await setup();
    issued(await issueKey(req({ email: "pat@example.test" }), t.deps()));
    for (const variant of ["PAT@example.test", "  pat@EXAMPLE.test", "Pat@Example.Test\t"]) {
      expect((await issueKey(req({ email: variant }), t.deps())).outcome).toBe("active_grant_exists");
    }
  });
});

describe("issueKey — cap of 15 outstanding grants", () => {
  const emailN = (n: number) => `tester${n}@example.test`;

  it("allows 15 and refuses the 16th", async () => {
    const t = await setup();
    for (let n = 1; n <= TESTER_POLICY.cap; n++) {
      issued(await issueKey(req({ email: emailN(n) }), t.deps()));
    }
    expect(TESTER_POLICY.cap).toBe(15);
    expect(await issueKey(req({ email: emailN(16) }), t.deps())).toEqual({
      outcome: "cap_reached",
      outstanding: 15,
      cap: 15,
    });
  });

  it("a revoked grant frees a slot", async () => {
    const t = await setup();
    const first = issued(await issueKey(req({ email: emailN(1) }), t.deps()));
    for (let n = 2; n <= 15; n++) issued(await issueKey(req({ email: emailN(n) }), t.deps()));
    await revokeGrant({ jti: first.grant.jti, issuer: "patrick", reason: "r" }, { kv: t.kv, now: T0 });
    issued(await issueKey(req({ email: emailN(16) }), t.deps()));
  });

  it("an expired grant frees a slot (at exactly its expiresAt)", async () => {
    const t = await setup();
    const first = issued(await issueKey(req({ email: emailN(1) }), t.deps()));
    t.setNow(new Date(T0.getTime() + 10 * DAY_MS));
    for (let n = 2; n <= 15; n++) issued(await issueKey(req({ email: emailN(n) }), t.deps()));

    t.setNow(new Date(Date.parse(first.grant.expiresAt) - 1));
    expect((await issueKey(req({ email: emailN(16) }), t.deps())).outcome).toBe("cap_reached");
    t.setNow(new Date(Date.parse(first.grant.expiresAt)));
    issued(await issueKey(req({ email: emailN(16) }), t.deps()));
  });

  it("Replace at the cap succeeds, since the replaced grant's slot is freed", async () => {
    const t = await setup();
    for (let n = 1; n <= 15; n++) issued(await issueKey(req({ email: emailN(n) }), t.deps()));
    issued(await issueKey(req({ email: emailN(3), replace: true }), t.deps()));
    expect((await listGrants({}, { kv: t.kv, now: T0 })).outstanding).toBe(15);
  });

  it("counts across multiple KV list pages", async () => {
    const t = await setup(2);
    for (let n = 1; n <= 15; n++) issued(await issueKey(req({ email: emailN(n) }), t.deps()));
    expect((await issueKey(req({ email: emailN(16) }), t.deps())).outcome).toBe("cap_reached");
  });
});

describe("issueKey — comp seam", () => {
  it("reports comp as not yet supported and writes nothing", async () => {
    const t = await setup();
    expect(await issueKey(req({ type: "comp" }), t.deps())).toEqual({
      outcome: "unsupported_type",
      type: "comp",
    });
    expect(t.store.size).toBe(0);
  });
});

describe("issueKey — injected jti", () => {
  it("uses deps.newJti when provided", async () => {
    const t = await setup();
    const r = issued(await issueKey(req(), { ...t.deps(), newJti: () => "fixed-jti" }));
    expect(r.grant.jti).toBe("fixed-jti");
    expect(t.store.has(grantKey("fixed-jti"))).toBe(true);
  });
});

// --- revoke ------------------------------------------------------------------

describe("revokeGrant", () => {
  it("returns not_found for an unknown jti", async () => {
    const t = await setup();
    expect(await revokeGrant({ jti: "nope", issuer: "p", reason: "r" }, { kv: t.kv, now: T0 })).toEqual({
      outcome: "not_found",
    });
  });

  it("revokes once, then reports already_revoked without overwriting the first record", async () => {
    const t = await setup();
    const g = issued(await issueKey(req(), t.deps()));
    const first = await revokeGrant({ jti: g.grant.jti, issuer: "patrick", reason: "first" }, { kv: t.kv, now: T0 });
    expect(first).toMatchObject({ outcome: "revoked", grant: { jti: g.grant.jti, status: "revoked" } });
    const raw = t.store.get(revokedKey(g.grant.jti))!.value;

    const later = new Date(T0.getTime() + DAY_MS);
    const second = await revokeGrant({ jti: g.grant.jti, issuer: "bot", reason: "again" }, { kv: t.kv, now: later });
    expect(second).toMatchObject({ outcome: "already_revoked", grant: { status: "revoked" } });
    expect(t.store.get(revokedKey(g.grant.jti))!.value).toBe(raw);
  });

  it("can revoke an already expired grant (status becomes revoked)", async () => {
    const t = await setup();
    const g = issued(await issueKey(req(), t.deps()));
    const after = new Date(Date.parse(g.grant.expiresAt) + DAY_MS);
    const r = await revokeGrant({ jti: g.grant.jti, issuer: "p", reason: "cleanup" }, { kv: t.kv, now: after });
    expect(r).toMatchObject({ outcome: "revoked", grant: { status: "revoked" } });
  });
});

// --- list --------------------------------------------------------------------

describe("listGrants", () => {
  it("returns hashed records newest first with status, revocation and Chicago display times", async () => {
    const t = await setup();
    const a = issued(await issueKey(req({ email: "a@example.test" }), t.deps()));
    t.setNow(new Date(T0.getTime() + DAY_MS));
    const b = issued(await issueKey(req({ email: "b@example.test" }), t.deps()));
    await revokeGrant({ jti: b.grant.jti, issuer: "patrick", reason: "r" }, { kv: t.kv, now: T0 });

    const out = await listGrants({}, { kv: t.kv, now: new Date(T0.getTime() + 2 * DAY_MS) });
    expect(out.grants.map((g) => g.jti)).toEqual([b.grant.jti, a.grant.jti]);
    expect(out.grants[0]).toMatchObject({
      status: "revoked",
      revoked: { revokedBy: "patrick", reason: "r", revokedAt: T0.toISOString() },
    });
    expect(out.grants[1]).toMatchObject({
      status: "active",
      issuedAtCentral: toCentralIso(a.grant.issuedAt),
      expiresAtCentral: toCentralIso(a.grant.expiresAt),
    });
    expect(out.grants[1]).not.toHaveProperty("revoked");
    expect(out).toMatchObject({ outstanding: 1, cap: 15, truncated: false });
    expect(JSON.stringify(out)).not.toContain("@example.test");
    expect(JSON.stringify(out)).not.toContain("SB1.");
  });

  it("filters to one email by its hash when asked", async () => {
    const t = await setup();
    issued(await issueKey(req({ email: "a@example.test" }), t.deps()));
    const b = issued(await issueKey(req({ email: "b@example.test" }), t.deps()));
    const out = await listGrants({ emailHash: await sha256Hex("b@example.test") }, { kv: t.kv, now: T0 });
    expect(out.grants.map((g) => g.jti)).toEqual([b.grant.jti]);
    expect(out.outstanding).toBe(2); // the cap count is global, not per email
  });

  it("skips a listed grant whose record vanished between list and get", async () => {
    const t = await setup();
    const g = issued(await issueKey(req(), t.deps()));
    t.spies.get.mockImplementationOnce(async () => null);
    const out = await listGrants({}, { kv: t.kv, now: T0 });
    expect(out.grants).toEqual([]);
    expect(out.outstanding).toBe(1);
    expect(g.grant.jti).toBeTruthy();
  });

  it(`returns at most ${MAX_GRANTS_RETURNED} grants and flags truncation`, async () => {
    const t = await setup();
    for (let n = 0; n <= MAX_GRANTS_RETURNED; n++) {
      const record: GrantRecord = {
        jti: `j${n}`,
        type: "tester",
        emailHash: "h",
        keyHash: "k",
        termDays: 30,
        issuedAt: new Date(T0.getTime() - (n + 1) * DAY_MS * 31).toISOString(),
        expiresAt: new Date(T0.getTime() - n * DAY_MS * 31 - DAY_MS).toISOString(),
        issuer: "p",
        reason: "r",
      };
      await t.kv.put(grantKey(record.jti), JSON.stringify(record), {
        metadata: { emailHash: "h", issuedAt: record.issuedAt, expiresAt: record.expiresAt },
      });
    }
    const out = await listGrants({}, { kv: t.kv, now: T0 });
    expect(out.grants).toHaveLength(MAX_GRANTS_RETURNED);
    expect(out.truncated).toBe(true);
    expect(out.outstanding).toBe(0);
  });
});

// --- review round: hardening ---------------------------------------------------

describe("malformed KV metadata (review #1)", () => {
  function rawGrant(jti: string, emailHash: string, issuedAt: Date): GrantRecord {
    return {
      jti,
      type: "tester",
      emailHash,
      keyHash: "k",
      termDays: 30,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + 30 * DAY_MS).toISOString(),
      issuer: "p",
      reason: "r",
    };
  }

  it("falls back to the grant record when metadata is missing, so an active grant still counts", async () => {
    const t = await setup();
    const record = rawGrant("no-meta", "h1", T0);
    await t.kv.put(grantKey(record.jti), JSON.stringify(record)); // no metadata at all
    const out = await listGrants({}, { kv: t.kv, now: T0 });
    expect(out.outstanding).toBe(1);
    expect(out.grants.map((g) => g.jti)).toEqual(["no-meta"]);
  });

  it("falls back when metadata fields are the wrong type", async () => {
    const t = await setup();
    const record = rawGrant("bad-meta", "h1", T0);
    await t.kv.put(grantKey(record.jti), JSON.stringify(record), {
      metadata: { emailHash: 7, issuedAt: null, expiresAt: {} },
    });
    expect((await listGrants({}, { kv: t.kv, now: T0 })).outstanding).toBe(1);
  });

  it("skips a row whose metadata and record are both unusable, without throwing in the sort", async () => {
    const t = await setup();
    const good = issued(await issueKey(req({ email: "a@example.test" }), t.deps()));
    await t.kv.put(grantKey("corrupt-json"), "{not json", { metadata: "nope" });
    await t.kv.put(grantKey("record-no-fields"), JSON.stringify({ jti: "record-no-fields" }));
    t.store.set(grantKey("vanished"), { value: "", metadata: undefined });
    t.spies.get.mockImplementation(async (key: string) =>
      key === grantKey("vanished") ? null : (t.store.get(key)?.value ?? null),
    );

    const out = await listGrants({}, { kv: t.kv, now: T0 });
    expect(out.grants.map((g) => g.jti)).toEqual([good.grant.jti]);
    expect(out.outstanding).toBe(1);
    // and issuing still works with the junk rows present
    issued(await issueKey(req({ email: "b@example.test" }), t.deps()));
  });
});

describe("duplicate active grants for one email (review #2: race orphans)", () => {
  it("marks every active row of an email that has more than one, and lists the hash", async () => {
    const t = await setup();
    const emailHash = await sha256Hex("dup@example.test");
    // Simulate a concurrent double-issue: two active grants for one email.
    for (const jti of ["dup-1", "dup-2"]) {
      const record: GrantRecord = {
        jti,
        type: "tester",
        emailHash,
        keyHash: `k-${jti}`,
        termDays: 30,
        issuedAt: T0.toISOString(),
        expiresAt: new Date(T0.getTime() + 30 * DAY_MS).toISOString(),
        issuer: "p",
        reason: "r",
      };
      await t.kv.put(grantKey(jti), JSON.stringify(record), {
        metadata: { emailHash, issuedAt: record.issuedAt, expiresAt: record.expiresAt },
      });
    }
    const single = issued(await issueKey(req({ email: "solo@example.test" }), t.deps()));

    const out = await listGrants({}, { kv: t.kv, now: T0 });
    expect(out.duplicateActiveEmailHashes).toEqual([emailHash]);
    const flags = Object.fromEntries(out.grants.map((g) => [g.jti, g.duplicateActive === true]));
    expect(flags).toEqual({ "dup-1": true, "dup-2": true, [single.grant.jti]: false });
    expect(out.grants.find((g) => g.jti === single.grant.jti)).not.toHaveProperty("duplicateActive");

    // Revoking one clears the flag.
    await revokeGrant({ jti: "dup-1", issuer: "p", reason: "orphan" }, { kv: t.kv, now: T0 });
    const after = await listGrants({}, { kv: t.kv, now: T0 });
    expect(after.duplicateActiveEmailHashes).toEqual([]);
    expect(after.grants.some((g) => g.duplicateActive)).toBe(false);
  });

  it("does not flag an email with one active and one expired grant", async () => {
    const t = await setup();
    const first = issued(await issueKey(req(), t.deps()));
    t.setNow(new Date(Date.parse(first.grant.expiresAt)));
    issued(await issueKey(req(), t.deps()));
    const out = await listGrants({}, { kv: t.kv, now: new Date(Date.parse(first.grant.expiresAt)) });
    expect(out.duplicateActiveEmailHashes).toEqual([]);
  });
});

// --- refresh-time status of a presented tester key (slice 2) ------------------

describe("testerKeyStatus", () => {
  const EXPIRES = "2026-12-20T00:00:00.000Z";

  it("is active before expiresAt and reads only tester:revoked:<jti>", async () => {
    const t = await setup();
    const status = await testerKeyStatus({ jti: "j1", expiresAt: EXPIRES }, { kv: t.kv, now: T0 });
    expect(status).toBe("active");
    expect(t.spies.get.mock.calls.map(([k]) => k)).toEqual([revokedKey("j1")]);
    expect(t.spies.put).not.toHaveBeenCalled();
    expect(t.spies.list).not.toHaveBeenCalled();
  });

  it("hard stop: active at expiresAt minus 1 ms, expired at expiresAt", async () => {
    const t = await setup();
    const ms = Date.parse(EXPIRES);
    const claims = { jti: "j1", expiresAt: EXPIRES };
    expect(await testerKeyStatus(claims, { kv: t.kv, now: new Date(ms - 1) })).toBe("active");
    expect(await testerKeyStatus(claims, { kv: t.kv, now: new Date(ms) })).toBe("expired");
  });

  it("is revoked once tester:revoked:<jti> exists, even past expiry", async () => {
    const t = await setup();
    t.store.set(revokedKey("j1"), { value: "{}" });
    const later = new Date(Date.parse(EXPIRES) + DAY_MS);
    expect(await testerKeyStatus({ jti: "j1", expiresAt: EXPIRES }, { kv: t.kv, now: T0 })).toBe("revoked");
    expect(await testerKeyStatus({ jti: "j1", expiresAt: EXPIRES }, { kv: t.kv, now: later })).toBe("revoked");
  });

  it.each([
    ["no jti", { expiresAt: EXPIRES }],
    ["empty jti", { jti: " ", expiresAt: EXPIRES }],
    ["oversized jti", { jti: "x".repeat(101), expiresAt: EXPIRES }],
    ["non-string jti", { jti: 7, expiresAt: EXPIRES }],
    ["no expiresAt", { jti: "j1" }],
    ["unparseable expiresAt", { jti: "j1", expiresAt: "soon" }],
  ])("is invalid with %s, before any KV read", async (_label, claims) => {
    const t = await setup();
    expect(await testerKeyStatus(claims as Record<string, unknown>, { kv: t.kv, now: T0 })).toBe("invalid");
    expect(t.spies.get).not.toHaveBeenCalled();
  });
});

describe("validateGrantsQuery — no plaintext email in the URL", () => {
  const HASH = "a".repeat(64);
  const q = (s: string) => validateGrantsQuery(new URLSearchParams(s));

  it("accepts no filter", () => {
    expect(q("")).toEqual({ ok: true, value: {} });
  });

  it("accepts a 64-hex emailHash and lowercases it", () => {
    expect(q(`emailHash=${HASH}`)).toEqual({ ok: true, value: { emailHash: HASH } });
    expect(q(`emailHash=${"A".repeat(64)}`)).toEqual({ ok: true, value: { emailHash: HASH } });
  });

  it("refuses the removed ?email= filter by name", () => {
    expect(q("email=a%40example.test")).toEqual({ ok: false, error: "unknown_field", field: "email" });
  });

  it("refuses any other parameter", () => {
    expect(q(`emailHash=${HASH}&x=1`)).toEqual({ ok: false, error: "unknown_field", field: "x" });
  });

  it.each(["", "abc", "g".repeat(64), "a".repeat(63), "a".repeat(65), "a@example.test"])(
    "refuses a malformed emailHash %j",
    (value) => {
      expect(q(`emailHash=${encodeURIComponent(value)}`)).toEqual({
        ok: false,
        error: "invalid_field",
        field: "emailHash",
      });
    },
  );

  it("refuses a repeated emailHash", () => {
    expect(q(`emailHash=${HASH}&emailHash=${HASH}`)).toEqual({
      ok: false,
      error: "invalid_field",
      field: "emailHash",
    });
  });
});
