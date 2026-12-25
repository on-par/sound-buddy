import { describe, it, expect } from "vitest";
import { recommendFxSends } from "./fx-sends.js";

describe("recommendFxSends (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() =>
      recommendFxSends({
        channels: [{ channel: 1, role: "lead-vocal", sends: [{ bus: 13, on: true, level: -10 }] }],
        fxSlots: [{ slot: 1, buses: [13] }],
        fxReturns: [{ fxReturn: 1, faderDb: -7 }],
      }),
    ).toThrow(/is a contract stub/);
  });
});
