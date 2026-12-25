import { describe, it, expect } from "vitest";
import { buildPlaybackArgs, buildBounceArgs, type PlaybackOptions } from "./index.js";

const base: PlaybackOptions = { sessionDir: "/tmp/session-1" };

describe("buildPlaybackArgs", () => {
  it("emits session_dir as the sole positional by default", () => {
    expect(buildPlaybackArgs(base)).toEqual(["/tmp/session-1"]);
  });

  it("maps device/route/interval flags in order", () => {
    const args = buildPlaybackArgs({
      ...base,
      device: "Scarlett",
      route: "0:0,1:2-3",
      intervalSecs: 0.05,
    });
    expect(args).toEqual([
      "/tmp/session-1",
      "--device",
      "Scarlett",
      "--route",
      "0:0,1:2-3",
      "--interval",
      "0.05",
    ]);
  });

  it("appends --master as a bare flag", () => {
    const args = buildPlaybackArgs({ ...base, route: "0:0", master: true });
    expect(args).toContain("--master");
    expect(args[args.indexOf("--master") + 1]).toBeUndefined();
  });

  it("omits device/route when not provided (master-only fold)", () => {
    const args = buildPlaybackArgs({ ...base, master: true });
    expect(args).not.toContain("--device");
    expect(args).not.toContain("--route");
    expect(args).toEqual(["/tmp/session-1", "--master"]);
  });

  it("omits --interval when zero or negative", () => {
    expect(buildPlaybackArgs({ ...base, intervalSecs: 0 })).not.toContain("--interval");
    expect(buildPlaybackArgs({ ...base, intervalSecs: -1 })).not.toContain("--interval");
  });

  it("emits --start-at for a positive startOffsetSecs", () => {
    const args = buildPlaybackArgs({ ...base, startOffsetSecs: 5 });
    expect(args).toContain("--start-at");
    expect(args[args.indexOf("--start-at") + 1]).toBe("5");
  });

  it("emits --start-at with the exact string for a fractional offset", () => {
    const args = buildPlaybackArgs({ ...base, startOffsetSecs: 0.05 });
    expect(args[args.indexOf("--start-at") + 1]).toBe("0.05");
  });

  it("omits --start-at when omitted, zero, or negative", () => {
    expect(buildPlaybackArgs(base)).not.toContain("--start-at");
    expect(buildPlaybackArgs({ ...base, startOffsetSecs: 0 })).not.toContain("--start-at");
    expect(buildPlaybackArgs({ ...base, startOffsetSecs: -1 })).not.toContain("--start-at");
  });

  it("orders --start-at after --interval and before --master", () => {
    const args = buildPlaybackArgs({
      ...base,
      intervalSecs: 0.05,
      startOffsetSecs: 5,
      master: true,
    });
    expect(args).toEqual([
      "/tmp/session-1",
      "--interval",
      "0.05",
      "--start-at",
      "5",
      "--master",
    ]);
  });
});

describe("buildPlaybackArgs --mix (ADR-0173)", () => {
  it("passes the mix path after the session dir", () => {
    expect(buildPlaybackArgs({ ...base, device: "2", mix: "/tmp/session-1/mix.json" })).toEqual([
      "/tmp/session-1",
      "--device",
      "2",
      "--mix",
      "/tmp/session-1/mix.json",
    ]);
  });

  it("omits --mix for an empty path", () => {
    expect(buildPlaybackArgs({ ...base, mix: "" })).toEqual(["/tmp/session-1"]);
  });
});

describe("buildPlaybackArgs loop, solo and analyze (ADR-0176)", () => {
  it("maps all three after the existing flags, keeping a loop start of 0", () => {
    expect(
      buildPlaybackArgs({ ...base, mix: "/m.json", loop: { startSecs: 0, endSecs: 7.5 }, solo: [0, 2], analyze: true }),
    ).toEqual([
      "/tmp/session-1",
      "--mix",
      "/m.json",
      "--loop-start",
      "0",
      "--loop-end",
      "7.5",
      "--solo",
      "0,2",
      "--analyze",
    ]);
  });

  it("omits --solo for an empty list and --analyze when false", () => {
    expect(buildPlaybackArgs({ ...base, solo: [], analyze: false })).toEqual(["/tmp/session-1"]);
  });
});

describe("buildBounceArgs", () => {
  it("is the session dir alone by default (bounce.py reads its mix.json)", () => {
    expect(buildBounceArgs({ sessionDir: "/s" })).toEqual(["/s"]);
  });

  it("adds --mix when given", () => {
    expect(buildBounceArgs({ sessionDir: "/s", mix: "/s/mix.json" })).toEqual(["/s", "--mix", "/s/mix.json"]);
  });
});
