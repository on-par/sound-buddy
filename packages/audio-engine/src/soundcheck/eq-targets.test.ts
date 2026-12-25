import { describe, it, expect } from "vitest";
import { getProfile } from "../profiles/index.js";
import { DEFAULT_VOCAL_LIMITS } from "../vocal-eq/solve.js";
import { eqTargetForRole } from "./eq-targets.js";
import { SOUNDCHECK_ROLES } from "./types.js";

const VOICE_ROLES = ["lead-vocal", "backing-vocal", "speech"];

describe("eqTargetForRole", () => {
  it.each(VOICE_ROLES.map((r) => [r]))("gives %s the shape of its built-in profile", (id) => {
    const target = eqTargetForRole(SOUNDCHECK_ROLES.find((r) => r === id)!);
    const profile = getProfile(target.profileId)!;
    expect(target.freqs).toEqual(profile.freqs);
    expect(target.dbOffsets).toEqual(profile.dbOffsets);
    expect(target.freqs.length).toBeGreaterThan(0);
  });

  it("gives every other role an empty target", () => {
    for (const role of SOUNDCHECK_ROLES.filter((r) => !VOICE_ROLES.includes(r))) {
      expect(eqTargetForRole(role), role).toEqual({ freqs: [], dbOffsets: [] });
    }
  });

  it("keeps every role's limits inside the console write limits", () => {
    for (const role of SOUNDCHECK_ROLES) {
      const l = { ...DEFAULT_VOCAL_LIMITS, ...eqTargetForRole(role).limits };
      expect(l.maxCutDb).toBeGreaterThanOrEqual(-6);
      expect(l.maxBoostDb).toBeLessThanOrEqual(3);
      expect(l.minQ).toBeGreaterThanOrEqual(0.7);
      expect(l.maxQ).toBeLessThanOrEqual(4);
      expect(l.hpfMinHz).toBeGreaterThanOrEqual(20);
      expect(l.hpfMaxHz).toBeLessThanOrEqual(400);
      expect(l.hpfMinHz).toBeLessThan(l.hpfMaxHz);
    }
  });

  it("keeps the high-pass at 80 Hz or above for supporting voices only", () => {
    expect(eqTargetForRole("backing-vocal").limits).toEqual({ hpfMinHz: 80 });
    expect(eqTargetForRole("speech").limits).toEqual({ hpfMinHz: 80 });
    expect(eqTargetForRole("lead-vocal").limits).toEqual({});
  });

  it("returns a fresh target each time, so a caller cannot change the table", () => {
    const first = eqTargetForRole("speech");
    (first.dbOffsets as number[])[0] = 99;
    first.limits!.hpfMinHz = 399;
    expect(eqTargetForRole("speech").dbOffsets[0]).not.toBe(99);
    expect(eqTargetForRole("speech").limits!.hpfMinHz).not.toBe(399);
  });
});
