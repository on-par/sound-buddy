// `GET /api/stripe/founding-count` (#1170) — live founding-license sold count
// for the marketing site's Founding tier display.
//
// REFUNDS: a fully refunded Founding session (revocation.ts) stops counting, so
// its seat is available again. Partial refunds keep the seat (see
// `isFullRefund`). The refund handler purges this endpoint's cached response so
// the drop shows promptly; `cache.delete` is per-colo, so other edges can serve
// the old count for at most FOUNDING_COUNT_CACHE_SECONDS.
//
// SECURITY (normative): counts KV key names only via `list()`. Never reads or
// logs a `sess:` record's value (email, key hash) — the response exposes only
// aggregate counts.

import { json } from "../http";
import { SESSION_RECORD_PREFIX } from "./checkout-completed";
import { listRevokedSessionIds } from "../revocation";
import type { Env } from "../index";

/** Edge-cache TTL for the founding count — bounds KV reads to ~1/min per edge. */
export const FOUNDING_COUNT_CACHE_SECONDS = 60;

/** Injectable cache seam so tests never depend on the Workers `caches` global. */
export interface FoundingCountDeps {
  cache?: Pick<Cache, "match" | "put">;
}

/* c8 ignore start -- caches.default is a Workers-only global; tests inject deps.cache */
function defaultCache(): Pick<Cache, "match" | "put"> {
  return caches.default;
}
/* c8 ignore stop */

/** Path of the founding-count endpoint — also its canonical cache key path. */
export const FOUNDING_COUNT_PATH = "/api/stripe/founding-count";

/** Canonical cache key for the founding count on `origin` (no query string). */
export function foundingCountCacheKey(origin: string): Request {
  return new Request(new URL(FOUNDING_COUNT_PATH, origin).toString(), { method: "GET" });
}

/** Count minted founding session records by paging LICENSE_KV list() over the
 *  `sess:` prefix, minus sessions revoked by a full refund. Counts key names
 *  only — never reads (or logs) values. */
export async function countFoundingKeys(kv: KVNamespace): Promise<number> {
  const revoked = await listRevokedSessionIds(kv);
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({
      prefix: SESSION_RECORD_PREFIX,
      ...(cursor ? { cursor } : {}),
    });
    for (const { name } of page.keys) {
      if (!revoked.has(name.slice(SESSION_RECORD_PREFIX.length))) count += 1;
    }
    if (page.list_complete) return count;
    cursor = page.cursor;
  }
}

/** GET /api/stripe/founding-count → { sold, cap, remaining }. Cache-first so a
 *  burst of page loads shares one KV count per TTL window. */
export async function handleFoundingCount(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: FoundingCountDeps = {},
): Promise<Response> {
  const cache = deps.cache ?? defaultCache();
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });

  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const sold = await countFoundingKeys(env.LICENSE_KV);
  const parsedCap = Number.parseInt(env.FOUNDING_CAP, 10);
  const cap = Number.isFinite(parsedCap) && parsedCap >= 0 ? parsedCap : 0;
  const remaining = Math.max(0, cap - sold);

  const response = json(
    { sold, cap, remaining },
    200,
    { "cache-control": `public, max-age=${FOUNDING_COUNT_CACHE_SECONDS}` },
  );
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
