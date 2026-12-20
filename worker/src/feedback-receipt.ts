// Feedback receipt email (ADR-0164): when a feedback submission carries a
// contactEmail and its Linear ticket was created, tell the submitter the
// ticket number. Default OFF: nothing is sent unless FEEDBACK_RECEIPT_ENABLED
// is exactly "true" AND RESEND_API_KEY is set, so the placeholder copy below
// cannot reach a user before it is approved.
//
// SECURITY (normative): never log the recipient address, the email body, or
// RESEND_API_KEY — outcome/status only. `/api/ingest` is unauthenticated, so
// anyone can make this Worker email any address: the receipt therefore never
// echoes submitted text, and its only variable is the Linear identifier.

import type { Env } from "./index";
import { escapeHtml } from "./http";

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const RESEND_REQUEST_TIMEOUT_MS = 5_000;
/** Replaced with the Linear identifier (e.g. SB-123) in every placeholder below. */
const TICKET_TOKEN = "{ticket}";
/** The only value of FEEDBACK_RECEIPT_ENABLED that turns receipts on. */
const RECEIPT_FLAG_ON_VALUE = "true";

/** Default OFF — only the exact value "true" enables the receipt; unset,
 * empty, or anything else leaves it off. Mirrors isFeedbackGitHubIssuesEnabled. */
export function isFeedbackReceiptEnabled(env: Env): boolean {
  return env.FEEDBACK_RECEIPT_ENABLED === RECEIPT_FLAG_ON_VALUE;
}

// ---- Copy that needs Patrick OK (placeholders; see ADR-0164) ----

/** Display name on the From line; the address is env.SUPPORT_EMAIL. */
export const PLACEHOLDER_FEEDBACK_RECEIPT_FROM_NAME = "Sound Buddy Support";

export const PLACEHOLDER_FEEDBACK_RECEIPT_SUBJECT = `We got your feedback (${TICKET_TOKEN})`;

/** One entry per paragraph. */
export const PLACEHOLDER_FEEDBACK_RECEIPT_PARAGRAPHS: readonly string[] = [
  "Hi,",
  `Thanks for your feedback on Sound Buddy. We saved it as ticket ${TICKET_TOKEN}.`,
  "If you want to add more detail, reply to this email and keep the ticket number in the subject.",
  "Patrick, Sound Buddy",
];

// ---- end placeholder copy ----

function fillTicket(template: string, ticketIdentifier: string): string {
  return template.split(TICKET_TOKEN).join(ticketIdentifier);
}

/** Pure subject/text/html builder. Its only input is the ticket identifier —
 * by construction no submitted text can reach the email. */
export function buildFeedbackReceiptEmail(ticketIdentifier: string): {
  subject: string;
  text: string;
  html: string;
} {
  const paragraphs = PLACEHOLDER_FEEDBACK_RECEIPT_PARAGRAPHS.map((p) => fillTicket(p, ticketIdentifier));
  return {
    subject: fillTicket(PLACEHOLDER_FEEDBACK_RECEIPT_SUBJECT, ticketIdentifier),
    text: paragraphs.join("\n\n"),
    html: paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join(""),
  };
}

export interface SendFeedbackReceiptParams {
  /** The submitter's validated contactEmail. Never logged. */
  to: string;
  /** Linear identifier, e.g. "SB-123". */
  ticketIdentifier: string;
}

/** Injectable seam so tests never hit the network. Defaults to the global fetch. */
export interface FeedbackReceiptDeps {
  fetch?: typeof fetch;
}

/** Best-effort, mirrors `sendLicenseEmail`: never throws, outcome-only logs.
 * The result is informational; callers must not fail the request on it. */
export async function sendFeedbackReceipt(
  env: Env,
  params: SendFeedbackReceiptParams,
  deps: FeedbackReceiptDeps = {},
): Promise<{ ok: boolean }> {
  try {
    if (!isFeedbackReceiptEnabled(env)) {
      // Expected default state, not an error.
      console.log('feedback receipt: skipped — FEEDBACK_RECEIPT_ENABLED is not "true"');
      return { ok: false };
    }
    if (!env.RESEND_API_KEY) {
      console.error("feedback receipt: RESEND_API_KEY not configured — set the Worker secret to send receipts");
      return { ok: false };
    }

    const res = await (deps.fetch ?? fetch)(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `${PLACEHOLDER_FEEDBACK_RECEIPT_FROM_NAME} <${env.SUPPORT_EMAIL}>`,
        to: [params.to],
        ...buildFeedbackReceiptEmail(params.ticketIdentifier),
      }),
      signal: AbortSignal.timeout(RESEND_REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.error("feedback receipt send failed", { ticket: params.ticketIdentifier, status: res.status });
      return { ok: false };
    }

    console.log("feedback receipt sent");
    return { ok: true };
  } catch (err) {
    // Error name only (e.g. TimeoutError): the message could echo the recipient.
    console.error("feedback receipt send failed", {
      ticket: params.ticketIdentifier,
      error: err instanceof Error ? err.name : "unknown",
    });
    return { ok: false };
  }
}
