// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// #1520: the single registry of feature flags gating the non-hedgehog
// workspaces. Every flag defaults to OFF in every build (packaged and
// unpackaged alike) except `session`, promoted to default-on by ADR-0173 when
// the Session mixer shipped, and `mixer`, promoted to default-on for v0.10.2
// so the Mixer tab shows out of the box (DEFAULT_FEATURE_FLAGS). Every flag is
// toggleable in Settings ▸ Labs ▸ Feature flags, persisted as the
// featureFlagOverrides setting. `record` also follows the persisted
// multitrackRecordEnabled setting (Settings ▸ General) while it has no
// override. The SOUND_BUDDY_FEATURES env var at launch wins over both: it
// turns flags on (an id, or `all`) and off (`-id`, e.g. `-mixer`). See
// resolveAppFeatureFlags for the order, and mode-switch.ts's switchMode and
// ModeTabs.tsx for the two enforcement points that read the resolved
// FeatureFlags (the Record tab reads it through simple-mode.ts's
// isRecordTabAvailable instead of MODE_FLAGS, see below).
//
// Each id gates one workspace surface:
//   reportCard — the full Report Card workspace (mode-switch.ts's 'reportcard')
//   directory  — the Directory batch-analysis workspace ('dir')
//   session    — the Session live DAW chrome ('live'); default ON (ADR-0173)
//   console    — the M32/X32 Console workspace ('console')
//   buildGuide — the Build Guide workspace ('guide')
//   ringOut    — the Ring Out workspace ('ringout')
//   mixer      — the Mixer tab (the digital-mixer channel view, 'mixer');
//                default ON (v0.10.2). With
//                it on, the persisted mixerTabEnabled setting (Settings ▸
//                General ▸ Mixer tab) can still hide the tab; with it off the
//                tab and that toggle are both gone. Smart mixing inside the
//                tab additionally needs console (simple-mode.ts).
//   record     — the Record tab ('record': transport, track list, record
//                rigs, take playback), the Settings ▸ General recording folder
//                row, Settings ▸ Audio ▸ Record, and the start-record-take /
//                start-record-monitor / start-take-playback IPC
//                (record-take.ts, record-monitor.ts). Those start handlers
//                refuse while it is off; the stop handlers stay unconditional
//                so a take running when the setting turns off can still be
//                stopped. The tab also stays visible while a take runs, even
//                with the flag off, so Stop stays one click away.
//   virtualSoundcheck — the Soundcheck tab ('soundcheck', ADR-0176). It only
//                hides the feature and never allows a console write: that takes
//                console consent, the virtualSoundcheckApplyEnabled setting and
//                an armed session. While it is off, main starts no session.
export const FEATURE_FLAG_IDS = ['reportCard', 'directory', 'session', 'console', 'buildGuide', 'ringOut', 'mixer', 'mixerCloudAssistLogin', 'mixerListen', 'mixerDynamics', 'mixerAssistFeatures', 'record', 'virtualSoundcheck'] as const;

export type FeatureFlagId = (typeof FEATURE_FLAG_IDS)[number];

export type FeatureFlags = Readonly<Record<FeatureFlagId, boolean>>;

/** The launch env var that changes a flag — see resolveFeatureFlags. */
export const FEATURE_FLAGS_ENV = 'SOUND_BUDDY_FEATURES';

/** Turns every flag on when present as a token (case-insensitive). */
const ALL_TOKEN = 'all';
/** Prefix that turns a flag off, e.g. `-session`. */
const OFF_PREFIX = '-';

export const ALL_FEATURE_FLAGS_OFF: FeatureFlags = Object.freeze({
  reportCard: false,
  directory: false,
  session: false,
  console: false,
  buildGuide: false,
  ringOut: false,
  mixer: false,
  mixerCloudAssistLogin: false,
  mixerListen: false,
  mixerDynamics: false,
  mixerAssistFeatures: false,
  record: false,
  virtualSoundcheck: false,
});

/** The launch defaults: everything off except the promoted `session` and `mixer` flags. */
export const DEFAULT_FEATURE_FLAGS: FeatureFlags = Object.freeze({ ...ALL_FEATURE_FLAGS_OFF, session: true, mixer: true });

/** Persisted per-flag choices from Settings ▸ Labs (the featureFlagOverrides setting). */
export type FeatureFlagOverrides = Partial<Record<FeatureFlagId, boolean>>;

/**
 * Resolves the feature-flag set from `env[FEATURE_FLAGS_ENV]` on top of
 * `base` (DEFAULT_FEATURE_FLAGS unless given). A missing/empty value returns
 * `base`. The value is split on whitespace/commas, trimmed, and lowercased;
 * the special `all` token turns every flag on, an id turns that flag on, and
 * `-id` turns it off — an explicit off always wins. Unknown tokens are
 * ignored. Always returns a fresh frozen object — never a shared mutable
 * instance.
 */
export function resolveFeatureFlags(env: Readonly<Record<string, string | undefined>>, base: FeatureFlags = DEFAULT_FEATURE_FLAGS): FeatureFlags {
  const raw = env[FEATURE_FLAGS_ENV]?.trim();
  if (!raw) return Object.freeze({ ...base });

  const tokens = new Set(raw.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter((t) => t !== ''));
  const allOn = tokens.has(ALL_TOKEN);

  return Object.freeze(
    Object.fromEntries(
      FEATURE_FLAG_IDS.map((id) => {
        const key = id.toLowerCase();
        if (tokens.has(OFF_PREFIX + key)) return [id, false];
        return [id, allOn || tokens.has(key) || base[id]];
      }),
    ) as Record<FeatureFlagId, boolean>,
  );
}

/**
 * The flag set the app enforces, lowest to highest precedence:
 *   1. DEFAULT_FEATURE_FLAGS
 *   2. the persisted featureFlagOverrides setting (Settings ▸ Labs). While it
 *      has no `record` entry, `record` is on when multitrackRecordEnabled
 *      (Settings ▸ General) is.
 *   3. SOUND_BUDDY_FEATURES tokens (`all`, `id`, `-id`), so launch, CI and
 *      e2e overrides stay deterministic.
 * Read per call, so toggling a setting applies without a relaunch.
 */
export function resolveAppFeatureFlags(
  env: Readonly<Record<string, string | undefined>>,
  settings: { readonly multitrackRecordEnabled?: boolean; readonly featureFlagOverrides?: FeatureFlagOverrides },
): FeatureFlags {
  const overrides = settings.featureFlagOverrides ?? {};
  const base: FeatureFlags = {
    ...DEFAULT_FEATURE_FLAGS,
    record: DEFAULT_FEATURE_FLAGS.record || settings.multitrackRecordEnabled === true,
    ...overrides,
  };
  return resolveFeatureFlags(env, base);
}
