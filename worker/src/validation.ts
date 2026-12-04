// Small shared request-validation helpers. Moved out of handlers/waitlist.ts
// (which re-exports them unchanged) so non-waitlist modules such as
// tester-grants.ts can validate emails without depending on a route handler.

/** RFC 5321 maximum address length. */
export const MAX_EMAIL_LENGTH = 254;

// Same pattern as ingest.ts's CONTACT_EMAIL_PATTERN.
export const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** True for a non-null, non-array object (a JSON object body). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
