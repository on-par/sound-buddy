# Feedback ingest files a private Linear ticket; public GitHub filing is a default-off flag and the reply address never reaches KV (supersedes ADR-0064 and ADR-0065)

- Status: Accepted
- Date: 2026-12-01

## Context

ADR-0064 made `POST /api/ingest` file every feedback submission as an issue on the PUBLIC
`on-par/sound-buddy` repository, with `EVENTS_KV` as a fallback store. ADR-0065 then let
the opt-in diagnostic log travel inline and be published in that public issue body. Both
records name the cost of a public destination: everything a user sends is world-readable
and indexable forever, redaction is regex-based and incomplete by construction, and the
consented `contactEmail` reply address could never go in the ticket — so it was parked in
`EVENTS_KV`, a namespace nobody reads, which made replying to a user impractical.

Sound Buddy is a paid, apps-only product (Mac/iOS). Feedback is a support channel, not a
public bug tracker, and the team's triage queue lives in Linear. Three forces shape this
change. First, the destination must be private so the reply address and the diagnostic
log can sit next to the message. Second, the unauthenticated-endpoint bounds from
ADR-0064 (body size, per-IP rate limits, strict schemas, a 10-character message floor)
still apply — and a receipt email to a submitted address makes the endpoint able to send
mail to any address, which needs its own guardrail. Third, an upstream outage must still never lose a
submission: the Worker keeps a copy and tells the app to keep the note so the user can
retry.

## Decision

For `type: "feedback"` events, `handleIngestEvent` calls `createLinearFeedbackIssue`
(`worker/src/linear.ts`) synchronously after redaction. It uses the Linear GraphQL API with
`LINEAR_API_KEY` and files into the team `LINEAR_TEAM_ID`. One lookup query resolves the
`sb-feedback` label and the team's `Triage` workflow state **by name** on every call (a
team-owned label wins over a workspace-wide one of the same name; another team's label
never counts; the state name match is case-insensitive). A second call runs `issueCreate`
with that label and state. If the key or team id is unset, the lookup fails, the label or
state is missing, or the create fails, the module logs an actionable, outcome-only line and
returns `ok: false`. It never throws. On success the 202 body gains
`ticket: { id, identifier }` (for example `SB-123`).

The ticket body (`buildLinearFeedbackIssue`, pure) carries the redacted message, category,
appVersion, osVersion, platform, receivedAt, the redacted diagnostic log, and the
`contactEmail` reply address. Free text stays fenced and short fields stay in inline code
(`worker/src/feedback-format.ts`, shared with the GitHub path). The builder takes an
optional `extraLines` list, appended after the diagnostic log. It is the seam for later
attachments such as an audio link.

ADR-0065's redaction and bounds discipline carries forward unchanged. The diagnostic log is
read in the main process, tail-bounded, redacted on the client, re-redacted by the server's
`redactText`, and capped on both sides (8000 / 8192 characters). Only the publication
target changes: from a public issue to a private ticket.

When a submission carries a `contactEmail` and the Linear ticket was created, the Worker
sends a best-effort receipt via the Resend HTTP API (`RESEND_API_KEY`), from
`env.SUPPORT_EMAIL`, with the ticket identifier as the ticket number
(`worker/src/feedback-receipt.ts`). The receipt's only variable is the identifier. It
never echoes submitted text, so the endpoint cannot be used to relay attacker-chosen
content to a third party's inbox. A failed receipt is logged and never changes the 202.
No receipt is sent when no Linear ticket exists. The receipt is default off: it is sent
only when the `FEEDBACK_RECEIPT_ENABLED` var is exactly `"true"` and `RESEND_API_KEY` is
set. `RESEND_API_KEY` already exists for license email, so without this gate the
unapproved placeholder copy would go out as soon as Linear is provisioned.

Public GitHub filing (`createFeedbackIssue`, ADR-0064's mechanics unchanged) is kept but
moves behind `FEEDBACK_GITHUB_ISSUES_ENABLED`, **default OFF**: only the exact value `"1"`
turns it on. When on, it runs alongside the Linear call, and the GitHub body still never
contains the reply address.

`EVENTS_KV` stays the fallback. A feedback event is written there only when no destination
accepted it (Linear failed and GitHub was off or also failed), with the existing key and
90-day TTL. **The KV copy is rebuilt without `contactEmail`.** The reply address now exists
only in the private ticket, and on fallback it is dropped rather than stored. After that
write the Worker returns `503 { error: "feedback_unavailable" }`, so the app keeps the note
in the dialog and the user can retry. A retry can leave a duplicate KV copy; that is
accepted. A failed KV write is logged by error name and still returns the 503. When GitHub
filing is on and succeeded but Linear failed, the response stays 202 with no KV write.

The feedback-only rate limit (`rl:ingest:feedback:<ip>`, one per 60 s) and the shared
30-per-60 s bucket are unchanged. The feedback limit is checked before any Linear, Resend,
or GitHub call.

This record supersedes ADR-0064 (public GitHub issue as the system of record, and
contactEmail retained in KV) and ADR-0065 (the diagnostic log published in the public
issue body).

## Consequences

Positive: feedback, its diagnostic context, and the user's reply address land in one
private ticket in the team's real triage queue. The user gets a ticket number to quote.
Nothing a user sends is published by default. The reply address no longer sits unread in
a KV namespace. Resolving the label and state by name means a renamed id or a recreated
label needs no deploy. The pure builders (`buildLinearFeedbackIssue`, `pickIntakeIds`,
`buildFeedbackReceiptEmail`) are unit-testable without the network. An unprovisioned
deploy keeps a KV copy of each note, minus the reply address, and answers 503 so the user
keeps the note and can retry.

Negative: a feedback submission now costs two synchronous Linear round trips, plus a
Resend call when a reply address is present, so `/api/ingest` is slower for feedback. Id
resolution is not cached. If the label or Triage state is missing or renamed, every
submission gets a 503 (with a KV copy) until someone fixes Linear. The log line says what
to create, but nobody is paged. The KV copy holds no reply address by design, so a note
that only ever reached KV cannot be answered unless the user retries once Linear works. The receipt makes the unauthenticated endpoint able to email any address at
up to one message per minute per client IP. The fixed, echo-free content and the
existing per-IP limit are the only guards against abuse. The in-app diagnostic-log
disclosure copy, which says the log "is posted to a public GitHub issue", is now
inaccurate and must be updated by a follow-up app change.

## References

- [ADR-0064 — Feedback ingest files a public GitHub issue synchronously; EVENTS_KV is a fallback store only](0064-feedback-ingest-files-a-public-github-issue-synchronously-events-kv-is-a-fallback-store-only.md) — superseded by this record
- [ADR-0065 — The feedback diagnostic log travels inline as a doubly-redacted, doubly-bounded tail and is published in the public issue body](0065-the-feedback-diagnostic-log-travels-inline-as-a-doubly-redacted-doubly-bounded-tail-and-is-published-in-the-public-issue-body.md) — superseded by this record
- [Linear GraphQL API](https://developers.linear.app/docs/graphql/working-with-the-graphql-api)
- [Resend — Send email](https://resend.com/docs/api-reference/emails/send-email)
