// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// THE string table for every tester facing line in the Mac app (TL-9 slice 3).
// The wording is the spec's section 6 draft and is NOT approved yet: the PO
// brings it to Patrick before merge, and any change happens here and nowhere
// else. Rules for this table: no dashes, no negative claims, and no mention of
// the Founding seat cap, refunds, or that the key cost nothing. Tests assert
// behavior and reference these keys; none of them pin the wording.

export const TESTER_COPY = {
  /** Settings and license dialog line while a tester key grants Pro. */
  activeDaysLeft: (days: number): string =>
    days === 1 ? 'Pro tester access, 1 day left' : `Pro tester access, ${days} days left`,
  /** Settings and license dialog line once a tester key has expired or was revoked. */
  ended: 'Tester access ended. Upgrade to Pro.',
} as const;
