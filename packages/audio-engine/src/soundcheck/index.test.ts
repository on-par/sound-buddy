import { describe, it, expect } from "vitest";
import * as soundcheck from "./index.js";

describe("soundcheck barrel", () => {
  it("exposes the frozen names later threads compile against", () => {
    expect(Object.keys(soundcheck).sort()).toEqual([
      "MIN_SYSTEM_RESPONSE_CHANNELS",
      "SOUNDCHECK_ROLES",
      "SOUNDCHECK_VERDICTS",
      "comparePasses",
      "eqTargetForRole",
      "estimateSystemResponse",
      "guessSoundcheckRole",
      "recommendBalance",
      "recommendCompressor",
      "recommendEq",
      "recommendFxSends",
      "recommendGate",
      "soundcheckRoleProfile",
    ]);
  });

  it("lists each role and verdict once", () => {
    for (const ids of [soundcheck.SOUNDCHECK_ROLES, soundcheck.SOUNDCHECK_VERDICTS]) {
      expect(new Set<string>(ids).size).toBe(ids.length);
    }
  });
});
