import { describe, it, expect } from "vitest";
import { AnalysisError, ANALYSIS_ERROR_CODES, ANALYSIS_ERROR_MESSAGES, isAnalysisError } from "./errors.js";

const DASHES = /[-‐-―−]/;

describe("AnalysisError", () => {
  it("covers exactly the five decode error codes", () => {
    expect([...ANALYSIS_ERROR_CODES].sort()).toEqual([
      "decode_failed",
      "duration_mismatch",
      "insufficient_scratch_space",
      "no_active_channels",
      "no_audio_stream",
    ]);
  });

  it.each(ANALYSIS_ERROR_CODES.map((code) => [code]))("%s carries its code, name and a plain sentence message", (code) => {
    const err = new AnalysisError(code);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("AnalysisError");
    expect(err.code).toBe(code);
    expect(err.message).toBe(ANALYSIS_ERROR_MESSAGES[code]);
    expect(err.message.length).toBeGreaterThan(0);
    expect(err.message).not.toMatch(DASHES);
    expect(err.message.endsWith(".")).toBe(true);
    expect(err.details).toEqual({});
  });

  it("keeps numeric details and the cause", () => {
    const cause = new Error("inner");
    const err = new AnalysisError("duration_mismatch", { expectedSeconds: 120, decodedSeconds: 60 }, { cause });
    expect(err.details).toEqual({ expectedSeconds: 120, decodedSeconds: 60 });
    expect(err.cause).toBe(cause);
  });
});

describe("isAnalysisError", () => {
  it("recognizes instances and structurally equal errors from another module copy", () => {
    expect(isAnalysisError(new AnalysisError("decode_failed"))).toBe(true);
    const foreign = Object.assign(new Error("x"), { name: "AnalysisError", code: "no_audio_stream" });
    expect(isAnalysisError(foreign)).toBe(true);
  });

  it("rejects plain errors, unknown codes and non objects", () => {
    expect(isAnalysisError(new Error("boom"))).toBe(false);
    expect(isAnalysisError(Object.assign(new Error("x"), { name: "AnalysisError", code: "other" }))).toBe(false);
    expect(isAnalysisError(null)).toBe(false);
    expect(isAnalysisError("no_audio_stream")).toBe(false);
  });
});
