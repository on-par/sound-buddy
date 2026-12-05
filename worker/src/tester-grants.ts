// Admin-issued license grants (TL-9) — the ONE shared issue function behind
// `POST /api/tester/issue` today, and the admin portal's "Issue key" form and
// the private MCP `issue_key` tool later. Callers authenticate, then hand a
// validated {@link IssueRequest} to {@link issueKey}; nothing else mints.
//
// A tester grant is a normal `kind: "subscription"` SB1 key carrying an
// informational `typ: "tester"` claim and NO `sub` (Stripe subscription id)
// and NO `sid` (Founding session id). It never touches Stripe, `sess:`, `sub:`
// or the Founding count: every KV row lives under the policy's own prefix.
//
// Branching on the email's LATEST grant (portal spec, Dec 4 decision):
//   1. none     → mint.
//   2. expired  → mint a fresh jti + expiry linked by `prevJti`; the old
//                 record is never extended or rewritten.
//   3. active   → refuse (409-style) and return its status; `replace: true`
//                 revokes it (reason required) and mints a linked key.
//   4. revoked  → mint only with a typed confirmation equal to the email.
// Rules: one active grant per email; cap of outstanding (unexpired,
// unrevoked) grants; hard stop at exactly `expiresAt`, no grace.
//
// KV layout (LICENSE_KV, all under the policy prefix, e.g. `tester:`):
//   <prefix>grant:<jti>        GrantRecord JSON; metadata {emailHash, issuedAt,
//                              expiresAt} so the cap scan needs no per-key get
//   <prefix>revoked:<jti>      RevokedRecord JSON (who/when/why)
//   <prefix>email:<emailHash>  jti of the email's latest grant
// Hashes and ids ONLY: never a signed `SB1.` string, never a plaintext email.
//
// Writes are not transactional (KV has no transactions). Order is chosen so a
// partial failure can never leave two active grants for one email: revoke the
// old grant first, then write the new grant, then move the email pointer.
//
// SECURITY: never log the minted key, emails, or KV values.

import { mintLicenseKey, sha256Hex, type LicenseTyp } from "./license-sign";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, isPlainObject } from "./validation";

// --- policy ------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Grant types the issue function understands. `comp` is a typed seam only. */
export const ISSUE_TYPES = ["tester", "comp"] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

/** Everything type-specific about minting and logging a grant. */
export interface GrantPolicy {
  type: IssueType;
  /** LICENSE_KV prefix that owns every row for this grant type. */
  prefix: string;
  typ: LicenseTyp;
  termDays: number;
  /** Max outstanding (unexpired, unrevoked) grants of this type. */
  cap: number;
}

/** Tester access: 30-day hard stop, 15 outstanding (tester spec + Dec 4 decision). */
export const TESTER_POLICY: GrantPolicy = {
  type: "tester",
  prefix: "tester:",
  typ: "tester",
  termDays: 30,
  cap: 15,
};

// Comp grants plug in here later: a `lifetime` key under the `manual:` prefix
// with a synthetic `manual_<uuid>` sid, outside FOUNDING_CAP, never writing
// `sess:` (so founding-count cannot move). Not built in this slice, so
// issueKey reports `unsupported_type` for it.
const POLICIES: { readonly [T in IssueType]?: GrantPolicy } = {
  tester: TESTER_POLICY,
};

/** Upper bound on grant records a single list call reads back in full. */
export const MAX_GRANTS_RETURNED = 100;
export const MAX_ISSUER_LENGTH = 100;
export const MAX_REASON_LENGTH = 500;
export const MAX_JTI_LENGTH = 100;

// --- types -------------------------------------------------------------------

export interface IssueRequest {
  email: string;
  type: IssueType;
  /** Who is issuing (admin name, bot id). Logged with the grant. */
  issuer: string;
  /** Why. Required on every issue, and is the revoke reason on Replace. */
  reason: string;
  /** Revoke the active grant and mint a new one in its place. */
  replace?: boolean;
  /** Typed confirmation (must equal the email) to mint after a revocation. */
  confirm?: string;
}

export interface RevokeRequest {
  jti: string;
  issuer: string;
  reason: string;
}

export interface GrantRecord {
  jti: string;
  type: IssueType;
  emailHash: string;
  keyHash: string;
  termDays: number;
  /** ISO 8601 (UTC). */
  issuedAt: string;
  /** ISO 8601 (UTC); the grant is expired at exactly this instant. */
  expiresAt: string;
  issuer: string;
  reason: string;
  /** jti of the grant this one follows (renewal, replacement, reissue). */
  prevJti?: string;
}

export interface RevokedRecord {
  jti: string;
  emailHash: string;
  keyHash: string;
  revokedAt: string;
  revokedBy: string;
  reason: string;
}

interface GrantMetadata {
  emailHash: string;
  issuedAt: string;
  expiresAt: string;
}

export type GrantStatus = "active" | "expired" | "revoked";

/** A grant as returned to admins: the hashed record plus derived status and
 * America/Chicago display times. */
export interface GrantView extends GrantRecord {
  status: GrantStatus;
  /** Set on list rows when this email has more than one active grant — only
   * possible if two issues raced past the KV check. Revoke the extras. */
  duplicateActive?: true;
  revoked?: Pick<RevokedRecord, "revokedAt" | "revokedBy" | "reason">;
  issuedAtCentral: string;
  expiresAtCentral: string;
}

export type IssuePath = "new" | "renewed" | "replaced" | "reissued";

export type IssueResult =
  | { outcome: "issued"; key: string; path: IssuePath; grant: GrantView }
  | { outcome: "active_grant_exists"; grant: GrantView }
  | { outcome: "confirmation_required"; grant: GrantView }
  | { outcome: "cap_reached"; outstanding: number; cap: number }
  | { outcome: "unsupported_type"; type: IssueType };

export type RevokeResult =
  | { outcome: "revoked"; grant: GrantView }
  | { outcome: "already_revoked"; grant: GrantView }
  | { outcome: "not_found" };

export interface StoreDeps {
  kv: KVNamespace;
  now: Date;
}

export interface IssueDeps extends StoreDeps {
  signingKey: CryptoKey;
  kid: string;
  newJti?: () => string;
}

// --- pure helpers ------------------------------------------------------------

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Hard stop: active strictly before `expiresAt`, expired from that instant. */
export function grantStatus(
  record: Pick<GrantRecord, "expiresAt">,
  revoked: boolean,
  now: Date,
): GrantStatus {
  if (revoked) return "revoked";
  return now.getTime() < Date.parse(record.expiresAt) ? "active" : "expired";
}

const CENTRAL_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
});

/** Render a stored UTC ISO time in America/Chicago, e.g.
 * `2026-12-04T10:11:05-06:00`. Display only; storage stays UTC ISO. */
export function toCentralIso(iso: string): string {
  const parts: Record<string, string> = {};
  for (const p of CENTRAL_FORMAT.formatToParts(new Date(iso))) parts[p.type] = p.value;
  const offset = parts.timeZoneName.replace("GMT", "");
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

// --- validation (shared by every caller of issueKey / revokeGrant) ------------

export type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; error: "invalid_body" | "unknown_field" | "invalid_field"; field?: string };

const ISSUE_FIELDS = new Set(["email", "type", "issuer", "reason", "replace", "confirm"]);
const REVOKE_FIELDS = new Set(["jti", "issuer", "reason"]);

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function unknownField(body: Record<string, unknown>, allowed: Set<string>): string | undefined {
  return Object.keys(body).find((key) => !allowed.has(key));
}

export function validateIssueRequest(body: unknown): Validation<IssueRequest> {
  if (!isPlainObject(body)) return { ok: false, error: "invalid_body", field: undefined };
  const extra = unknownField(body, ISSUE_FIELDS);
  if (extra) return { ok: false, error: "unknown_field", field: extra };

  const { email, type, issuer, reason, replace, confirm } = body;
  const bad = (field: string): Validation<IssueRequest> => ({ ok: false, error: "invalid_field", field });

  if (
    typeof email !== "string" ||
    normalizeEmail(email).length > MAX_EMAIL_LENGTH ||
    !EMAIL_PATTERN.test(normalizeEmail(email))
  ) {
    return bad("email");
  }
  if (!ISSUE_TYPES.includes(type as IssueType)) return bad("type");
  if (!isBoundedText(issuer, MAX_ISSUER_LENGTH)) return bad("issuer");
  if (!isBoundedText(reason, MAX_REASON_LENGTH)) return bad("reason");
  if (replace !== undefined && typeof replace !== "boolean") return bad("replace");
  if (confirm !== undefined && typeof confirm !== "string") return bad("confirm");

  return {
    ok: true,
    value: {
      email,
      type: type as IssueType,
      issuer,
      reason,
      ...(replace !== undefined ? { replace } : {}),
      ...(confirm !== undefined ? { confirm } : {}),
    },
  };
}

/** Lowercase SHA-256 hex, the only email-derived value a grants query takes. */
const EMAIL_HASH_PATTERN = /^[0-9a-f]{64}$/;
const GRANTS_QUERY_FIELDS = new Set(["emailHash"]);

/** Filter for {@link listGrants}: the SHA-256 of the normalized email. */
export interface GrantsFilter {
  emailHash?: string;
}

/**
 * Validate the `GET /api/tester/grants` query. The filter is the email's hash
 * (`sha256(trim(lowercase(email)))`), never the email itself: request URLs land
 * in Cloudflare logs. The removed `?email=` filter is refused by name, like any
 * other unknown parameter, rather than silently returning every grant.
 */
export function validateGrantsQuery(params: URLSearchParams): Validation<GrantsFilter> {
  const names = [...new Set(params.keys())];
  const extra = names.find((name) => !GRANTS_QUERY_FIELDS.has(name));
  if (extra !== undefined) return { ok: false, error: "unknown_field", field: extra };
  const values = params.getAll("emailHash");
  if (values.length === 0) return { ok: true, value: {} };
  const emailHash = values[0].toLowerCase();
  if (values.length > 1 || !EMAIL_HASH_PATTERN.test(emailHash)) {
    return { ok: false, error: "invalid_field", field: "emailHash" };
  }
  return { ok: true, value: { emailHash } };
}

export function validateRevokeRequest(body: unknown): Validation<RevokeRequest> {
  if (!isPlainObject(body)) return { ok: false, error: "invalid_body" };
  const extra = unknownField(body, REVOKE_FIELDS);
  if (extra) return { ok: false, error: "unknown_field", field: extra };
  const { jti, issuer, reason } = body;
  if (!isBoundedText(jti, MAX_JTI_LENGTH)) return { ok: false, error: "invalid_field", field: "jti" };
  if (!isBoundedText(issuer, MAX_ISSUER_LENGTH)) return { ok: false, error: "invalid_field", field: "issuer" };
  if (!isBoundedText(reason, MAX_REASON_LENGTH)) return { ok: false, error: "invalid_field", field: "reason" };
  return { ok: true, value: { jti, issuer, reason } };
}

// --- KV access -----------------------------------------------------------------

const grantKey = (p: GrantPolicy, jti: string) => `${p.prefix}grant:${jti}`;
const revokedKey = (p: GrantPolicy, jti: string) => `${p.prefix}revoked:${jti}`;
const emailKey = (p: GrantPolicy, emailHash: string) => `${p.prefix}email:${emailHash}`;

async function listAll(
  kv: KVNamespace,
  prefix: string,
): Promise<{ name: string; metadata?: unknown }[]> {
  const out: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
    out.push(...page.keys);
    if (page.list_complete) return out;
    cursor = page.cursor;
  }
}

type IndexedGrant = GrantMetadata & { jti: string };

function asGrantMetadata(value: unknown): GrantMetadata | null {
  if (!isPlainObject(value)) return null;
  const { emailHash, issuedAt, expiresAt } = value;
  if (typeof emailHash !== "string" || typeof issuedAt !== "string" || typeof expiresAt !== "string") {
    return null;
  }
  return { emailHash, issuedAt, expiresAt };
}

/** Index fields for a grant row whose key metadata is missing or malformed:
 * read the record itself, so an active grant still counts against the cap.
 * A row that is unusable either way is skipped rather than thrown on. */
async function indexFromRecord(kv: KVNamespace, key: string): Promise<GrantMetadata | null> {
  const raw = await kv.get(key);
  if (raw === null) return null;
  try {
    return asGrantMetadata(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Grant index from key metadata, plus the set of revoked jtis — two list
 * scans, and per-key reads only for rows with unusable metadata. */
async function scanGrants(
  kv: KVNamespace,
  p: GrantPolicy,
): Promise<{ grants: IndexedGrant[]; revoked: Set<string> }> {
  const grantPrefix = `${p.prefix}grant:`;
  const revokedPrefix = `${p.prefix}revoked:`;
  const grants: IndexedGrant[] = [];
  for (const k of await listAll(kv, grantPrefix)) {
    const meta = asGrantMetadata(k.metadata) ?? (await indexFromRecord(kv, k.name));
    if (meta) grants.push({ jti: k.name.slice(grantPrefix.length), ...meta });
  }
  const revoked = new Set((await listAll(kv, revokedPrefix)).map((k) => k.name.slice(revokedPrefix.length)));
  return { grants, revoked };
}

function activeGrants(scan: Awaited<ReturnType<typeof scanGrants>>, now: Date): IndexedGrant[] {
  return scan.grants.filter((g) => grantStatus(g, scan.revoked.has(g.jti), now) === "active");
}

function countOutstanding(scan: Awaited<ReturnType<typeof scanGrants>>, now: Date): number {
  return activeGrants(scan, now).length;
}

/** Email hashes holding more than one active grant (race orphans). */
function duplicateActiveHashes(active: IndexedGrant[]): Set<string> {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const g of active) {
    if (seen.has(g.emailHash)) dupes.add(g.emailHash);
    seen.add(g.emailHash);
  }
  return dupes;
}

async function readJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  return raw === null ? null : (JSON.parse(raw) as T);
}

function toView(record: GrantRecord, revoked: RevokedRecord | null, now: Date): GrantView {
  return {
    ...record,
    status: grantStatus(record, revoked !== null, now),
    ...(revoked
      ? { revoked: { revokedAt: revoked.revokedAt, revokedBy: revoked.revokedBy, reason: revoked.reason } }
      : {}),
    issuedAtCentral: toCentralIso(record.issuedAt),
    expiresAtCentral: toCentralIso(record.expiresAt),
  };
}

async function loadView(kv: KVNamespace, p: GrantPolicy, jti: string, now: Date): Promise<GrantView | null> {
  const record = await readJson<GrantRecord>(kv, grantKey(p, jti));
  if (!record) return null;
  return toView(record, await readJson<RevokedRecord>(kv, revokedKey(p, jti)), now);
}

async function writeRevocation(
  kv: KVNamespace,
  p: GrantPolicy,
  record: GrantRecord,
  by: { issuer: string; reason: string },
  now: Date,
): Promise<RevokedRecord> {
  const revoked: RevokedRecord = {
    jti: record.jti,
    emailHash: record.emailHash,
    keyHash: record.keyHash,
    revokedAt: now.toISOString(),
    revokedBy: by.issuer,
    reason: by.reason,
  };
  await kv.put(revokedKey(p, record.jti), JSON.stringify(revoked));
  return revoked;
}

// --- the shared issue function ---------------------------------------------------

/**
 * Issue a grant for `req.email` following the four-path rule above. Returns
 * the signed key exactly once (in the `issued` result); it is never stored.
 */
export async function issueKey(req: IssueRequest, deps: IssueDeps): Promise<IssueResult> {
  const policy = POLICIES[req.type];
  if (!policy) return { outcome: "unsupported_type", type: req.type };

  const { kv, now } = deps;
  const email = normalizeEmail(req.email);
  const emailHash = await sha256Hex(email);

  const latestJti = await kv.get(emailKey(policy, emailHash));
  const latest = latestJti ? await loadView(kv, policy, latestJti, now) : null;

  let path: IssuePath = "new";
  let replacing = false;
  if (latest?.status === "active") {
    if (!req.replace) return { outcome: "active_grant_exists", grant: latest };
    path = "replaced";
    replacing = true;
  } else if (latest?.status === "revoked") {
    if (req.confirm === undefined || normalizeEmail(req.confirm) !== email) {
      return { outcome: "confirmation_required", grant: latest };
    }
    path = "reissued";
  } else if (latest?.status === "expired") {
    path = "renewed";
  }

  // The grant being replaced is still outstanding until revoked below, so it
  // does not count against the slot its replacement takes.
  const outstanding = countOutstanding(await scanGrants(kv, policy), now);
  if (outstanding - (replacing ? 1 : 0) >= policy.cap) {
    return { outcome: "cap_reached", outstanding, cap: policy.cap };
  }

  if (replacing && latest) {
    await writeRevocation(kv, policy, latest, req, now);
  }

  const jti = (deps.newJti ?? (() => crypto.randomUUID()))();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + policy.termDays * DAY_MS).toISOString();
  const key = await mintLicenseKey(deps.signingKey, {
    kind: "subscription",
    kid: deps.kid,
    email,
    issuedAt,
    expiresAt,
    jti,
    typ: policy.typ,
  });

  const record: GrantRecord = {
    jti,
    type: policy.type,
    emailHash,
    keyHash: await sha256Hex(key),
    termDays: policy.termDays,
    issuedAt,
    expiresAt,
    issuer: req.issuer,
    reason: req.reason,
    ...(latest ? { prevJti: latest.jti } : {}),
  };
  const metadata: GrantMetadata = { emailHash, issuedAt, expiresAt };
  await kv.put(grantKey(policy, jti), JSON.stringify(record), { metadata });
  await kv.put(emailKey(policy, emailHash), jti);

  return { outcome: "issued", key, path, grant: toView(record, null, now) };
}

/** Revoke a tester grant by jti (never by email, so a later paid key on the
 * same address is untouched). The first revocation record is kept. */
export async function revokeGrant(req: RevokeRequest, deps: StoreDeps): Promise<RevokeResult> {
  const policy = TESTER_POLICY;
  const view = await loadView(deps.kv, policy, req.jti, deps.now);
  if (!view) return { outcome: "not_found" };
  if (view.status === "revoked") return { outcome: "already_revoked", grant: view };

  const { status: _status, issuedAtCentral: _i, expiresAtCentral: _e, ...record } = view;
  const revoked = await writeRevocation(deps.kv, policy, record, req, deps.now);
  return { outcome: "revoked", grant: toView(record, revoked, deps.now) };
}

/** Refresh-time verdict for a presented tester key: a {@link GrantStatus}, or
 * `invalid` when the claims cannot name a grant. */
export type TesterKeyStatus = GrantStatus | "invalid";

/**
 * Status of a tester key for `POST /api/license/refresh` (slice 2). The caller
 * MUST have verified the key's Ed25519 signature first; these claims come
 * from that verified payload. Reads exactly one KV row,
 * `tester:revoked:<jti>`, and never writes: refresh never mints, renews, or
 * extends a tester key. Revocation (Revoke, or the old jti of a Replace)
 * outranks expiry so the app can record the revoked hash. Expiry is the hard
 * stop from the signed `expiresAt`, no grace.
 *
 * It deliberately does NOT check that `tester:grant:<jti>` exists: Revoke is
 * the only way to cut off a key. Deleting a grant row does not revoke it.
 */
export async function testerKeyStatus(
  claims: { jti?: unknown; expiresAt?: unknown },
  deps: StoreDeps,
): Promise<TesterKeyStatus> {
  const { jti, expiresAt } = claims;
  if (!isBoundedText(jti, MAX_JTI_LENGTH)) return "invalid";
  if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) return "invalid";
  const revoked = (await deps.kv.get(revokedKey(TESTER_POLICY, jti))) !== null;
  return grantStatus({ expiresAt }, revoked, deps.now);
}

/** Tester grants newest first (optionally for one email hash), with the global
 * outstanding count against the cap and any email hashes holding more than
 * one active grant. Hashed records only. */
export async function listGrants(
  filter: GrantsFilter,
  deps: StoreDeps,
): Promise<{
  grants: GrantView[];
  outstanding: number;
  cap: number;
  truncated: boolean;
  duplicateActiveEmailHashes: string[];
}> {
  const policy = TESTER_POLICY;
  const scan = await scanGrants(deps.kv, policy);
  const { emailHash } = filter;

  const matching = scan.grants
    .filter((g) => emailHash === undefined || g.emailHash === emailHash)
    .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));

  const active = activeGrants(scan, deps.now);
  const dupes = duplicateActiveHashes(active);

  const grants: GrantView[] = [];
  for (const g of matching.slice(0, MAX_GRANTS_RETURNED)) {
    const view = await loadView(deps.kv, policy, g.jti, deps.now);
    if (!view) continue;
    grants.push(view.status === "active" && dupes.has(view.emailHash) ? { ...view, duplicateActive: true } : view);
  }

  return {
    grants,
    outstanding: active.length,
    cap: policy.cap,
    truncated: matching.length > MAX_GRANTS_RETURNED,
    duplicateActiveEmailHashes: [...dupes].sort(),
  };
}
