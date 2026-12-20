// Linear ticket filing for feedback ingest events (ADR-0164, supersedes the
// public GitHub path of ADR-0064/0065).
//
// SECURITY (normative): never log event bodies, messages, the reply address,
// the issue description, or LINEAR_API_KEY — only outcomes, HTTP status, and
// the ticket identifier. The Linear workspace is private, so unlike the public
// GitHub issue body, the description may carry the contactEmail reply address.

import type { Env } from "./index";
import type { FeedbackEvent } from "./handlers/ingest";
import { buildFeedbackTitle, codeFence, inlineCode } from "./feedback-format";

export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
/** Label applied to every feedback ticket; resolved by name per request. */
export const LINEAR_FEEDBACK_LABEL_NAME = "sb-feedback";
/** Workflow state feedback tickets land in; resolved by name (case-insensitive). */
export const LINEAR_TRIAGE_STATE_NAME = "Triage";
const LINEAR_REQUEST_TIMEOUT_MS = 5_000;

// One round trip resolves both ids. `issueLabels` (not `team.labels`) so a
// workspace-wide label of the right name also counts; `pickIntakeIds` prefers
// the team's own label when both exist.
const INTAKE_LOOKUP_QUERY = `query FeedbackIntakeIds($teamId: String!, $labelName: String!) {
  team(id: $teamId) { id states { nodes { id name } } }
  issueLabels(filter: { name: { eq: $labelName } }) { nodes { id name team { id } } }
}`;

const ISSUE_CREATE_MUTATION = `mutation FeedbackIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier } }
}`;

export interface LinearFeedbackIssueContent {
  title: string;
  /** Markdown. */
  description: string;
}

export interface LinearFeedbackBodyOptions {
  /**
   * Extra Markdown lines appended after the message and diagnostic log, before
   * the metadata. The seam for later slices (e.g. an audio-clip link). Callers
   * own their own heading and must only pass trusted or already-escaped text.
   */
  extraLines?: readonly string[];
}

/** Pure title/description builder — no I/O. `event` must already be redacted
 * by `redactIngestEvent`. */
export function buildLinearFeedbackIssue(
  event: FeedbackEvent,
  receivedAt: string,
  options: LinearFeedbackBodyOptions = {},
): LinearFeedbackIssueContent {
  const diagnostics =
    event.diagnosticLog !== undefined
      ? ["", "### Diagnostic log", "", codeFence(event.diagnosticLog)]
      : [];
  const extra = options.extraLines?.length ? ["", ...options.extraLines] : [];
  const metadata = [
    `- Category: ${event.category ?? "other"}`,
    `- App version: ${inlineCode(event.appVersion)}`,
    ...(event.osVersion !== undefined ? [`- OS version: ${inlineCode(event.osVersion)}`] : []),
    ...(event.platform !== undefined ? [`- Platform: ${inlineCode(event.platform)}`] : []),
    `- Received: ${receivedAt}`,
    `- Reply address: ${event.contactEmail !== undefined ? inlineCode(event.contactEmail) : "not provided"}`,
  ];

  const description = [
    "### Feedback",
    "",
    codeFence(event.message),
    ...diagnostics,
    ...extra,
    "",
    "---",
    "",
    ...metadata,
    "",
    "Filed automatically by the Sound Buddy ingest Worker (ADR-0164).",
  ].join("\n");

  return { title: buildFeedbackTitle(event), description };
}

/** Shape of the `INTAKE_LOOKUP_QUERY` response `data`. */
export interface LinearIntakeLookup {
  team: { id: string; states: { nodes: Array<{ id: string; name: string }> } } | null;
  issueLabels: { nodes: Array<{ id: string; name: string; team: { id: string } | null }> };
}

export type IntakeIdsResult =
  | { ok: true; labelId: string; stateId: string }
  | { ok: false; missing: "team" | "label" | "state" };

/** Picks the label and Triage-state ids for `teamId` out of a lookup response.
 * Pure. A label owned by the team wins over a workspace-wide one; another
 * team's label never counts (Linear rejects it on issueCreate). */
export function pickIntakeIds(lookup: LinearIntakeLookup, teamId: string): IntakeIdsResult {
  if (!lookup.team) return { ok: false, missing: "team" };

  const labels = lookup.issueLabels.nodes.filter((label) => label.name === LINEAR_FEEDBACK_LABEL_NAME);
  const label =
    labels.find((l) => l.team?.id === teamId) ?? labels.find((l) => l.team === null);
  if (!label) return { ok: false, missing: "label" };

  const wantedState = LINEAR_TRIAGE_STATE_NAME.toLowerCase();
  const state = lookup.team.states.nodes.find((s) => s.name.toLowerCase() === wantedState);
  if (!state) return { ok: false, missing: "state" };

  return { ok: true, labelId: label.id, stateId: state.id };
}

export interface CreateLinearFeedbackIssueParams {
  /** Already redacted by `redactIngestEvent`. */
  event: FeedbackEvent;
  /** Server-assigned receipt timestamp, ISO. */
  receivedAt: string;
  /** Forwarded to `buildLinearFeedbackIssue` — see LinearFeedbackBodyOptions. */
  extraLines?: readonly string[];
}

/** Injectable seam so tests never hit the network. Defaults to the global fetch. */
export interface LinearDeps {
  fetch?: typeof fetch;
}

/** `ok: false` means the caller must fall back to EVENTS_KV. */
export type CreateLinearFeedbackIssueResult =
  | { ok: true; id: string; identifier: string }
  | { ok: false };

interface GraphqlEnvelope<T> {
  data?: T | null;
  errors?: unknown[];
}

/** POSTs one GraphQL operation. Returns `{ data, status }`; `data` is absent on
 * a non-2xx or a response carrying `errors` (Linear reports most failures as
 * 200 + errors).
 * Throws only on network/parse failure — the caller's try/catch owns that. */
async function linearGraphql<T>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ data?: T; status: number }> {
  const res = await fetchImpl(LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: {
      // Linear personal API keys go in Authorization as-is (no Bearer prefix).
      Authorization: apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(LINEAR_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return { status: res.status };
  const envelope = (await res.json()) as GraphqlEnvelope<T>;
  if (envelope.errors?.length || !envelope.data) return { status: res.status };
  return { data: envelope.data, status: res.status };
}

/**
 * File a feedback event as a ticket in the private Linear team `LINEAR_TEAM_ID`,
 * labelled `sb-feedback` and placed in the team's Triage state (both resolved
 * by name on every call). Mirrors `createFeedbackIssue`: try/catch around the
 * whole body, outcome-only logging, never throws. Callers must fall back to
 * `EVENTS_KV` on `ok: false`.
 */
export async function createLinearFeedbackIssue(
  env: Env,
  params: CreateLinearFeedbackIssueParams,
  deps: LinearDeps = {},
): Promise<CreateLinearFeedbackIssueResult> {
  try {
    const apiKey = env.LINEAR_API_KEY;
    const teamId = env.LINEAR_TEAM_ID;
    if (!apiKey || !teamId) {
      console.error(
        "feedback ticket: LINEAR_API_KEY or LINEAR_TEAM_ID not configured — set both Worker secrets; falling back to KV",
      );
      return { ok: false };
    }
    const fetchImpl = deps.fetch ?? fetch;

    const lookup = await linearGraphql<LinearIntakeLookup>(
      apiKey,
      INTAKE_LOOKUP_QUERY,
      { teamId, labelName: LINEAR_FEEDBACK_LABEL_NAME },
      fetchImpl,
    );
    if (!lookup.data) {
      console.error("feedback ticket: Linear id lookup failed — check LINEAR_API_KEY and LINEAR_TEAM_ID", {
        status: lookup.status,
      });
      return { ok: false };
    }

    const ids = pickIntakeIds(lookup.data, teamId);
    if (!ids.ok) {
      console.error(
        `feedback ticket: Linear ${ids.missing} not found — the team needs a "${LINEAR_FEEDBACK_LABEL_NAME}" label and a "${LINEAR_TRIAGE_STATE_NAME}" state; falling back to KV`,
      );
      return { ok: false };
    }

    const content = buildLinearFeedbackIssue(params.event, params.receivedAt, {
      ...(params.extraLines ? { extraLines: params.extraLines } : {}),
    });
    const created = await linearGraphql<{
      issueCreate: { success: boolean; issue: { id: string; identifier: string } | null };
    }>(
      apiKey,
      ISSUE_CREATE_MUTATION,
      {
        input: {
          teamId,
          title: content.title,
          description: content.description,
          labelIds: [ids.labelId],
          stateId: ids.stateId,
        },
      },
      fetchImpl,
    );
    const issue = created.data?.issueCreate.success ? created.data.issueCreate.issue : null;
    if (!issue) {
      console.error("feedback ticket: Linear issueCreate failed — check LINEAR_API_KEY permissions; falling back to KV", {
        status: created.status,
      });
      return { ok: false };
    }

    console.log("feedback ticket created", { identifier: issue.identifier });
    return { ok: true, id: issue.id, identifier: issue.identifier };
  } catch (err) {
    // Error name only (e.g. TimeoutError): the message could echo request data.
    console.error("feedback ticket: Linear request failed — check Linear availability; falling back to KV", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return { ok: false };
  }
}
