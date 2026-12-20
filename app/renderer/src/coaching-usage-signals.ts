// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Live-coaching usage signals (v0.9.18). Pure: diffs two coaching states
// (live-adjustments-state.js) and returns the allowlisted usage signals the
// transition implies — the store records them through the bridge, and main
// (telemetry.ts) revalidates every name and prop and applies the
// usageSignalEnabled opt-out. Only a coaching category, a band name, an EQ
// source, and a boolean ever leave here: no channel names, levels, or audio.

export interface UsageSignal {
  name: 'coaching_shown' | 'eq_change' | 'eq_moved_toward_target';
  props: Record<string, string | boolean>;
}

/** The fields of a coaching state this module reads. */
export interface CoachingSnapshot {
  active: { id?: unknown; band?: unknown; category?: unknown } | null;
  outcome: Record<string, unknown> | null;
  snoozeUntil: number | null;
}

// The coaching band for a card that is not about one EQ band (clip risk).
const BROADBAND = 'broadband';
// Card categories that stay visible through a snooze — mirrors
// live-adjustments-state.js SNOOZE_BYPASS_CATEGORIES.
const SNOOZE_BYPASS_CATEGORY = 'clipping';
// Only tonal cards are about EQ; a clipping card asks for a gain move.
const EQ_CATEGORY = 'tonal';
const INCONCLUSIVE = 'inconclusive';
// Float tolerance for the threshold compare (before/after are float averages).
const TOWARD_TARGET_EPSILON_DB = 1e-9;

function asSnapshot(value: unknown): CoachingSnapshot | null {
  return value && typeof value === 'object' ? (value as CoachingSnapshot) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The card the engineer can actually see — null while an ordinary card is snoozed. */
function shownCard(s: CoachingSnapshot | null, now: number): CoachingSnapshot['active'] {
  if (!s || !s.active) return null;
  const snoozed = s.snoozeUntil != null && s.snoozeUntil > now;
  if (snoozed && s.active.category !== SNOOZE_BYPASS_CATEGORY) return null;
  return s.active;
}

/** The EQ band a card or outcome is about, or null when it is not an EQ matter. */
function eqBand(item: { band?: unknown; category?: unknown } | null): string | null {
  if (!item || item.category !== EQ_CATEGORY) return null;
  const band = nonEmptyString(item.band);
  return band && band !== BROADBAND ? band : null;
}

/**
 * Whether the measured error against the target moved meaningfully closer:
 * `beforeErrorDb` and `afterErrorDb` are the pre- and post-change distance of
 * the reading from its target range (live-adjustments-state.js severityDb,
 * judged against the selected grading profile / instrument target curve).
 * True when the error shrank by at least `minChangeDb`; null when either
 * reading is missing, so an unusable comparison is never reported as a "no".
 */
export function movedTowardTarget(
  beforeErrorDb: number | null | undefined,
  afterErrorDb: number | null | undefined,
  minChangeDb: number
): boolean | null {
  if (typeof beforeErrorDb !== 'number' || typeof afterErrorDb !== 'number') return null;
  if (!Number.isFinite(beforeErrorDb) || !Number.isFinite(afterErrorDb)) return null;
  return beforeErrorDb - afterErrorDb >= minChangeDb - TOWARD_TARGET_EPSILON_DB;
}

/** What the store knows about coaching visibility between advances. */
export interface CoachingSignalContext {
  /** Whether live coaching is surfaced at all (the Labs live-adjustments toggle). */
  visible: boolean;
  /** The card id the last coaching_shown was emitted for (null: none showing). */
  lastShownId: string | null;
}

/**
 * Signals implied by one coaching-state advance: `coaching_shown` when a card
 * newly becomes the suggestion the engineer can see (coaching visible, not
 * snoozed, and not the card already reported), and `eq_moved_toward_target`
 * when an "I tried this" observation on a tonal card ends with a usable
 * before/after. Returns the shown card id for the caller to pass back as
 * `lastShownId` next time — null while nothing is visible, so a card that
 * becomes visible again is reported again.
 */
export function coachingAdvanceSignals(
  prevState: unknown,
  nextState: unknown,
  now: number,
  minChangeDb: number,
  context: CoachingSignalContext
): { signals: UsageSignal[]; shownId: string | null } {
  const prev = asSnapshot(prevState);
  const next = asSnapshot(nextState);
  if (!next) return { signals: [], shownId: null };
  const signals: UsageSignal[] = [];

  const shown = context.visible ? shownCard(next, now) : null;
  const shownId = nonEmptyString(shown?.id);
  const shownBand = nonEmptyString(shown?.band);
  const shownCategory = nonEmptyString(shown?.category);
  if (shownId && shownBand && shownCategory && shownId !== context.lastShownId) {
    signals.push({ name: 'coaching_shown', props: { category: shownCategory, band: shownBand } });
  }

  const outcome = next.outcome;
  if (outcome && outcome !== prev?.outcome && outcome.status !== INCONCLUSIVE) {
    const band = eqBand(outcome);
    const value = movedTowardTarget(outcome.beforeDb as number, outcome.afterDb as number, minChangeDb);
    if (band && value !== null) {
      signals.push({ name: 'eq_moved_toward_target', props: { band, value } });
    }
  }
  return { signals, shownId };
}

/** The `eq_change` (source coaching) for pressing "I tried this" on the active card. */
export function coachingTriedSignal(state: unknown): UsageSignal | null {
  const band = eqBand(asSnapshot(state)?.active ?? null);
  return band ? { name: 'eq_change', props: { band, source: 'coaching' } } : null;
}
