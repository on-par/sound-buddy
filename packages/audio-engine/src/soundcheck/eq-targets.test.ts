import { describe, it, expect } from "vitest";
import { eqTargetForRole } from "./eq-targets.js";

describe("eqTargetForRole (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() => eqTargetForRole("kick")).toThrow(/is a contract stub/);
  });
});
