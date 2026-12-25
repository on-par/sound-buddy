import { describe, it, expect } from "vitest";
import { guessSoundcheckRole, soundcheckRoleProfile } from "./roles.js";

describe("soundcheck roles (contract stub)", () => {
  it("refuses to guess a role until its rules are built", () => {
    expect(() => guessSoundcheckRole("Kick In")).toThrow(/is a contract stub/);
  });

  it("refuses to supply role numbers until its table is built", () => {
    expect(() => soundcheckRoleProfile("kick")).toThrow(/is a contract stub/);
  });
});
