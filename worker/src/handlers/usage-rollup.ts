// `GET /api/usage/funnel` (v0.9.18) — private, authenticated read path over
// the usage signals /api/ingest stores in EVENTS_KV. Lists the telemetry keys
// (their compact metadata rides on each key, so no per-event `get`), and
// returns weekly funnel snapshots (usage-funnel.ts) as counts and rates only —
// never an install id, session id, or raw event.
//
// Auth mirrors the waitlist admin endpoints (#642): a shared-secret bearer
// token compared by SHA-256 digest. The secret lives in the
// USAGE_ADMIN_TOKEN binding (`wrangler secret put USAGE_ADMIN_TOKEN`); unset
// means the endpoint is disabled (always 401).
//
// SECURITY: never log the token, install ids, or KV values — outcomes/counts only.

import { json } from "../http";
import { sha256Hex } from "../license-sign";
import type { Env } from "../index";
import type { UsageEventMetadata } from "./ingest";
import { weeklyUsageFunnels, type FunnelEvent } from "../usage-funnel";

const BEARER_PREFIX = "Bearer ";
const TELEMETRY_KEY_PREFIX = "ingest:telemetry:";
const KV_LIST_PAGE_SIZE = 1000; // Cloudflare's per-call maximum
// Bounds KV list subrequests per call (Workers caps subrequests per
// invocation). 400 pages = 400k events, far beyond current volume; past it
// the response says `truncated: true` instead of failing.
const MAX_LIST_PAGES = 400;
export const DEFAULT_WEEKS = 1;
// 8 weekly snapshots × a 28-day window reach back 77 days — inside the
// 90-day EVENTS_KV TTL, so every snapshot sees a complete window.
export const MAX_WEEKS = 8;

/** Injectable seam so tests never depend on the wall clock. */
export interface UsageRollupDeps {
  now?: () => Date;
}

/** Shared-secret bearer check against USAGE_ADMIN_TOKEN, compared by SHA-256
 * digest so a plain string compare never touches the raw token. */
export async function isUsageAdminAuthorized(request: Request, env: Env): Promise<boolean> {
  if (!env.USAGE_ADMIN_TOKEN) {
    console.error(
      "usage rollup: USAGE_ADMIN_TOKEN not configured — set it with `wrangler secret put USAGE_ADMIN_TOKEN`",
    );
    return false;
  }
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  const presented = header.slice(BEARER_PREFIX.length);
  return (await sha256Hex(presented)) === (await sha256Hex(env.USAGE_ADMIN_TOKEN));
}

type QueryResult =
  | { ok: true; weeks: number; asOf: Date | null }
  | { ok: false; field: string };

/** `weeks` (integer 1..MAX_WEEKS, default 1) and `asOf` (ISO timestamp,
 * default now). Anything else is a 400 naming the bad parameter. */
export function parseRollupQuery(url: URL): QueryResult {
  const rawWeeks = url.searchParams.get("weeks");
  let weeks = DEFAULT_WEEKS;
  if (rawWeeks !== null) {
    if (!/^\d+$/.test(rawWeeks)) return { ok: false, field: "weeks" };
    weeks = Number.parseInt(rawWeeks, 10);
    if (weeks < 1 || weeks > MAX_WEEKS) return { ok: false, field: "weeks" };
  }
  const rawAsOf = url.searchParams.get("asOf");
  let asOf: Date | null = null;
  if (rawAsOf !== null) {
    const ms = Date.parse(rawAsOf);
    if (Number.isNaN(ms)) return { ok: false, field: "asOf" };
    asOf = new Date(ms);
  }
  return { ok: true, weeks, asOf };
}

/** Server receipt time embedded in an `ingest:telemetry:<receivedAt>:<id>` key. */
export function receivedAtFromKey(key: string): string | null {
  if (!key.startsWith(TELEMETRY_KEY_PREFIX)) return null;
  const rest = key.slice(TELEMETRY_KEY_PREFIX.length);
  const cut = rest.lastIndexOf(":");
  return cut > 0 ? rest.slice(0, cut) : null;
}

function isUsageMetadata(value: unknown): value is UsageEventMetadata {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return typeof m.n === "string" && typeof m.i === "string" && typeof m.t === "string";
}

interface ScanResult {
  events: FunnelEvent[];
  scannedKeys: number;
  keysWithoutMetadata: number;
  truncated: boolean;
}

/** Pages through every telemetry key in EVENTS_KV, turning each key's
 * metadata into a FunnelEvent. Keys written before metadata existed are
 * counted, not fetched. */
export async function scanUsageEvents(kv: KVNamespace): Promise<ScanResult> {
  const events: FunnelEvent[] = [];
  let scannedKeys = 0;
  let keysWithoutMetadata = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await kv.list<UsageEventMetadata>({
      prefix: TELEMETRY_KEY_PREFIX,
      limit: KV_LIST_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    for (const key of result.keys) {
      scannedKeys++;
      const receivedAt = receivedAtFromKey(key.name);
      if (!receivedAt || !isUsageMetadata(key.metadata)) {
        keysWithoutMetadata++;
        continue;
      }
      const m = key.metadata;
      events.push({
        name: m.n,
        installId: m.i,
        occurredAt: m.t,
        receivedAt,
        ...(m.p ? { props: m.p } : {}),
      });
    }
    if (result.list_complete) return { events, scannedKeys, keysWithoutMetadata, truncated: false };
    cursor = result.cursor;
  }
  return { events, scannedKeys, keysWithoutMetadata, truncated: true };
}

/** Handle `GET /api/usage/funnel?weeks=N&asOf=ISO`. */
export async function handleUsageFunnel(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: UsageRollupDeps = {},
): Promise<Response> {
  if (!(await isUsageAdminAuthorized(request, env))) {
    return json({ error: "unauthorized" }, 401);
  }
  const query = parseRollupQuery(new URL(request.url));
  if (!query.ok) return json({ error: "invalid_query", field: query.field }, 400);

  const asOf = query.asOf ?? (deps.now ?? (() => new Date()))();
  const scan = await scanUsageEvents(env.EVENTS_KV);
  const weeks = weeklyUsageFunnels(scan.events, asOf, query.weeks);
  console.log(
    `usage rollup: scanned=${scan.scannedKeys} withoutMetadata=${scan.keysWithoutMetadata} truncated=${scan.truncated}`,
  );
  return json(
    {
      asOf: asOf.toISOString(),
      weeks,
      scannedEvents: scan.scannedKeys,
      eventsWithoutMetadata: scan.keysWithoutMetadata,
      truncated: scan.truncated,
    },
    200,
    { "cache-control": "no-store" },
  );
}
