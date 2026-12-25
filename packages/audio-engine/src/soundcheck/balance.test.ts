import { describe, it, expect } from "vitest";
import { recommendBalance, type BalanceChannel } from "./balance.js";
import { soundcheckRoleProfile } from "./roles.js";

const anchor: BalanceChannel = { channel: 1, role: "lead-vocal", roomLoudnessDb: -20, faderDb: 0 };
const bassOffset = soundcheckRoleProfile("bass").balanceOffsetDb;

describe("recommendBalance", () => {
  it("moves a channel to the anchor loudness plus its role offset", () => {
    const channels = [anchor, { channel: 2, role: "bass", roomLoudnessDb: -30, faderDb: -5 } as const];
    expect(recommendBalance({ anchorChannel: 1, channels })).toEqual([
      { kind: "fader", basis: "measured", channel: 2, deltaDb: 10 + bassOffset },
    ]);
  });

  it("measures offsets from the anchor's own role", () => {
    const channels = [
      { channel: 2, role: "bass", roomLoudnessDb: -24, faderDb: 0 } as const,
      { channel: 1, role: "lead-vocal", roomLoudnessDb: -24, faderDb: 0 } as const,
    ];
    expect(recommendBalance({ anchorChannel: 2, channels })).toEqual([
      { kind: "fader", basis: "measured", channel: 1, deltaDb: -bassOffset },
    ]);
  });

  it("leaves a channel alone when it is within half a dB, and moves it past that", () => {
    const at = (error: number): BalanceChannel => ({ channel: 2, role: "bass", roomLoudnessDb: -20 + bassOffset + error, faderDb: 0 });
    expect(recommendBalance({ anchorChannel: 1, channels: [anchor, at(0.4)] })).toEqual([]);
    expect(recommendBalance({ anchorChannel: 1, channels: [anchor, at(0.62)] })[0].deltaDb).toBeCloseTo(-0.6, 9);
  });

  it("moves a channel that is exactly half a dB off, despite float noise", () => {
    // -0.2 - -0.7 is 0.49999999999999994.
    const channels: BalanceChannel[] = [
      { ...anchor, roomLoudnessDb: -0.2 },
      { channel: 2, role: "lead-vocal", roomLoudnessDb: -0.7, faderDb: 0 },
    ];
    expect(recommendBalance({ anchorChannel: 1, channels })[0].deltaDb).toBeCloseTo(0.5, 9);
  });

  it("skips a channel that is all the way down or was not measured", () => {
    const channels: BalanceChannel[] = [
      anchor,
      { channel: 2, role: "bass", roomLoudnessDb: -40, faderDb: -Infinity },
      { channel: 3, role: "keys", roomLoudnessDb: -Infinity, faderDb: 0 },
    ];
    expect(recommendBalance({ anchorChannel: 1, channels })).toEqual([]);
  });

  it("returns nothing without a measured anchor", () => {
    const bass: BalanceChannel = { channel: 2, role: "bass", roomLoudnessDb: -40, faderDb: 0 };
    expect(recommendBalance({ anchorChannel: 1, channels: [bass] })).toEqual([]);
    expect(recommendBalance({ anchorChannel: 1, channels: [{ ...anchor, roomLoudnessDb: -Infinity }, bass] })).toEqual([]);
  });
});
