// Pure, testable core of the waitlist signup form (#598). The DOM wiring in
// WaitlistHome.astro's <script> tag only calls these — same "extract the logic,
// test the function" pattern as founding-urgency.ts's remainingLabel.
export const WAITLIST_ENDPOINT = '/api/waitlist';

// Wired to soundbuddy.online/api/waitlist via a Cloudflare custom-domain route
// straight to the API worker (worker/wrangler.jsonc), bypassing the site's own
// assets worker — this relative fetch resolves correctly in production.

export const WAITLIST_SUCCESS_MESSAGE =
  "You're on the list. We'll email you the moment early access opens.";

export const IOS_NOTIFY_SUCCESS_MESSAGE =
  "You're on the list. We'll email you when you can join the TestFlight beta.";

export const WAITLIST_ERROR_MESSAGE =
  "That didn't go through. Try again, or email support@soundbuddy.online.";

export const WAITLIST_INVALID_EMAIL_MESSAGE =
  "That email address doesn't look right. Check it and try again.";

export const WAITLIST_RATE_LIMIT_MESSAGE =
  'Too many signups from your network just now. Wait a minute, then try again.';

const HTTP_BAD_REQUEST = 400;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

export interface WaitlistPayload {
  email: string;
  churchName?: string;
}

export interface WaitlistOutcome {
  state: 'success' | 'error';
  message: string;
}

/** Trims both fields and omits churchName when blank — mirrors the worker's optional-field contract (worker/src/handlers/waitlist.ts). */
export function buildWaitlistPayload(email: string, churchName: string): WaitlistPayload {
  const trimmedChurchName = churchName.trim();
  return {
    email: email.trim(),
    ...(trimmedChurchName ? { churchName: trimmedChurchName } : {}),
  };
}

function errorField(body: unknown): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>).field : undefined;
}

export function waitlistOutcome(
  status: number | null,
  body: unknown,
  successMessage: string = WAITLIST_SUCCESS_MESSAGE,
): WaitlistOutcome {
  if (status !== null && status >= HTTP_OK_MIN && status <= HTTP_OK_MAX) {
    return { state: 'success', message: successMessage };
  }
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return { state: 'error', message: WAITLIST_RATE_LIMIT_MESSAGE };
  }
  if (status === HTTP_BAD_REQUEST && errorField(body) === 'email') {
    return { state: 'error', message: WAITLIST_INVALID_EMAIL_MESSAGE };
  }
  return { state: 'error', message: WAITLIST_ERROR_MESSAGE };
}

export async function submitWaitlist(
  fetchImpl: typeof fetch,
  email: string,
  churchName: string,
  successMessage: string = WAITLIST_SUCCESS_MESSAGE,
): Promise<WaitlistOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(WAITLIST_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildWaitlistPayload(email, churchName)),
    });
  } catch {
    return waitlistOutcome(null, null, successMessage);
  }
  const body: unknown = await response.json().catch(() => null);
  return waitlistOutcome(response.status, body, successMessage);
}
