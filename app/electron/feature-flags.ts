// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// #1520: the single registry of feature flags gating the non-hedgehog
// workspaces. Every flag defaults to OFF in every build (packaged and
// unpackaged alike) except `session`, promoted to default-on by ADR-0173 when
// the Session mixer shipped (DEFAULT_FEATURE_FLAGS). The SOUND_BUDDY_FEATURES
// env var at launch turns flags on (an id, or `all`) and off (`-id`, e.g.
// `-session`). Flags are never persisted to settings.json and have no UI
// toggle, with one exception: `record` is also on while the persisted
// multitrackRecordEnabled setting is (resolveAppFeatureFlags). See
// mode-switch.ts's switchMode and ModeTabs.tsx for the two enforcement points
// that read the resolved FeatureFlags (the Record tab reads it through
// simple-mode.ts's isRecordTabAvailable instead of MODE_FLAGS, see below).
//
// Each id gates one workspace surface:
//   reportCard — the full Report Card workspace (mode-switch.ts's 'reportcard')
//   directory  — the Directory batch-analysis workspace ('dir')
//   session    — the Session live DAW chrome ('live'); default ON (ADR-0173)
//   console    — the M32/X32 Console workspace ('console')
//   buildGuide — the Build Guide workspace ('guide')
//   ringOut    — the Ring Out workspace ('ringout')
//   mixer      — the Mixer tab (the digital-mixer channel view, 'mixer'). With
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
export const FEATURE_FLAG_IDS = ['reportCard', 'directory', 'session', 'console', 'buildGuide', 'ringOut', 'mixer', 'mixerCloudAssistLogin', 'mixerListen', 'mixerDynamics', 'mixerAssistFeatures', 'record'] as const;

export type FeatureFlagId = (typeof FEATURE_FLAG_IDS)[number];

export type FeatureFlags = Readonly<Record<FeatureFlagId, boolean>>;

/** The only env var that can change a flag — see resolveFeatureFlags. */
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
});

/** The launch defaults: everything off except the promoted `session` flag. */
export const DEFAULT_FEATURE_FLAGS: FeatureFlags = Object.freeze({ ...ALL_FEATURE_FLAGS_OFF, session: true });

/**
 * Resolves the launch-time feature-flag set from `env[FEATURE_FLAGS_ENV]`.
 * A missing/empty value returns DEFAULT_FEATURE_FLAGS. The value is split on
 * whitespace/commas, trimmed, and lowercased; the special `all` token turns
 * every flag on, an id turns that flag on, and `-id` turns it off — an
 * explicit off always wins. Unknown tokens are ignored. Always returns a fresh
 * frozen object — never a shared mutable instance.
 */
export function resolveFeatureFlags(env: Readonly<Record<string, string | undefined>>): FeatureFlags {
  const raw = env[FEATURE_FLAGS_ENV]?.trim();
  if (!raw) return Object.freeze({ ...DEFAULT_FEATURE_FLAGS });

  const tokens = new Set(raw.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter((t) => t !== ''));
  const allOn = tokens.has(ALL_TOKEN);

  return Object.freeze(
    Object.fromEntries(
      FEATURE_FLAG_IDS.map((id) => {
        const key = id.toLowerCase();
        if (tokens.has(OFF_PREFIX + key)) return [id, false];
        return [id, allOn || tokens.has(key) || DEFAULT_FEATURE_FLAGS[id]];
      }),
    ) as Record<FeatureFlagId, boolean>,
  );
}

/**
 * The flag set the app enforces: resolveFeatureFlags(env), plus `record` on
 * while the persisted multitrackRecordEnabled setting (Settings ▸ General) is
 * on. Every other flag stays env-only. Read per call, so toggling the setting
 * applies without a relaunch.
 */
export function resolveAppFeatureFlags(
  env: Readonly<Record<string, string | undefined>>,
  settings: { readonly multitrackRecordEnabled?: boolean },
): FeatureFlags {
  const flags = resolveFeatureFlags(env);
  return Object.freeze({ ...flags, record: flags.record || settings.multitrackRecordEnabled === true });
}
