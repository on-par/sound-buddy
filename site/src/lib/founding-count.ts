// Live Founding availability (#1170) — fetched client-side from the Worker's
// GET /api/stripe/founding-count and rendered on the pricing section.
//
// The Worker sends `{ status: 'some_left' | 'sold_out' }` and nothing else: no
// cap, sold, or remaining count reaches the browser, so the page can make no
// scarcity claim beyond "some left" or "sold out" against the real cap.
//
// Deploy-order safety: the site and the Worker deploy separately, in either
// order. The previous Worker sent `{ sold, cap, remaining }`; the parser maps
// that shape to a status too, so the page works against either Worker.

/** Same-origin endpoint (Worker owns soundbuddy.online/api/stripe/*). */
export const FOUNDING_COUNT_ENDPOINT = '/api/stripe/founding-count';

export type FoundingStatus = 'some_left' | 'sold_out';

export interface FoundingCountResponse {
  status: FoundingStatus;
}

const isFoundingStatus = (v: unknown): v is FoundingStatus =>
  v === 'some_left' || v === 'sold_out';

const isFiniteNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/** Status from the previous Worker's `{ sold, cap, remaining }` body, else null. */
function statusFromCounts(body: Record<string, unknown>): FoundingStatus | null {
  const { sold, cap, remaining } = body;
  if (!isFiniteNumber(sold) || !isFiniteNumber(cap) || !isFiniteNumber(remaining)) return null;
  return remaining > 0 ? 'some_left' : 'sold_out';
}

/** Validate an unknown fetched body into a FoundingCountResponse, else null.
 *  Accepts the status-only body or the previous numeric one; only `status` is
 *  kept and every count is dropped. */
export function parseFoundingCount(data: unknown): FoundingCountResponse | null {
  if (typeof data !== 'object' || data === null) return null;
  const body = data as Record<string, unknown>;
  const status = isFoundingStatus(body.status) ? body.status : statusFromCounts(body);
  return status ? { status } : null;
}

/** Numberless scarcity line: "some left" or sold out. */
export function foundingRemainingLabel(count: FoundingCountResponse): string {
  if (count.status === 'sold_out') {
    return 'Founding is sold out.';
  }
  return 'Some founding licenses are still left.';
}

/** Fetch the scarcity line, or null when there is no trustworthy answer. Every
 *  failure warns once with the HTTP status or error name, never a body. */
export async function loadFoundingLabel(
  fetchImpl: typeof fetch,
  warn: (line: string) => void,
): Promise<string | null> {
  try {
    const res = await fetchImpl(FOUNDING_COUNT_ENDPOINT);
    if (!res.ok) {
      warn(`[founding-count] HTTP ${res.status}`);
      return null;
    }
    const count = parseFoundingCount(await res.json());
    if (!count) {
      warn(`[founding-count] HTTP ${res.status} unrecognized body`);
      return null;
    }
    return foundingRemainingLabel(count);
  } catch (err) {
    warn(`[founding-count] ${err instanceof Error ? err.name : 'unknown error'}`);
    return null;
  }
}
