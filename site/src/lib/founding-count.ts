// Live Founding availability (#1170) — fetched client-side from the Worker's
// GET /api/stripe/founding-count and rendered on the pricing section.
//
// The Worker sends `{ status: 'some_left' | 'sold_out' }` and nothing else: no
// cap, sold, or remaining count reaches the browser, so the page can make no
// scarcity claim beyond "some left" or "sold out" against the real cap.

/** Same-origin endpoint (Worker owns soundbuddy.online/api/stripe/*). */
export const FOUNDING_COUNT_ENDPOINT = '/api/stripe/founding-count';

export type FoundingStatus = 'some_left' | 'sold_out';

export interface FoundingCountResponse {
  status: FoundingStatus;
}

const isFoundingStatus = (v: unknown): v is FoundingStatus =>
  v === 'some_left' || v === 'sold_out';

/** Validate an unknown fetched body into a FoundingCountResponse, else null.
 *  Only `status` is kept; any other field is dropped. */
export function parseFoundingCount(data: unknown): FoundingCountResponse | null {
  if (typeof data !== 'object' || data === null) return null;
  const { status } = data as Record<string, unknown>;
  return isFoundingStatus(status) ? { status } : null;
}

/** Numberless scarcity line: "some left" or sold out. */
export function foundingRemainingLabel(count: FoundingCountResponse): string {
  if (count.status === 'sold_out') {
    return 'Founding is sold out.';
  }
  return 'Some founding licenses are still left.';
}
