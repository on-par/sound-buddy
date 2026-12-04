// Usage-signal allowlist (v0.9.18): the closed set of desktop-app telemetry
// event names and, per event, the exact props it may carry. This is the
// ingest boundary's half of the allowlist; the app keeps a field-for-field
// copy in app/electron/telemetry.ts (the packaged main process cannot import
// worker code), and app/electron/usage-signal-schema-drift.test.ts fails the
// moment the two diverge.
//
// Every prop value is a closed enum or a boolean — never free text, never a
// number that could smuggle an identifier — so nothing here can carry audio,
// file paths, names, or other PII. Dependency-free on purpose so the app's
// drift test can import it directly.

/** The seven analysis bands the live coaching and the target curve share. */
export const USAGE_SIGNAL_BANDS = [
  "sub_bass",
  "bass",
  "low_mid",
  "mid",
  "high_mid",
  "presence",
  "brilliance",
] as const;
export type UsageSignalBand = (typeof USAGE_SIGNAL_BANDS)[number];

/** A coaching card can be about the whole signal (clipping) rather than one band. */
export const COACHING_BANDS = [...USAGE_SIGNAL_BANDS, "broadband"] as const;
export const COACHING_CATEGORIES = ["tonal", "clipping"] as const;
export const EQ_CHANGE_SOURCES = ["coaching", "manual"] as const;
/**
 * TL-9: the plan a license activation reports. `tester` is an admin-issued
 * tester key and is never a sale; any "licenses sold" count must exclude it.
 */
export const LICENSE_PLANS = ["tester", "subscription", "lifetime"] as const;

export type PropRule =
  | { kind: "enum"; values: readonly string[] }
  | { kind: "boolean" };

const enumOf = (values: readonly string[]): PropRule => ({ kind: "enum", values });
const BOOLEAN: PropRule = { kind: "boolean" };

/**
 * Event name → the exact prop set it carries. An empty object means the event
 * carries no props at all. Every listed prop is required; any other prop key
 * is rejected.
 */
export const TELEMETRY_EVENT_PROPS: Readonly<Record<string, Readonly<Record<string, PropRule>>>> = {
  app_opened: {},
  analysis_started: {},
  analysis_completed: {},
  report_viewed: {},
  report_exported: {},
  browser_lite_used: {},
  feedback_sent: {},
  coaching_shown: { category: enumOf(COACHING_CATEGORIES), band: enumOf(COACHING_BANDS) },
  eq_change: { band: enumOf(USAGE_SIGNAL_BANDS), source: enumOf(EQ_CHANGE_SOURCES) },
  eq_moved_toward_target: { band: enumOf(USAGE_SIGNAL_BANDS), value: BOOLEAN },
  license_activated: { plan: enumOf(LICENSE_PLANS) },
};

export type UsagePropsResult =
  | { ok: true; props: Record<string, string | boolean> | undefined }
  | { ok: false; error: "unknown_prop" | "invalid_field"; field: string };

function matchesRule(rule: PropRule, value: unknown): value is string | boolean {
  if (rule.kind === "boolean") return typeof value === "boolean";
  return typeof value === "string" && rule.values.includes(value);
}

/**
 * Validates `props` against `name`'s allowlisted schema: unknown keys are
 * rejected (`unknown_prop`, field `props.<key>`), a missing or out-of-enum
 * value is `invalid_field` (field `props`). Returns a freshly built props
 * object (never the caller's), or `undefined` for an event with no props.
 * `name` must already be an approved event name.
 */
export function validateUsageProps(name: string, props: unknown): UsagePropsResult {
  const schema = TELEMETRY_EVENT_PROPS[name] ?? {};
  const keys = Object.keys(schema);
  const given =
    props === undefined ? {} : (props as Record<string, unknown>);
  for (const key of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      return { ok: false, error: "unknown_prop", field: `props.${key}` };
    }
  }
  if (keys.length === 0) return { ok: true, props: undefined };
  const clean: Record<string, string | boolean> = {};
  for (const key of keys) {
    const value = given[key];
    if (!matchesRule(schema[key], value)) {
      return { ok: false, error: "invalid_field", field: "props" };
    }
    clean[key] = value;
  }
  return { ok: true, props: clean };
}
