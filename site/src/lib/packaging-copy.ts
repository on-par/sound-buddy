// Single source of truth for tier packaging copy. Sound Buddy is apps only
// (Mac/iOS). There is no browser version and no free web tier (2026-11-30
// decision, superseding the #1518 lock and ADR-0147's free-web half). Pro is
// the Mac app (on-device analysis, live listening, EQ curves, channel
// select). Marketing copy should say that the audio Sound Buddy analyzes
// stays on your computer. A global "never leaves your machine" claim is
// banned from landing/FAQ copy.

export const PRO_TIER_FEATURES: readonly string[] = [
  'Live listening on your Mac, right at the desk',
  'Customizable EQ curves',
  'Channel select — listen to any input',
  'Analyze live input and files in one tab',
  'Unlimited recordings. Stored on your machine.', // locked phrase, check-positioning.mjs
  'Priority email support',
];

// Global privacy claims retired from marketing copy (#1518, ADR-0147).
// Any on-device claim must be scoped to Pro/desktop, and these phrases can't be.
export const GLOBAL_PRIVACY_CLAIM_PATTERNS: readonly RegExp[] = [
  /never leaves your machine/i,
  /\bno accounts?\b/i,
  /\bno cloud\b/i,
  /\blocal-only\b/i,
  /\blocal-first\b/i,
  /\bno sign-up\b/i,
  /fully on your own machine/i,
];

export function findGlobalPrivacyClaims(text: string): string[] {
  const matches: string[] = [];
  for (const pattern of GLOBAL_PRIVACY_CLAIM_PATTERNS) {
    const match = text.match(pattern);
    if (match) matches.push(match[0]);
  }
  return matches;
}
