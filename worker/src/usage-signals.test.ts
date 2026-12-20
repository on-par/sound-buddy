import { describe, expect, it } from "vitest";
import { LICENSE_PLANS, TELEMETRY_EVENT_PROPS, validateUsageProps } from "./usage-signals";

describe("validateUsageProps", () => {
  it("an event with no prop schema and no props → ok, no props", () => {
    expect(validateUsageProps("app_opened", undefined)).toEqual({ ok: true, props: undefined });
    expect(validateUsageProps("app_opened", {})).toEqual({ ok: true, props: undefined });
  });

  it("any prop on an event with no prop schema → unknown_prop", () => {
    expect(validateUsageProps("app_opened", { channel: "stable" })).toEqual({
      ok: false,
      error: "unknown_prop",
      field: "props.channel",
    });
  });

  it("coaching_shown with a valid category/band → ok with a fresh props object", () => {
    const input = { category: "tonal", band: "low_mid" };
    const result = validateUsageProps("coaching_shown", input);
    expect(result).toEqual({ ok: true, props: { category: "tonal", band: "low_mid" } });
    expect(result.ok && result.props).not.toBe(input);
  });

  it("coaching_shown accepts the broadband band for a clipping card", () => {
    expect(validateUsageProps("coaching_shown", { category: "clipping", band: "broadband" }).ok).toBe(true);
  });

  it("eq_change rejects broadband (EQ changes are always one band)", () => {
    expect(validateUsageProps("eq_change", { band: "broadband", source: "manual" })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
  });

  it("eq_change accepts both sources", () => {
    expect(validateUsageProps("eq_change", { band: "mid", source: "coaching" }).ok).toBe(true);
    expect(validateUsageProps("eq_change", { band: "mid", source: "manual" }).ok).toBe(true);
  });

  it("eq_change with an unknown source → invalid_field props", () => {
    expect(validateUsageProps("eq_change", { band: "mid", source: "agent" })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
  });

  it("a missing required prop → invalid_field props", () => {
    expect(validateUsageProps("eq_change", { band: "mid" })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
  });

  it("an extra prop alongside valid ones → unknown_prop", () => {
    expect(
      validateUsageProps("eq_moved_toward_target", { band: "mid", value: true, channel: 3 }),
    ).toEqual({ ok: false, error: "unknown_prop", field: "props.channel" });
  });

  it("eq_moved_toward_target value must be a real boolean", () => {
    expect(validateUsageProps("eq_moved_toward_target", { band: "mid", value: false })).toEqual({
      ok: true,
      props: { band: "mid", value: false },
    });
    expect(validateUsageProps("eq_moved_toward_target", { band: "mid", value: "true" })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
    expect(validateUsageProps("eq_moved_toward_target", { band: "mid", value: 1 })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
  });

  it("an inherited key name like toString is still an unknown prop", () => {
    expect(validateUsageProps("eq_change", { band: "mid", source: "manual", toString: "x" })).toEqual({
      ok: false,
      error: "unknown_prop",
      field: "props.toString",
    });
  });

  it("license_activated accepts each plan and rejects junk, extra or identifying props", () => {
    for (const plan of LICENSE_PLANS) {
      expect(validateUsageProps("license_activated", { plan })).toEqual({ ok: true, props: { plan } });
    }
    expect(validateUsageProps("license_activated", { plan: "trial" })).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
    expect(validateUsageProps("license_activated", undefined)).toEqual({
      ok: false,
      error: "invalid_field",
      field: "props",
    });
    for (const extra of ["email", "key", "jti", "hash"]) {
      expect(validateUsageProps("license_activated", { plan: "tester", [extra]: "x" })).toEqual({
        ok: false,
        error: "unknown_prop",
        field: `props.${extra}`,
      });
    }
  });

  it("an unlisted event name is treated as carrying no props", () => {
    expect(validateUsageProps("not_an_event", undefined)).toEqual({ ok: true, props: undefined });
  });

  it("no prop rule allows free text: every rule is a closed enum or a boolean", () => {
    for (const schema of Object.values(TELEMETRY_EVENT_PROPS)) {
      for (const rule of Object.values(schema)) {
        expect(["enum", "boolean"]).toContain(rule.kind);
      }
    }
  });
});
