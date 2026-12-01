// Shared Markdown helpers for feedback tickets (GitHub #930, Linear ADR-0164).
//
// Every feedback field is unauthenticated user input. A fenced code block (for
// free text) and inline code spans (for short fields) render their contents as
// literal text, so a submitter can't inject @mentions, links, headings, or
// fake "---"-delimited metadata into a ticket a human will triage.

import type { FeedbackEvent } from "./handlers/ingest";

export const MAX_FEEDBACK_TITLE_LENGTH = 80;
const TITLE_ELLIPSIS = "…";
const MIN_CODE_FENCE_LENGTH = 3;

function longestBacktickRun(text: string): number {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}

/** Wraps `text` in a code fence long enough that no backtick run inside
 * `text` can prematurely close it. */
export function codeFence(text: string): string {
  const fence = "`".repeat(Math.max(MIN_CODE_FENCE_LENGTH, longestBacktickRun(text) + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** Wraps `text` in an inline code span, widening the delimiter past any
 * backticks it contains so it can't break out of the span. */
export function inlineCode(text: string): string {
  const delimiter = "`".repeat(longestBacktickRun(text) + 1);
  const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${delimiter}${padding}${text}${padding}${delimiter}`;
}

/** `Feedback (<category>): <whitespace-collapsed snippet>`, bounded to
 * MAX_FEEDBACK_TITLE_LENGTH characters. Internal triage text, not user copy. */
export function buildFeedbackTitle(event: FeedbackEvent): string {
  const category = event.category ?? "other";
  const snippet = event.message.replace(/\s+/g, " ").trim();
  const prefix = `Feedback (${category}): `;
  const maxSnippetLength = MAX_FEEDBACK_TITLE_LENGTH - prefix.length;
  const truncatedSnippet =
    snippet.length > maxSnippetLength
      ? `${snippet.slice(0, maxSnippetLength - TITLE_ELLIPSIS.length)}${TITLE_ELLIPSIS}`
      : snippet;
  return `${prefix}${truncatedSnippet}`;
}
