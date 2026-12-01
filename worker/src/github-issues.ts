// GitHub issue filing for feedback ingest events (#930, epic #927). Since
// ADR-0164 this path is behind the default-off FEEDBACK_GITHUB_ISSUES_ENABLED
// flag; the private Linear ticket (linear.ts) is the system of record.
//
// SECURITY (normative): never log event bodies, messages, or the issue body —
// only outcomes and HTTP status. NOTE: on-par/sound-buddy is a PUBLIC repo, so
// the issue body is a publication surface: contactEmail must never appear in it.

import type { Env } from "./index";
import type { FeedbackEvent } from "./handlers/ingest";
import { buildFeedbackTitle, codeFence, inlineCode } from "./feedback-format";

const GITHUB_ISSUES_REPO = "on-par/sound-buddy";
const GITHUB_ISSUES_API_URL = `https://api.github.com/repos/${GITHUB_ISSUES_REPO}/issues`;
const FEEDBACK_ISSUE_ASSIGNEE = "patrob";
// `epic:feedback` already exists on the repo — do NOT invent a new label name,
// because the issues API silently creates unknown labels.
const FEEDBACK_ISSUE_LABELS = ["epic:feedback"];
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "sound-buddy-api"; // GitHub rejects requests with no User-Agent
const GITHUB_REQUEST_TIMEOUT_MS = 5_000;

/** The only value of FEEDBACK_GITHUB_ISSUES_ENABLED that turns GitHub filing on. */
const FLAG_ON_VALUE = "1";

/** ADR-0164: public GitHub filing is opt-in. Default OFF — only the exact value
 * "1" enables it; unset, empty, or anything else leaves it off. */
export function isFeedbackGitHubIssuesEnabled(env: Env): boolean {
  return env.FEEDBACK_GITHUB_ISSUES_ENABLED === FLAG_ON_VALUE;
}

/** The subset of the GitHub create-issue payload this Worker sends. */
export interface GitHubIssueRequest {
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
}

export interface CreateFeedbackIssueParams {
  /** Already redacted by `redactIngestEvent`. */
  event: FeedbackEvent;
  /** Server-assigned receipt timestamp, ISO. */
  receivedAt: string;
}

/** Injectable seam so tests never hit the network. Defaults to the global fetch. */
export interface GitHubIssueDeps {
  fetch?: typeof fetch;
}

/** `ok: false` means the caller must fall back to EVENTS_KV. */
export interface CreateFeedbackIssueResult {
  ok: boolean;
  /** Present only on success; safe to log (an issue number is not event content). */
  issueNumber?: number;
}

// The issue body is rendered as GitHub-flavored Markdown on a PUBLIC repo, and
// every field is unauthenticated user input — so the message and log are
// fenced and the short fields are inline code (see feedback-format.ts), which
// defeats @mention spam, injected links, and fake metadata.
function buildIssueBody(event: FeedbackEvent, receivedAt: string): string {
  const metadata = [
    `- Category: ${event.category ?? "other"}`,
    `- App version: ${inlineCode(event.appVersion)}`,
    ...(event.osVersion !== undefined ? [`- macOS version: ${inlineCode(event.osVersion)}`] : []),
    ...(event.platform !== undefined ? [`- Platform: ${inlineCode(event.platform)}`] : []),
    `- Received: ${receivedAt}`,
    `- Reply address: ${event.contactEmail !== undefined ? "provided" : "not provided"}`,
  ];

  const diagnostics =
    event.diagnosticLog !== undefined
      ? [
          "",
          "<details><summary>Diagnostic log</summary>",
          "",
          codeFence(event.diagnosticLog),
          "",
          "</details>",
        ]
      : [];

  return [
    "### Feedback",
    "",
    codeFence(event.message),
    ...diagnostics,
    "",
    "---",
    "",
    ...metadata,
    "",
    "Filed automatically by the Sound Buddy ingest Worker (#930).",
  ].join("\n");
}

/** Pure title/body builder — no I/O — so formatting is unit-testable without the network. */
export function buildFeedbackIssue(event: FeedbackEvent, receivedAt: string): GitHubIssueRequest {
  return {
    title: buildFeedbackTitle(event),
    body: buildIssueBody(event, receivedAt),
    labels: [...FEEDBACK_ISSUE_LABELS],
    assignees: [FEEDBACK_ISSUE_ASSIGNEE],
  };
}

/**
 * File a feedback event as a GitHub issue on the public `on-par/sound-buddy`
 * repo. Mirrors `sendLicenseEmail` in `delivery.ts`: try/catch around the
 * whole body, `{ ok }` return, outcome-only logging, never throws. Callers
 * must fall back to `EVENTS_KV` on `ok: false`.
 */
export async function createFeedbackIssue(
  env: Env,
  params: CreateFeedbackIssueParams,
  deps: GitHubIssueDeps = {},
): Promise<CreateFeedbackIssueResult> {
  try {
    if (!env.GITHUB_ISSUES_TOKEN) {
      console.error("feedback issue: GITHUB_ISSUES_TOKEN not configured — falling back to KV");
      return { ok: false };
    }

    const issue = buildFeedbackIssue(params.event, params.receivedAt);
    const res = await (deps.fetch ?? fetch)(GITHUB_ISSUES_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_ISSUES_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": GITHUB_USER_AGENT,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(issue),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.error("feedback issue create failed", { status: res.status });
      return { ok: false };
    }

    const created = (await res.json()) as { number?: number };
    console.log("feedback issue created", { number: created.number });
    return { ok: true, ...(typeof created.number === "number" ? { issueNumber: created.number } : {}) };
  } catch {
    console.error("feedback issue create failed", { status: undefined });
    return { ok: false };
  }
}
