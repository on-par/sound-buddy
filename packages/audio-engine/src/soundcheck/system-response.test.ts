import { describe, it, expect } from "vitest";
import { MIN_SYSTEM_RESPONSE_CHANNELS, estimateSystemResponse } from "./system-response.js";

describe("estimateSystemResponse (contract stub)", () => {
  it("needs at least three channels for a median", () => {
    expect(MIN_SYSTEM_RESPONSE_CHANNELS).toBe(3);
  });

  it("refuses to supply a value until its rules are built", () => {
    expect(() => estimateSystemResponse({ freqs: [], channels: [] })).toThrow(/is a contract stub/);
  });
});
