// Weekly usage funnel (v0.9.18) — pure math over stored usage-signal events.
// No I/O: handlers/usage-rollup.ts lists EVENTS_KV and feeds the events in.
//
// Steps, each counted in distinct anonymous installs within a trailing window
// (default 28 days) ending at `windowEnd`:
//   1. active              — any usage event in the window
//   2. coaching shown      — a coaching_shown event
//   3. EQ change, same band — an eq_change on a band at or after a
//                            coaching_shown on that same band
//   4. moved toward target — an eq_moved_toward_target with value=true on that
//                            band, at or after a step-3 eq_change on it
// Window membership uses the server receipt time; ordering within an install
// uses the client's hour-precision occurredAt (equal hours count as "after").

export const FUNNEL_WINDOW_DAYS = 28;
export const DAYS_PER_WEEK = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface FunnelEvent {
  name: string;
  installId: string;
  /** Client hour, e.g. "2026-07-16T12:00:00Z". */
  occurredAt: string;
  /** Server receipt time (ISO). */
  receivedAt: string;
  props?: Record<string, string | boolean>;
}

export interface FunnelRates {
  /** coachingShown / activeInstalls */
  coachingShownOfActive: number | null;
  /** eqChangeSameBand / coachingShown */
  eqChangeOfCoached: number | null;
  /** movedTowardTarget / eqChangeSameBand */
  movedOfChanged: number | null;
  /** movedTowardTarget / activeInstalls */
  movedOfActive: number | null;
}

export interface UsageFunnel {
  windowStart: string;
  windowEnd: string;
  windowDays: number;
  activeInstalls: number;
  coachingShown: number;
  eqChangeSameBand: number;
  movedTowardTarget: number;
  rates: FunnelRates;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function bandOf(event: FunnelEvent): string | null {
  const band = event.props?.band;
  return typeof band === "string" ? band : null;
}

/** Earliest hour per band among `events` passing `accept`. */
function earliestByBand(
  events: FunnelEvent[],
  name: string,
  accept: (event: FunnelEvent, band: string) => boolean,
): Map<string, string> {
  const earliest = new Map<string, string>();
  for (const event of events) {
    if (event.name !== name) continue;
    const band = bandOf(event);
    if (band === null || !accept(event, band)) continue;
    const prev = earliest.get(band);
    if (prev === undefined || event.occurredAt < prev) earliest.set(band, event.occurredAt);
  }
  return earliest;
}

type InstallStage = 0 | 1 | 2 | 3;

/** How far one install's events got through steps 2–4 (0 = active only). */
function installStage(events: FunnelEvent[]): InstallStage {
  if (!events.some((e) => e.name === "coaching_shown")) return 0;
  const coached = earliestByBand(events, "coaching_shown", () => true);
  const changed = earliestByBand(events, "eq_change", (e, band) => {
    const shownAt = coached.get(band);
    return shownAt !== undefined && e.occurredAt >= shownAt;
  });
  if (changed.size === 0) return 1;
  const moved = earliestByBand(events, "eq_moved_toward_target", (e, band) => {
    const changedAt = changed.get(band);
    return e.props?.value === true && changedAt !== undefined && e.occurredAt >= changedAt;
  });
  return moved.size === 0 ? 2 : 3;
}

/** The funnel over the `windowDays` days ending at `windowEnd` (inclusive). */
export function computeUsageFunnel(
  events: FunnelEvent[],
  windowEnd: Date,
  windowDays: number = FUNNEL_WINDOW_DAYS,
): UsageFunnel {
  const endMs = windowEnd.getTime();
  const startMs = endMs - windowDays * MS_PER_DAY;
  const byInstall = new Map<string, FunnelEvent[]>();
  for (const event of events) {
    const at = Date.parse(event.receivedAt);
    if (!(at > startMs && at <= endMs)) continue;
    const list = byInstall.get(event.installId);
    if (list) list.push(event);
    else byInstall.set(event.installId, [event]);
  }

  const reached = [0, 0, 0, 0];
  for (const installEvents of byInstall.values()) {
    const stage = installStage(installEvents);
    for (let step = 0; step <= stage; step++) reached[step]++;
  }
  const [activeInstalls, coachingShown, eqChangeSameBand, movedTowardTarget] = reached;

  return {
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString(),
    windowDays,
    activeInstalls,
    coachingShown,
    eqChangeSameBand,
    movedTowardTarget,
    rates: {
      coachingShownOfActive: ratio(coachingShown, activeInstalls),
      eqChangeOfCoached: ratio(eqChangeSameBand, coachingShown),
      movedOfChanged: ratio(movedTowardTarget, eqChangeSameBand),
      movedOfActive: ratio(movedTowardTarget, activeInstalls),
    },
  };
}

/** `weeks` weekly snapshots, newest first: each a trailing-window funnel
 * ending `k` weeks before `asOf`. */
export function weeklyUsageFunnels(
  events: FunnelEvent[],
  asOf: Date,
  weeks: number,
  windowDays: number = FUNNEL_WINDOW_DAYS,
): UsageFunnel[] {
  const out: UsageFunnel[] = [];
  for (let k = 0; k < weeks; k++) {
    out.push(
      computeUsageFunnel(events, new Date(asOf.getTime() - k * DAYS_PER_WEEK * MS_PER_DAY), windowDays),
    );
  }
  return out;
}
