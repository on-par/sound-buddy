import { describe, expect, it } from "vitest";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, isPlainObject } from "./validation";
import * as waitlist from "./handlers/waitlist";

describe("shared validation helpers", () => {
  it("isPlainObject accepts objects and rejects null, arrays and primitives", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    for (const v of [null, undefined, [], "x", 1, true]) expect(isPlainObject(v)).toBe(false);
  });

  it("EMAIL_PATTERN accepts a normal address and rejects malformed ones", () => {
    expect(EMAIL_PATTERN.test("pat.r+sb@example.co")).toBe(true);
    for (const v of ["", "no-at.example.com", "a@b", "a b@example.com", "a@example.c"]) {
      expect(EMAIL_PATTERN.test(v)).toBe(false);
    }
    expect(MAX_EMAIL_LENGTH).toBe(254);
  });

  it("waitlist re-exports the same helpers, so its behavior is unchanged", () => {
    expect(waitlist.EMAIL_PATTERN).toBe(EMAIL_PATTERN);
    expect(waitlist.isPlainObject).toBe(isPlainObject);
    expect(waitlist.MAX_EMAIL_LENGTH).toBe(MAX_EMAIL_LENGTH);
  });
});
