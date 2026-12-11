// Tester-access admin API (TL-9 slice 1):
//   POST /api/tester/issue   — the shared issue function (tester-grants.ts)
//   POST /api/tester/revoke  — revoke a tester grant by jti
//   GET  /api/tester/grants  — hashed grant log (optional ?emailHash=<sha256 of
//                              the trimmed, lowercased email>; never ?email=,
//                              because request URLs land in Cloudflare logs)
//
// Thin handlers: bearer auth, body parsing, then delegate to tester-grants.ts.
// Auth mirrors WAITLIST_ADMIN_TOKEN / USAGE_ADMIN_TOKEN: a shared-secret
// bearer compared by SHA-256 digest; unset TESTER_ADMIN_TOKEN disables every
// route (always 401). These routes never call Stripe and never write `sess:`
// or `sub:`; no mail is sent (the key is returned once, to the caller).
//
// SECURITY: never log the token, emails, minted keys, or KV values.

import { json } from "../http";
import { importSigningKey, sha256Hex } from "../license-sign";
import {
  issueKey,
  listGrants,
  revokeGrant,
  validateIssueRequest,
  validateGrantsQuery,
  validateRevokeRequest,
  type Validation,
} from "../tester-grants";
import type { Env } from "../index";

const BEARER_PREFIX = "Bearer ";
const MAX_BODY_BYTES = 8 * 1024; // issue/revoke bodies are a few short fields
const NO_STORE = { "cache-control": "no-store" };

/** Injectable seams so tests never depend on the wall clock or random ids. */
export interface TesterDeps {
  now?: () => Date;
  newJti?: () => string;
}

const respond = (body: unknown, status: number) => json(body, status, NO_STORE);
const nowOf = (deps: TesterDeps) => (deps.now ?? (() => new Date()))();

/**
 * Constant-time equality for two hex digests: XOR-accumulates every character
 * code so the time taken does not depend on where the first mismatch is.
 * Lengths are not secret (both are SHA-256 hex), so a length mismatch returns
 * early.
 */
export function digestsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function isTesterAdminAuthorized(request: Request, env: Env): Promise<boolean> {
  if (!env.TESTER_ADMIN_TOKEN) {
    console.error(
      "tester admin: TESTER_ADMIN_TOKEN not configured — set it with `wrangler secret put TESTER_ADMIN_TOKEN`",
    );
    return false;
  }
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  const presented = header.slice(BEARER_PREFIX.length);
  return digestsEqual(await sha256Hex(presented), await sha256Hex(env.TESTER_ADMIN_TOKEN));
}

type BodyResult<T> = { ok: true; value: T } | { ok: false; response: Response };

async function readBody<T>(request: Request, validate: (body: unknown) => Validation<T>): Promise<BodyResult<T>> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { ok: false, response: respond({ error: "payload_too_large" }, 413) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: respond({ error: "invalid_json" }, 400) };
  }
  const v = validate(parsed);
  if (!v.ok) {
    return {
      ok: false,
      response: respond({ error: v.error, ...(v.field !== undefined ? { field: v.field } : {}) }, 400),
    };
  }
  return { ok: true, value: v.value };
}

const unauthorized = () => respond({ error: "unauthorized" }, 401);

function serverError(route: string): Response {
  console.error(`tester admin: ${route} failed — check LICENSE_KV availability and retry`);
  return respond({ error: "server_error" }, 500);
}

export async function handleTesterIssue(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: TesterDeps = {},
): Promise<Response> {
  if (!(await isTesterAdminAuthorized(request, env))) return unauthorized();
  const body = await readBody(request, validateIssueRequest);
  if (!body.ok) return body.response;

  let signingKey: CryptoKey;
  try {
    signingKey = await importSigningKey(env.LICENSE_SIGNING_PRIVATE_KEY);
  } catch {
    console.error("tester admin: LICENSE_SIGNING_PRIVATE_KEY missing or invalid — set it with `wrangler secret put`");
    return respond({ error: "signing_unavailable" }, 500);
  }

  try {
    const result = await issueKey(body.value, {
      kv: env.LICENSE_KV,
      now: nowOf(deps),
      signingKey,
      kid: env.LICENSE_SIGNING_KID,
      ...(deps.newJti ? { newJti: deps.newJti } : {}),
    });
    switch (result.outcome) {
      case "issued":
        return respond(
          {
            key: result.key,
            jti: result.grant.jti,
            expiresAt: result.grant.expiresAt,
            status: result.grant.status,
            path: result.path,
            grant: result.grant,
          },
          201,
        );
      case "active_grant_exists":
        return respond({ error: result.outcome, canReplace: true, grant: result.grant }, 409);
      case "confirmation_required":
        return respond({ error: result.outcome, grant: result.grant }, 409);
      case "cap_reached":
        return respond({ error: result.outcome, outstanding: result.outstanding, cap: result.cap }, 409);
      case "unsupported_type":
        return respond({ error: result.outcome, type: result.type }, 400);
    }
  } catch {
    return serverError("issue");
  }
}

export async function handleTesterRevoke(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: TesterDeps = {},
): Promise<Response> {
  if (!(await isTesterAdminAuthorized(request, env))) return unauthorized();
  const body = await readBody(request, validateRevokeRequest);
  if (!body.ok) return body.response;

  try {
    const result = await revokeGrant(body.value, { kv: env.LICENSE_KV, now: nowOf(deps) });
    switch (result.outcome) {
      case "revoked":
        return respond({ status: "revoked", grant: result.grant }, 200);
      case "already_revoked":
        return respond({ error: result.outcome, grant: result.grant }, 409);
      case "not_found":
        return respond({ error: result.outcome }, 404);
    }
  } catch {
    return serverError("revoke");
  }
}

export async function handleTesterGrants(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: TesterDeps = {},
): Promise<Response> {
  if (!(await isTesterAdminAuthorized(request, env))) return unauthorized();
  const query = validateGrantsQuery(new URL(request.url).searchParams);
  if (!query.ok) return respond({ error: query.error, field: query.field }, 400);
  try {
    const result = await listGrants(query.value, { kv: env.LICENSE_KV, now: nowOf(deps) });
    return respond(result, 200);
  } catch {
    return serverError("grants");
  }
}
