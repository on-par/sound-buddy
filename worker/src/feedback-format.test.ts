import { describe, expect, it } from "vitest";
import { buildFeedbackTitle, codeFence, inlineCode, MAX_FEEDBACK_TITLE_LENGTH } from "./feedback-format";
import type { FeedbackEvent } from "./handlers/ingest";

const event = (overrides: Partial<FeedbackEvent> = {}): FeedbackEvent => ({
  type: "feedback",
  appVersion: "1.2.3",
  message: "the meter freezes after a few minutes",
  ...overrides,
});

describe("codeFence", () => {
  it("wraps text in a fence of at least three backticks", () => {
    const fenced = codeFence("hello");
    const lines = fenced.split("\n");
    expect(lines[1]).toBe("hello");
    expect(lines[0]).toMatch(/^`{3,}$/);
    expect(lines[2]).toBe(lines[0]);
  });

  it("uses a fence longer than any backtick run inside the text", () => {
    const text = "a ````` b";
    const [opening] = codeFence(text).split("\n");
    expect(opening!.length).toBeGreaterThan(5);
  });
});

describe("inlineCode", () => {
  it("wraps plain text in a single-backtick span", () => {
    expect(inlineCode("1.2.3")).toBe("`1.2.3`");
  });

  it("widens the delimiter past an inner backtick run and pads an edge backtick", () => {
    const span = inlineCode("`x``");
    expect(span.startsWith("``` ")).toBe(true);
    expect(span.endsWith(" ```")).toBe(true);
    expect(span).toContain("`x``");
  });
});

describe("buildFeedbackTitle", () => {
  it("names the category and carries the message snippet", () => {
    const title = buildFeedbackTitle(event({ category: "idea" }));
    expect(title).toContain("idea");
    expect(title).toContain("the meter freezes after a few minutes");
  });

  it("falls back to the 'other' category when none was sent", () => {
    expect(buildFeedbackTitle(event())).toContain("other");
  });

  it("collapses whitespace and bounds the length", () => {
    const title = buildFeedbackTitle(event({ message: `line one\n\n  line two ${"x".repeat(200)}` }));
    expect(title).not.toContain("\n");
    expect(title).toContain("line one line two");
    expect(title.length).toBeLessThanOrEqual(MAX_FEEDBACK_TITLE_LENGTH);
  });
});
