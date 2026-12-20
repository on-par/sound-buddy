import { describe, it, expect } from "vitest";
import {
  execFileWithTimeout,
  SubprocessTimeoutError,
  isAbortError,
  timeoutMsFor,
  DECODE_TIMEOUT_FLOOR_MS,
  DECODE_TIMEOUT_MS_PER_AUDIO_MINUTE,
} from "./timeout.js";

describe("execFileWithTimeout", () => {
  it("kills the child and rejects with SubprocessTimeoutError when it never returns", async () => {
    await expect(
      execFileWithTimeout("sleep", ["5"], { encoding: "utf8" }, "sleep test", 100),
    ).rejects.toBeInstanceOf(SubprocessTimeoutError);
  });

  it("resolves normally for a fast process", async () => {
    const { stdout } = await execFileWithTimeout("echo", ["ok"], { encoding: "utf8" }, "echo test", 5_000);
    expect(stdout.trim()).toBe("ok");
  });

  it("rejects with an abort error, not SubprocessTimeoutError, for a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = execFileWithTimeout(
      "sleep",
      ["5"],
      { encoding: "utf8", signal: controller.signal },
      "sleep test",
      60_000,
    );
    await expect(run).rejects.not.toBeInstanceOf(SubprocessTimeoutError);
    await expect(run).rejects.toSatisfy((err: unknown) => isAbortError(err));
  });

  it("rejects with an abort error, not SubprocessTimeoutError, when aborted mid-run", async () => {
    const controller = new AbortController();
    const run = execFileWithTimeout(
      "sleep",
      ["5"],
      { encoding: "utf8", signal: controller.signal },
      "sleep test",
      60_000,
    );
    setTimeout(() => controller.abort(), 50);

    await expect(run).rejects.not.toBeInstanceOf(SubprocessTimeoutError);
    await expect(run).rejects.toSatisfy((err: unknown) => isAbortError(err));
  });
});

describe("timeoutMsFor", () => {
  it("never drops below the floor for the decode passes", () => {
    for (const stage of ["scan", "decode", "packets"] as const) {
      expect(timeoutMsFor(stage, 0)).toBe(DECODE_TIMEOUT_FLOOR_MS);
      expect(timeoutMsFor(stage, 30)).toBeGreaterThanOrEqual(DECODE_TIMEOUT_FLOOR_MS);
    }
    expect(DECODE_TIMEOUT_FLOOR_MS).toBe(300_000);
  });

  it("adds a fixed allowance per audio minute, linearly", () => {
    const one = timeoutMsFor("decode", 60) - timeoutMsFor("decode", 0);
    const ten = timeoutMsFor("decode", 600) - timeoutMsFor("decode", 0);
    expect(one).toBe(DECODE_TIMEOUT_MS_PER_AUDIO_MINUTE);
    expect(ten).toBe(10 * DECODE_TIMEOUT_MS_PER_AUDIO_MINUTE);
    expect(timeoutMsFor("scan", 3 * 3600)).toBe(DECODE_TIMEOUT_FLOOR_MS + 180 * DECODE_TIMEOUT_MS_PER_AUDIO_MINUTE);
  });

  it("treats an unknown or negative duration as the floor", () => {
    expect(timeoutMsFor("packets", Number.NaN)).toBe(DECODE_TIMEOUT_FLOOR_MS);
    expect(timeoutMsFor("packets", -5)).toBe(DECODE_TIMEOUT_FLOOR_MS);
    expect(timeoutMsFor("packets", Number.POSITIVE_INFINITY)).toBe(DECODE_TIMEOUT_FLOOR_MS);
  });
});
