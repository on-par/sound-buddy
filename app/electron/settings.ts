// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Persisted app settings — a small JSON file in the app's user-data dir.
//
//   ~/Library/Application Support/SoundBuddy/settings.json
//
// Settings here are app-behavior flags the UI reads at boot and (later)
// writes from Preferences.

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { logWarn } from './logger';
import type {
  AppSettings,
  CaptureRig,
  CaptureRigChannel,
  PreflightBaseline,
  CustomIdealProfile,
  RecordRig,
  RecordRigTrack,
  RecordTrackSet,
  PersistedChannelGroup,
  InputLevelSetting,
  SoundcheckBus,
  GradingRubricOverrides,
  VocalProfileRecord,
  VocalProfileEqBand,
} from './ipc/api';
import { GRADING_RUBRIC_KEYS, GRADING_RUBRIC_BOUNDS, MIXER_ATTENTION_CAPS, DEFAULT_MIXER_ATTENTION_CAP, type MixerAttentionCap } from './ipc/api';
import { MIXER_ASSIST_BINARY_PATH_MAX_LEN, MIXER_ASSIST_ENDPOINT_MAX_LEN, MIXER_ASSIST_MODEL_MAX_LEN } from './ipc/api';
import { TRIM_MIN_DB, TRIM_MAX_DB } from './ipc/input-trim';
import { FEATURE_FLAG_IDS, type FeatureFlagOverrides } from './feature-flags';

// These DTOs are homed in ipc/api.ts (TD-011, #405) — the renderer-safe
// boundary type both tsc programs share — and re-exported here so existing
// importers of './settings' don't need to change their import path.
export type { AppSettings, CaptureRig, CaptureRigChannel, PreflightBaseline, CustomIdealProfile, PersistedChannelGroup, SoundcheckBus };

// ── Per-field invariants (SETTING_SPECS) ────────────────────────────────────
// Every AppSettings field's default, file-layer sanitizer, IPC-patch
// sanitizer, and (for the three env-backed fields) read-time env layering is
// declared exactly once here (#747). getSettings()/writeSettingsFile() and the
// update-settings IPC whitelist all derive from SETTING_SPECS, so a new
// setting is one spec entry plus the AppSettings/UpdateSettingsPatch types in
// ipc/api.ts — not ~8 scattered edit sites.

// Cap on a single channel label's stored length (#482) — same value as the
// renderer's MAX_LABEL_LEN (liveCaptureStore.ts / inline-app.js). Kept in sync
// by settings-length-caps-drift.test.ts since the renderer and this
// main-process guard must agree on what "too long" means.
export const MAX_CHANNEL_LABEL_LEN = 40;
// Cap on a group name's stored length (#483) — same value/rationale as
// MAX_CHANNEL_LABEL_LEN, kept as its own named constant since a group name and
// a channel label are conceptually distinct fields that happen to share a cap.
const MAX_GROUP_NAME_LEN = 40;
// Cap on a stored instrument-profile override id (#524) — mirrors the
// renderer's instrument-profiles.js MAX_PROFILE_ID_LEN, guarded by
// settings-length-caps-drift.test.ts.
export const MAX_PROFILE_ID_LEN = 64;
// Cap on the persisted Share Image church-name setting (#265) — mirrors the
// renderer's share-card.ts MAX_CHURCH_NAME_LEN, guarded by
// settings-length-caps-drift.test.ts. Defined here too since main can't import
// from the renderer program.
export const MAX_SHARE_CHURCH_NAME_LEN = 40;
// Cap on the persisted secondary measurement device name (#460). OS device
// names are short; the cap only guards a hand-crafted settings.json payload
// from bloating the stored preference.
const MAX_MEASUREMENT_DEVICE_NAME_LEN = 128;
// Cap on the persisted last-active app mode string (#1405). Every real
// WorkspaceMode name (mode-switch.ts) is well under this; it only guards a
// hand-crafted settings.json payload, same rationale as the device-name cap.
const MAX_LAST_APP_MODE_LEN = 20;
// Valid range for weeklyReminderServiceDay (#268) — 0 = Sunday … 6 = Saturday,
// matching Date.prototype.getDay().
const MIN_SERVICE_DAY = 0;
const MAX_SERVICE_DAY = 6;
// Valid range for splCalibrationOffsetDb (#846). An offset is
// meterSPL − appdBFS: a 30-150 dB SPL meter reading minus a dBFS value in
// [-120, 0] can only land inside these bounds, so anything outside is a
// corrupt file or a bad patch, not a real calibration.
const MIN_SPL_OFFSET_DB = 0;
const MAX_SPL_OFFSET_DB = 300;
// Cap on a saved soundcheck bus name (#756) — mirrors MAX_GROUP_NAME_LEN's
// cap/rationale; a bus name is a short display label, not prose.
export const MAX_BUS_NAME_LEN = 40;
// Cap on a saved soundcheck bus match pattern (#756) — same value/rationale
// as MAX_BUS_NAME_LEN, kept as its own named constant since a pattern and a
// name are conceptually distinct fields that happen to share a cap.
export const MAX_BUS_PATTERN_LEN = 40;
// Cap on the number of stored custom ideal EQ curves (#1523) — mirrors the
// renderer's ideal-curves.js MAX_CUSTOM_PROFILES.
export const MAX_CUSTOM_IDEAL_PROFILES = 24;
// Cap on a stored Record tab track label: mirrors the renderer's
// record-take.ts MAX_TRACK_NAME_LENGTH, guarded by
// settings-length-caps-drift.test.ts.
export const MAX_RECORD_TRACK_LABEL_LEN = 40;
// Cap on a saved record rig name, same rationale as MAX_GROUP_NAME_LEN.
export const MAX_RECORD_RIG_NAME_LEN = 40;
// Cap on the number of saved record rigs, same rationale as
// MAX_CUSTOM_IDEAL_PROFILES.
export const MAX_RECORD_RIGS = 24;
// Cap on saved vocalist fingerprints (#1939), same rationale as
// MAX_CUSTOM_IDEAL_PROFILES: a worship team rarely has more than a few dozen
// singer + mic pairs, and each entry carries two 48-point arrays.
export const MAX_VOCAL_PROFILES = 48;
// Cap on a stored vocal profile name or mic label — mirrors audio-engine's
// MAX_FINGERPRINT_NAME_LENGTH, guarded by settings-length-caps-drift.test.ts.
export const MAX_VOCAL_PROFILE_LABEL_LEN = 60;
// Cap on a stored vocal profile's spectrum grid. The live grid is 48 points;
// the cap only guards a hand-crafted payload.
export const MAX_VOCAL_PROFILE_POINTS = 256;
// Cap on the tracks one record rig or the active track list may hold. A 64
// input Dante device plus a few interfaces stays well under it; it only guards
// a hand-crafted settings.json payload.
export const MAX_RECORD_RIG_TRACKS = 256;
// Cap on a stored record track device name, same rationale as
// MAX_MEASUREMENT_DEVICE_NAME_LEN.
export const MAX_RECORD_DEVICE_NAME_LEN = 128;
// Cap on a saved record rig id (and the active list's rigId). The renderer
// mints UUIDs (36 chars); the cap only guards a hand-crafted payload.
export const MAX_RECORD_RIG_ID_LEN = 80;

/** A plain, non-array, non-null object. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Guards the update-settings whitelist for channelLabels (#482): `null` when
// `value` isn't a plain non-array object (the patch key is then ignored
// entirely, leaving the stored map untouched). Otherwise rebuilds the map
// from scratch — callers send the FULL next map, so this replaces rather than
// deep-merges with whatever was previously stored.
export function sanitizeChannelLabels(value: unknown): Record<string, Record<string, string>> | null {
  if (!isPlainObject(value)) return null;

  const clean: Record<string, Record<string, string>> = {};
  for (const [deviceName, tokenMap] of Object.entries(value)) {
    if (!isPlainObject(tokenMap)) continue;
    const labels: Record<string, string> = {};
    for (const [token, label] of Object.entries(tokenMap)) {
      if (token === '' || typeof label !== 'string') continue;
      const trimmed = label.trim().slice(0, MAX_CHANNEL_LABEL_LEN);
      if (trimmed === '') continue;
      labels[token] = trimmed;
    }
    if (Object.keys(labels).length > 0) clean[deviceName] = labels;
  }
  return clean;
}

function finiteIn(v: unknown, min: number, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
}

// Sanitizes the per-device Input level map (Analyze Live): `null` when `value`
// isn't a plain object. Each device keeps a hardware `volume` (0..1) and/or a
// software `trimDb` (clamped to the trim range); an entry with neither, or
// with an empty device name, is dropped. Callers send the FULL next map.
function sanitizeInputLevels(value: unknown): Record<string, InputLevelSetting> | null {
  if (!isPlainObject(value)) return null;
  const clean: Record<string, InputLevelSetting> = {};
  for (const [deviceName, entry] of Object.entries(value)) {
    if (deviceName === '' || !isPlainObject(entry)) continue;
    const setting: InputLevelSetting = {};
    const volume = finiteIn(entry.volume, 0, 1);
    const trimDb = finiteIn(entry.trimDb, TRIM_MIN_DB, TRIM_MAX_DB);
    if (volume !== undefined) setting.volume = volume;
    if (trimDb !== undefined) setting.trimDb = trimDb;
    if (Object.keys(setting).length > 0) clean[deviceName] = setting;
  }
  return clean;
}

// Guards the update-settings whitelist for channelGroups (#483): `null` when
// `value` isn't a plain non-array object (the patch key is then ignored
// entirely, leaving the stored map untouched). Otherwise rebuilds the map
// from scratch — callers send the FULL next map, so this replaces rather than
// deep-merges with whatever was previously stored. Mirrors
// sanitizeChannelLabels's discipline, extended for the group shape:
//  - a group needs a non-empty (post-trim) `name`, capped at MAX_GROUP_NAME_LEN
//  - `members` is filtered to non-negative integers, deduped in order
//  - `collapsed` is kept only when it's literally `true`
//  - a group with an empty `members` list is still kept (a named empty group
//    is legal — "No strips assigned"); a device whose group list ends up
//    empty is dropped (absence hydrates to [], same as channelLabels)
export function sanitizeChannelGroups(value: unknown): Record<string, PersistedChannelGroup[]> | null {
  if (!isPlainObject(value)) return null;

  const clean: Record<string, PersistedChannelGroup[]> = {};
  for (const [deviceName, groupList] of Object.entries(value)) {
    if (!Array.isArray(groupList)) continue;
    const groups: PersistedChannelGroup[] = [];
    for (const g of groupList) {
      if (!isPlainObject(g) || typeof g.name !== 'string') continue;
      const name = g.name.trim().slice(0, MAX_GROUP_NAME_LEN);
      if (name === '') continue;
      const seen = new Set<number>();
      const members: number[] = [];
      if (Array.isArray(g.members)) {
        for (const m of g.members) {
          if (Number.isInteger(m) && (m as number) >= 0 && !seen.has(m as number)) {
            seen.add(m as number);
            members.push(m as number);
          }
        }
      }
      const group: PersistedChannelGroup = { name, members };
      if (g.collapsed === true) group.collapsed = true;
      groups.push(group);
    }
    if (groups.length > 0) clean[deviceName] = groups;
  }
  return clean;
}

// Guards the update-settings whitelist for inputInstrumentProfiles (#524):
// `null` when `value` isn't a plain non-array object (the patch key is then
// ignored entirely, leaving the stored map untouched). Otherwise rebuilds the
// map from scratch — callers send the FULL next map, so this replaces rather
// than deep-merges with whatever was previously stored. Exact mirror of
// sanitizeChannelLabels. Deliberately does NOT validate the profile id against
// the renderer's built-in profile list — that list lives in instrument-
// profiles.js and an unknown id is already treated as "auto" on read
// (effectiveProfileId), so structural sanitization is sufficient here and
// keeps the main process decoupled from the renderer's profile catalog.
export function sanitizeInputInstrumentProfiles(value: unknown): Record<string, Record<string, string>> | null {
  if (!isPlainObject(value)) return null;

  const clean: Record<string, Record<string, string>> = {};
  for (const [deviceName, tokenMap] of Object.entries(value)) {
    if (!isPlainObject(tokenMap)) continue;
    const profiles: Record<string, string> = {};
    for (const [token, profileId] of Object.entries(tokenMap)) {
      if (token === '' || typeof profileId !== 'string') continue;
      const trimmed = profileId.trim().slice(0, MAX_PROFILE_ID_LEN);
      if (trimmed === '') continue;
      profiles[token] = trimmed;
    }
    if (Object.keys(profiles).length > 0) clean[deviceName] = profiles;
  }
  return clean;
}

// Guards the update-settings whitelist for shareChurchName (#265): `null`
// when `value` isn't a string (the patch key is then ignored entirely,
// leaving the stored setting untouched). Otherwise trims and caps the
// length — an empty string is a valid, meaningful result (it's how the user
// clears the name back to the privacy-preserving default).
export function sanitizeShareChurchName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().slice(0, MAX_SHARE_CHURCH_NAME_LEN);
}

// Guards the update-settings whitelist for soundcheckBuses (#756): `null` when
// `value` isn't an array (the patch key is then ignored entirely, leaving the
// stored list untouched). Otherwise rebuilds the array from scratch — callers
// send the FULL next list, so this replaces rather than deep-merges with
// whatever was previously stored (same discipline as sanitizeChannelGroups).
// Per entry, skip unless: it's a plain object; `id`/`name`/`pattern` are
// non-empty (post-trim) strings capped at their named length caps; `pattern`
// contains at least one [A-Za-z0-9] char (a pattern with no alphanumeric
// content can never match anything, so it's malformed, not merely useless);
// `outputChannel` is a non-negative integer. Duplicate ids are dropped
// keeping the first occurrence.
export function sanitizeSoundcheckBuses(value: unknown): SoundcheckBus[] | null {
  if (!Array.isArray(value)) return null;

  const clean: SoundcheckBus[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.id !== 'string') continue;
    const id = entry.id.trim().slice(0, MAX_BUS_NAME_LEN);
    if (id === '' || seen.has(id)) continue;
    if (typeof entry.name !== 'string') continue;
    const name = entry.name.trim().slice(0, MAX_BUS_NAME_LEN);
    if (name === '') continue;
    if (typeof entry.pattern !== 'string') continue;
    const pattern = entry.pattern.trim().slice(0, MAX_BUS_PATTERN_LEN);
    if (pattern === '' || !/[A-Za-z0-9]/.test(pattern)) continue;
    if (!Number.isInteger(entry.outputChannel) || (entry.outputChannel as number) < 0) continue;
    seen.add(id);
    clean.push({ id, name, pattern, outputChannel: entry.outputChannel as number });
  }
  return clean;
}

/**
 * Rubric overrides (Settings ▸ Grading ▸ Rubric): keep only the keys in
 * GRADING_RUBRIC_KEYS whose value is a finite number inside that key's
 * GRADING_RUBRIC_BOUNDS span (sign included), drop everything else silently.
 * Ordering between paired keys (min ≤ max, check ≤ good, hot ≤ severe) is
 * repaired at the effective layer by grading.js's configForProfile, which is
 * the only place that sees the override next to the profile default it pairs
 * with. Returns null for a non-object so the file layer can repair to {} and
 * the patch layer can reject the write.
 */
export function sanitizeGradingRubric(value: unknown): GradingRubricOverrides | null {
  if (!isPlainObject(value)) return null;
  const clean: GradingRubricOverrides = {};
  for (const key of GRADING_RUBRIC_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const { min, max } = GRADING_RUBRIC_BOUNDS[key];
    if (v < min || v > max) continue;
    clean[key] = v;
  }
  return clean;
}

/**
 * Per-field spec describing one AppSettings field's invariants (#747): its
 * default value, its file-layer sanitizer, its (optional) IPC-patch
 * sanitizer, and its (optional) read-time env layering. SETTING_SPECS is the
 * single owner — getSettings()/writeSettingsFile() iterate it and the
 * update-settings IPC whitelist derives from sanitizePatch.
 *
 * Generic over the field's VALUE type (not its key): the map is declared as
 * `{ [K in keyof AppSettings]: SettingSpec<AppSettings[K]> }`, so T is e.g.
 * `string` for idealProfile or `boolean` for usageSignalEnabled.
 */
export interface SettingSpec<T> {
  default: T;
  sanitizeFile: (v: unknown) => T;
  sanitizePatch?: (v: unknown) => T | undefined;
  envRead?: (fileValue: T) => T;
}

// Every key of AppSettings gets exactly one entry — enforced at compile time
// by the mapped type (`-?` so a type-optional field still needs its entry)
// and at runtime by settings.test.ts's spec-coverage test.
// Each entry lifts the field's semantics verbatim from the pre-#747 code so
// behavior is byte-identical.
export const SETTING_SPECS: { [K in keyof AppSettings]-?: SettingSpec<AppSettings[K]> } = {
  idealProfile: {
    default: '',
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.idealProfile.default) as string),
    sanitizePatch: (v) => (typeof v === 'string' ? v : undefined),
    envRead: (f) => process.env.SOUND_BUDDY_IDEAL_PROFILE?.trim() || f,
  },
  customIdealProfiles: {
    // Returns the stored array by reference, exactly as the pre-#747
    // fileCustomIdealProfiles did — not patchable via IPC. Profiles have
    // their own CRUD surface (#1523): saveCustomIdealProfiles() below, wired
    // to the Pro-gated 'save-custom-ideal-profiles' IPC handler. No env layer.
    default: [],
    sanitizeFile: (v) => (Array.isArray(v) ? v : SETTING_SPECS.customIdealProfiles.default),
  },
  storageDir: {
    default: '',
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.storageDir.default) as string),
    sanitizePatch: (v) => (typeof v === 'string' ? v.trim() : undefined),
    envRead: (f) => process.env.SOUND_BUDDY_STORAGE_DIR?.trim() || f,
  },
  rigs: {
    default: [],
    // Fresh array literal for the default case so callers can never mutate a
    // shared default — not patchable via IPC (rigs have dedicated CRUD IPC).
    sanitizeFile: (v) => (Array.isArray(v) ? v : []),
  },
  activeRigId: {
    default: null,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.activeRigId.default) as string | null),
  },
  lastAppMode: {
    default: '',
    sanitizeFile: (v) => (typeof v === 'string' ? v : SETTING_SPECS.lastAppMode.default),
    sanitizePatch: (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_LAST_APP_MODE_LEN) : undefined),
  },
  usageSignalEnabled: {
    // Default-on since v0.9.18 (anonymous usage signals, never audio), with an
    // opt-out in Settings → Privacy. A persisted false — including one
    // backfilled by an earlier version's default — is kept as an opt-out.
    default: true,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.usageSignalEnabled.default) as boolean),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  channelLabels: {
    default: {},
    sanitizeFile: (v) => (isPlainObject(v) ? (v as Record<string, Record<string, string>>) : {}),
    sanitizePatch: (v) => sanitizeChannelLabels(v) ?? undefined,
  },
  channelGroups: {
    default: {},
    sanitizeFile: (v) => (isPlainObject(v) ? (v as Record<string, PersistedChannelGroup[]>) : {}),
    sanitizePatch: (v) => sanitizeChannelGroups(v) ?? undefined,
  },
  inputInstrumentProfiles: {
    default: {},
    sanitizeFile: (v) => (isPlainObject(v) ? (v as Record<string, Record<string, string>>) : {}),
    sanitizePatch: (v) => sanitizeInputInstrumentProfiles(v) ?? undefined,
  },
  inputLevels: {
    default: {},
    sanitizeFile: (v) => sanitizeInputLevels(v) ?? {},
    sanitizePatch: (v) => sanitizeInputLevels(v) ?? undefined,
  },
  crashReportingEnabled: {
    default: false,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.crashReportingEnabled.default) as boolean),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  liveAdjustmentsEnabled: {
    default: false,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.liveAdjustmentsEnabled.default) as boolean),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  vocalAutoEqEnabled: {
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.vocalAutoEqEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  vocalAutoEqConsoleWriteEnabled: {
    // #1940: the second, separate opt-in for the coach's "Apply to console".
    // Main re-reads it (with consoleNetworkConsentGranted) before every write.
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.vocalAutoEqConsoleWriteEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  virtualSoundcheckApplyEnabled: {
    // ADR-0176 §8: the Labs gate for Virtual Soundcheck writes. No env layer.
    // Main re-reads it (with consent and the session arm) before every write.
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.virtualSoundcheckApplyEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  vocalProfiles: {
    // Not patchable via IPC — saveVocalProfiles() below is the only writer.
    default: [],
    sanitizeFile: (v) => sanitizeVocalProfiles(v),
  },
  advancedFeaturesEnabled: {
    default: false,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.advancedFeaturesEnabled.default) as boolean),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
    envRead: (f) => envBool('SOUND_BUDDY_ADVANCED_FEATURES') ?? f,
  },
  // Dark feature flag for epic #1462 (#1463). Unlike advancedFeaturesEnabled
  // there is no derived default — a fresh install is always off. sanitizeFile
  // uses the explicit typeof check rather than the `?? default` form so a
  // hand-edited non-boolean (e.g. "yes") repairs to false: a dark kill switch
  // must fail closed, never coerce truthy.
  lineCheckCalibrationEnabled: {
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.lineCheckCalibrationEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
    envRead: (f) => envBool('SOUND_BUDDY_LINE_CHECK_CALIBRATION') ?? f,
  },
  shareChurchName: {
    default: '',
    sanitizeFile: (v) => (typeof v === 'string' ? v : SETTING_SPECS.shareChurchName.default),
    sanitizePatch: (v) => sanitizeShareChurchName(v) ?? undefined,
  },
  weeklyReminderEnabled: {
    default: false,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.weeklyReminderEnabled.default) as boolean),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  weeklyReminderServiceDay: {
    default: 0,
    sanitizeFile: (v) =>
      typeof v === 'number' && Number.isInteger(v) && v >= MIN_SERVICE_DAY && v <= MAX_SERVICE_DAY
        ? v
        : SETTING_SPECS.weeklyReminderServiceDay.default,
    sanitizePatch: (v) =>
      typeof v === 'number' && Number.isInteger(v) && v >= MIN_SERVICE_DAY && v <= MAX_SERVICE_DAY
        ? v
        : undefined,
  },
  liveEqPaneWidth: {
    default: 360,
    sanitizeFile: (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : SETTING_SPECS.liveEqPaneWidth.default),
    sanitizePatch: (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined),
  },
  measurementDeviceName: {
    default: '',
    sanitizeFile: (v) => (typeof v === 'string' ? v : SETTING_SPECS.measurementDeviceName.default),
    sanitizePatch: (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_MEASUREMENT_DEVICE_NAME_LEN) : undefined),
  },
  gradingProfile: {
    default: 'casual',
    sanitizeFile: (v) => (v === 'casual' || v === 'broadcast' ? v : SETTING_SPECS.gradingProfile.default),
    sanitizePatch: (v) => (v === 'casual' || v === 'broadcast' ? v : undefined),
  },
  gradingRubric: {
    // Fresh object per read so callers can never mutate a shared default. A
    // corrupted file value repairs to {} (every threshold back to the profile
    // default); a patch that is not a plain object is dropped, and {} is the
    // explicit "reset to defaults" patch.
    default: {},
    sanitizeFile: (v) => sanitizeGradingRubric(v) ?? {},
    sanitizePatch: (v) => sanitizeGradingRubric(v) ?? undefined,
  },
  // Tier 2 (console-network) consent (#378 / ADR-0006). sanitizeFile is
  // unchanged from today so updateSettings({ consoleNetworkConsentGranted:
  // true }) (settings.test.ts) and grantConsoleNetworkConsent() still persist
  // true. sanitizePatch REJECTS true — a true patch is dropped at the
  // update-settings IPC boundary, so Settings can only ever revoke (false);
  // granting goes exclusively through the dedicated grant-console-network-
  // consent IPC (ipc/settings.ts → grantConsoleNetworkConsent()).
  consoleNetworkConsentGranted: {
    default: false,
    sanitizeFile: (v) => ((v ?? SETTING_SPECS.consoleNetworkConsentGranted.default) as boolean),
    sanitizePatch: (v) => (v === false ? false : undefined),
  },
  soundcheckBuses: {
    default: [],
    sanitizeFile: (v) => sanitizeSoundcheckBuses(v) ?? [],
    sanitizePatch: (v) => sanitizeSoundcheckBuses(v) ?? undefined,
  },
  splCalibrationOffsetDb: {
    default: null,
    sanitizeFile: (v) =>
      typeof v === 'number' && Number.isFinite(v) && v >= MIN_SPL_OFFSET_DB && v <= MAX_SPL_OFFSET_DB
        ? v
        : SETTING_SPECS.splCalibrationOffsetDb.default,
    // null is the explicit "reset to uncalibrated" patch and must survive.
    sanitizePatch: (v) =>
      v === null
        ? null
        : typeof v === 'number' && Number.isFinite(v) && v >= MIN_SPL_OFFSET_DB && v <= MAX_SPL_OFFSET_DB
          ? v
          : undefined,
  },
  mixerAttentionCap: {
    default: DEFAULT_MIXER_ATTENTION_CAP,
    sanitizeFile: (v) => (isMixerAttentionCap(v) ? v : SETTING_SPECS.mixerAttentionCap.default),
    sanitizePatch: (v) => (isMixerAttentionCap(v) ? v : undefined),
  },
  mixerCloudAssistEnabled: {
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.mixerCloudAssistEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  mixerLocalAssistEnabled: {
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.mixerLocalAssistEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  mixerCloudAssistBinaryPath: {
    default: '',
    sanitizeFile: (v) => sanitizeAssistBinaryPath(v) ?? SETTING_SPECS.mixerCloudAssistBinaryPath.default,
    sanitizePatch: (v) => sanitizeAssistBinaryPath(v),
  },
  mixerLocalAssistEndpoint: {
    default: '',
    sanitizeFile: (v) => sanitizeAssistText(v, MIXER_ASSIST_ENDPOINT_MAX_LEN) ?? SETTING_SPECS.mixerLocalAssistEndpoint.default,
    sanitizePatch: (v) => sanitizeAssistText(v, MIXER_ASSIST_ENDPOINT_MAX_LEN),
  },
  mixerLocalAssistModel: {
    default: '',
    sanitizeFile: (v) => sanitizeAssistText(v, MIXER_ASSIST_MODEL_MAX_LEN) ?? SETTING_SPECS.mixerLocalAssistModel.default,
    sanitizePatch: (v) => sanitizeAssistText(v, MIXER_ASSIST_MODEL_MAX_LEN),
  },
  // #1843: the persisted Mixer tab toggle. Default ON. Deliberately not the
  // feature-flag registry (the `mixer` flag gates the tab; this hides it) and
  // no env layer: hiding the tab is a user preference.
  mixerTabEnabled: {
    default: true,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.mixerTabEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  // Settings ▸ General ▸ Multitrack recording. Default OFF. Turns the `record`
  // feature flag on while featureFlagOverrides has no `record` entry
  // (resolveAppFeatureFlags). updateSettings keeps the two in step.
  multitrackRecordEnabled: {
    default: false,
    sanitizeFile: (v) => (typeof v === 'boolean' ? v : SETTING_SPECS.multitrackRecordEnabled.default),
    sanitizePatch: (v) => (typeof v === 'boolean' ? v : undefined),
  },
  // Settings ▸ Labs ▸ Feature flags. Default {}. A full-map replace through
  // update-settings; SOUND_BUDDY_FEATURES still wins at resolve time.
  featureFlagOverrides: {
    default: {},
    // A missing key (settings.json predates it) is the plain default, no warning.
    sanitizeFile: (v) => (v === undefined ? {} : (sanitizeFeatureFlagOverridesLogged(v, 'settings.json') ?? {})),
    sanitizePatch: (v) => sanitizeFeatureFlagOverridesLogged(v, 'update-settings') ?? undefined,
  },
  // Saved Record tab rigs. Not patchable via IPC: rigs have their own
  // Pro-gated full-list replace (saveRecordRigs below, 'save-record-rigs').
  // Fresh array for the default case so callers never mutate a shared default.
  recordRigs: {
    default: [],
    sanitizeFile: (v) => sanitizeRecordRigs(v),
  },
  // The Record tab's active track list, written after every user edit
  // through update-settings. No env layer.
  recordTracks: {
    default: { tracks: [], rigId: null },
    sanitizeFile: (v) => sanitizeRecordTrackSet(v) ?? { tracks: [], rigId: null },
    sanitizePatch: (v) => sanitizeRecordTrackSet(v) ?? undefined,
  },
};

/**
 * The featureFlagOverrides setting, keeping only known FEATURE_FLAG_IDS keys
 * with boolean values. null when `v` is not a plain object.
 */
export function sanitizeFeatureFlagOverrides(v: unknown): FeatureFlagOverrides | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: FeatureFlagOverrides = {};
  for (const id of FEATURE_FLAG_IDS) {
    const value = (v as Record<string, unknown>)[id];
    if (typeof value === 'boolean') out[id] = value;
  }
  return out;
}

/**
 * sanitizeFeatureFlagOverrides, plus one warning (`context`, an error code and
 * the dropped-entry count, never the values) when anything was dropped.
 */
function sanitizeFeatureFlagOverridesLogged(v: unknown, context: string): FeatureFlagOverrides | null {
  const clean = sanitizeFeatureFlagOverrides(v);
  const dropped = clean === null ? 'all' : Object.keys(v as object).length - Object.keys(clean).length;
  if (dropped !== 0) logWarn(`${context}: featureFlagOverrides dropped invalid entries (code=invalid-override, count=${dropped})`);
  return clean;
}

/**
 * Keeps Settings ▸ General ▸ Multitrack recording and the Labs `record` flag
 * in step: a patch that sets featureFlagOverrides.record also sets
 * multitrackRecordEnabled, and a patch that sets only multitrackRecordEnabled
 * also updates an existing `record` override (which would otherwise shadow it).
 */
export function syncRecordFlagPatch(patch: Partial<AppSettings>, file: Partial<AppSettings>): Partial<AppSettings> {
  const overrideRecord = patch.featureFlagOverrides?.record;
  if (overrideRecord !== undefined && patch.multitrackRecordEnabled === undefined) {
    return { ...patch, multitrackRecordEnabled: overrideRecord };
  }
  const current = patch.featureFlagOverrides ?? sanitizeFeatureFlagOverrides(file.featureFlagOverrides) ?? {};
  if (patch.multitrackRecordEnabled !== undefined && overrideRecord === undefined && current.record !== undefined) {
    return { ...patch, featureFlagOverrides: { ...current, record: patch.multitrackRecordEnabled } };
  }
  return patch;
}

// ── Record tab tracks and rigs ──────────────────────────────────────────────
// A track channel token is one stream.py token: "N" (mono) or "N-(N+1)"
// (stereo, any parity), 0-based, canonical (no leading zeros) so the same
// input always has one spelling and overlap checks compare like with like.
const RECORD_TRACK_TOKEN = /^(0|[1-9]\d{0,2})(?:-(0|[1-9]\d{0,2}))?$/;

/** Whether `token` is a mono "N" or adjacent stereo "N-(N+1)" channel token. */
export function isRecordTrackToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  const m = RECORD_TRACK_TOKEN.exec(token);
  if (!m) return false;
  return m[2] === undefined || Number(m[2]) === Number(m[1]) + 1;
}

// The 0-based input channels a valid track token covers.
function trackTokenChannels(token: string): number[] {
  return token.split('-').map(Number);
}

// An id: trimmed, non-empty, at most `maxLen`, no NUL; otherwise null.
function boundedText(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (trimmed === '' || trimmed.length > maxLen || trimmed.includes('\0')) return null;
  return trimmed;
}

// A user typed name: trimmed, non-empty, no NUL, cut to `maxLen` CODE POINTS
// (the renderer's record-take.ts caps names the same way, so an emoji is never
// split and a name the renderer allowed is never cut or dropped here).
function cappedName(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string' || v.includes('\0')) return null;
  const capped = Array.from(v.trim()).slice(0, maxLen).join('').trim();
  return capped === '' ? null : capped;
}

// A device name is matched byte for byte at recall, so it is never trimmed.
// '' is the system default input, a valid device name.
function recordDeviceName(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_RECORD_DEVICE_NAME_LEN || v.includes('\0')) return null;
  return v;
}

/** One untrusted track entry, rebuilt structurally, or null when invalid. */
export function sanitizeRecordRigTrack(entry: unknown): RecordRigTrack | null {
  if (!isPlainObject(entry)) return null;
  const deviceName = recordDeviceName(entry.deviceName);
  if (deviceName === null) return null;
  if (!isRecordTrackToken(entry.channels)) return null;
  const label = cappedName(entry.label, MAX_RECORD_TRACK_LABEL_LEN);
  if (label === null) return null;
  return { deviceName, channels: entry.channels, label };
}

// A track list: invalid entries dropped, capped, and one input channel used by
// at most one track per device (a later overlapping track is dropped), which
// the Record tab's mono/stereo flip rules rely on.
function sanitizeRecordRigTracks(v: unknown): RecordRigTrack[] {
  if (!Array.isArray(v)) return [];
  const kept: RecordRigTrack[] = [];
  const used = new Map<string, Set<number>>();
  for (const entry of v) {
    if (kept.length >= MAX_RECORD_RIG_TRACKS) break;
    const track = sanitizeRecordRigTrack(entry);
    if (!track) continue;
    const channels = trackTokenChannels(track.channels);
    const taken = used.get(track.deviceName) ?? new Set<number>();
    if (channels.some((c) => taken.has(c))) continue;
    for (const c of channels) taken.add(c);
    used.set(track.deviceName, taken);
    kept.push(track);
  }
  return kept;
}

/** One untrusted rig entry, rebuilt structurally, or null when invalid. */
export function sanitizeRecordRig(entry: unknown): RecordRig | null {
  if (!isPlainObject(entry)) return null;
  const id = boundedText(entry.id, MAX_RECORD_RIG_ID_LEN);
  const name = cappedName(entry.name, MAX_RECORD_RIG_NAME_LEN);
  if (id === null || name === null) return null;
  return {
    id,
    name,
    tracks: sanitizeRecordRigTracks(entry.tracks),
    hear: entry.hear === true,
    savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : '',
  };
}

/** A stored or saved rig list: invalid and repeated-id entries dropped, capped. */
export function sanitizeRecordRigs(v: unknown): RecordRig[] {
  if (!Array.isArray(v)) return [];
  const kept: RecordRig[] = [];
  for (const entry of v) {
    if (kept.length >= MAX_RECORD_RIGS) break;
    const rig = sanitizeRecordRig(entry);
    if (rig && !kept.some((r) => r.id === rig.id)) kept.push(rig);
  }
  return kept;
}

/** A stored or patched active track list, or null when not an object. */
export function sanitizeRecordTrackSet(v: unknown): RecordTrackSet | null {
  if (!isPlainObject(v)) return null;
  return { tracks: sanitizeRecordRigTracks(v.tracks), rigId: boundedText(v.rigId, MAX_RECORD_RIG_ID_LEN) };
}

function sanitizeAssistText(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length <= maxLen && !trimmed.includes('\0') ? trimmed : undefined;
}

function sanitizeAssistBinaryPath(v: unknown): string | undefined {
  const trimmed = sanitizeAssistText(v, MIXER_ASSIST_BINARY_PATH_MAX_LEN);
  return trimmed === '' || trimmed?.startsWith('/') ? trimmed : undefined;
}

export function isMixerAttentionCap(v: unknown): v is MixerAttentionCap {
  return (MIXER_ATTENTION_CAPS as readonly unknown[]).includes(v);
}

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

/**
 * Read the raw settings.json (file layer only — no defaults, no env). Returns
 * `{}` when the file is absent or unreadable. This is the single source the
 * layered-persistence writers mutate, so an env override is never baked in.
 */
function readSettingsFile(context: string): Partial<AppSettings> {
  try {
    const p = settingsPath();
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<AppSettings>;
  } catch (err) {
    logWarn(`could not read settings.json ${context}: ${String(err)}`);
  }
  return {};
}

function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function deriveAdvancedFeaturesDefault(file: Partial<AppSettings>): boolean {
  const activeRigId = file.activeRigId;
  return (typeof activeRigId === 'string' && activeRigId.trim().length > 0)
    || file.consoleNetworkConsentGranted === true;
}

function fileLayerValue<K extends keyof AppSettings>(file: Partial<AppSettings>, key: K): AppSettings[K] {
  if (key === 'advancedFeaturesEnabled' && !hasOwn(file, key)) {
    return deriveAdvancedFeaturesDefault(file) as AppSettings[K];
  }
  // The cast only narrows away the `undefined` a type-optional field
  // (inputLevels) adds to AppSettings[K]; sanitizeFile always returns a value.
  return SETTING_SPECS[key].sanitizeFile(file[key]) as AppSettings[K];
}

/**
 * Persist the file layer, preserving any fields not being changed — including
 * unknown top-level keys a future version may add. Every known key is
 * backfilled through its SETTING_SPECS.sanitizeFile so a corrupted or absent
 * value is repaired to the field's default. Callers pass the mutated file
 * view — never getSettings()'s env-resolved view — so transient env overrides
 * stay read-time only. Rethrows a write failure so a lost save surfaces to the
 * caller instead of resolving as a silent success.
 */
function writeSettingsFile(file: Partial<AppSettings>): void {
  const persisted: Record<string, unknown> = { ...file };
  for (const key of Object.keys(SETTING_SPECS) as Array<keyof AppSettings>) {
    // The heterogeneous mapped-type union (one SettingSpec per field) is not
    // directly indexable-and-callable under tsc --noEmit, so each entry is
    // widened to the shared SettingSpec<union> shape (see getSettings below).
    const spec = SETTING_SPECS[key] as SettingSpec<AppSettings[keyof AppSettings]>;
    persisted[key] = key === 'advancedFeaturesEnabled' && !hasOwn(file, key)
      ? deriveAdvancedFeaturesDefault(file)
      : spec.sanitizeFile(file[key]);
  }
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(persisted, null, 2));
  } catch (err) {
    logWarn(`could not write settings.json: ${String(err)}`);
    throw err;
  }
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name]?.trim().toLowerCase();
  if (v === undefined || v === '') return undefined;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** Read settings, layering file over defaults and env overrides over the file. */
export function getSettings(): AppSettings {
  const file = readSettingsFile('for read');
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(SETTING_SPECS) as Array<keyof AppSettings>) {
    const spec = SETTING_SPECS[key] as SettingSpec<AppSettings[keyof AppSettings]>;
    const fileValue = fileLayerValue(file, key);
    result[key] = spec.envRead ? spec.envRead(fileValue) : fileValue;
  }
  return result as unknown as AppSettings;
}

/** Merge and persist a partial update; returns the new settings. */
export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  // Persist the patch over the FILE contents (layered on defaults) — never over
  // getSettings()'s env-resolved view. Otherwise a transient env override would
  // be baked permanently into settings.json, silently defeating the
  // launch-time-only contract after the env var is removed. Env overrides stay
  // transient (read-time only).
  const file = readSettingsFile('before update');
  const nextFile = { ...file, ...syncRecordFlagPatch(patch, file) };
  writeSettingsFile(nextFile);
  // Return the effective settings (env overrides still apply for reads).
  return getSettings();
}

/**
 * The only main-side path that sets consoleNetworkConsentGranted=true
 * (ADR-0006 / #747). The generic update-settings patch path's sanitizePatch
 * rejects true, so this dedicated IPC-backed function is how the first-run
 * consent modal's Allow click persists consent.
 */
export function grantConsoleNetworkConsent(): AppSettings {
  return updateSettings({ consoleNetworkConsentGranted: true });
}

// ── Capture rigs (CRUD) ───────────────────────────────────────────────────────
// All mutations follow the same layered-persistence discipline as
// updateSettings: read the FILE layer → mutate → write the FILE layer. Env
// overrides for idealProfile are therefore never baked into a rig write, and
// rigs themselves have no env layer. File-layer sanitization lives in
// SETTING_SPECS (spec.sanitizeFile), not duplicated here.

/** All saved rigs, in stored order (env overrides don't touch rigs). */
export function listRigs(): CaptureRig[] {
  return SETTING_SPECS.rigs.sanitizeFile(readSettingsFile('for listRigs').rigs);
}

/** Find one rig by id, or undefined. */
export function getRig(id: string): CaptureRig | undefined {
  return listRigs().find((r) => r.id === id);
}

/**
 * Insert (new id) or replace-in-place (existing id) a rig; returns the effective
 * settings. A rig without an id gets a freshly generated one. Requires a
 * non-empty `name`; a missing name throws (minimal validation).
 */
export function upsertRig(rig: Omit<CaptureRig, 'id'> & { id?: string }): AppSettings {
  if (rig == null || typeof rig !== 'object' || typeof rig.name !== 'string' || rig.name === '') {
    throw new Error('upsertRig: rig.name is required');
  }
  const id = rig.id && typeof rig.id === 'string' ? rig.id : randomUUID();
  const next: CaptureRig = { ...rig, id };

  const file = readSettingsFile('before upsertRig');
  const rigs = [...SETTING_SPECS.rigs.sanitizeFile(file.rigs)];
  const idx = rigs.findIndex((r) => r.id === id);
  if (idx >= 0) rigs[idx] = next;
  else rigs.push(next);

  writeSettingsFile({ ...file, rigs });
  return getSettings();
}

/**
 * Remove a rig by id; returns the effective settings. Unknown id is a no-op.
 * If the removed rig was active, activeRigId is cleared to null.
 */
export function deleteRig(id: string): AppSettings {
  const file = readSettingsFile('before deleteRig');
  const current = SETTING_SPECS.rigs.sanitizeFile(file.rigs);
  // Unknown id — nothing to remove, so skip the write entirely.
  if (!current.some((r) => r.id === id)) return getSettings();

  const rigs = current.filter((r) => r.id !== id);
  const activeRigId = file.activeRigId === id ? null : (file.activeRigId ?? SETTING_SPECS.activeRigId.default);

  writeSettingsFile({ ...file, rigs, activeRigId });
  return getSettings();
}

/**
 * Select a rig as active; returns the effective settings. Passing null clears
 * the selection. An id not present among the saved rigs is ignored (no-op).
 */
export function setActiveRig(id: string | null): AppSettings {
  const file = readSettingsFile('before setActiveRig');
  const rigs = SETTING_SPECS.rigs.sanitizeFile(file.rigs);
  if (id !== null && !rigs.some((r) => r.id === id)) {
    // Unknown id — leave the selection untouched.
    return getSettings();
  }
  writeSettingsFile({ ...file, activeRigId: id });
  return getSettings();
}

// ── Custom ideal EQ curves (dedicated CRUD, #1523) ──────────────────────────
// The generic update-settings patch path always drops customIdealProfiles
// (SETTING_SPECS.customIdealProfiles has no sanitizePatch), so this is the
// only main-side path that persists them. The IPC handler
// ('save-custom-ideal-profiles') checks isEntitled('custom-eq-curves') before
// calling this — this function itself is unaware of licensing, matching the
// save-rig precedent (upsertRig/deleteRig are gated at the IPC layer, not here).

/**
 * Validate + construct a single stored custom ideal EQ curve entry from an
 * untrusted value. Mirrors the shape checks the renderer's ideal-curves.js
 * normalizeProfile applies client-side — never trust the renderer's raw
 * payload. Returns null for anything that doesn't structurally satisfy
 * CustomIdealProfile (a non-string id/label/description, or freqs/dbOffsets
 * that aren't same-length finite-number arrays).
 */
function sanitizeCustomIdealProfile(entry: unknown): CustomIdealProfile | null {
  if (!isPlainObject(entry)) return null;
  if (typeof entry.id !== 'string' || entry.id.trim() === '') return null;
  if (typeof entry.label !== 'string' || entry.label.trim() === '') return null;
  if (typeof entry.description !== 'string') return null;
  const isFiniteNumberArray = (v: unknown): v is number[] =>
    Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!isFiniteNumberArray(entry.freqs)) return null;
  if (!isFiniteNumberArray(entry.dbOffsets) || entry.dbOffsets.length !== entry.freqs.length) return null;

  const profile: CustomIdealProfile = {
    id: entry.id,
    label: entry.label,
    description: entry.description,
    freqs: entry.freqs,
    dbOffsets: entry.dbOffsets,
  };
  if (entry.source === 'manual' || entry.source === 'analysis') profile.source = entry.source;
  if (typeof entry.createdAt === 'string') profile.createdAt = entry.createdAt;
  if (typeof entry.updatedAt === 'string') profile.updatedAt = entry.updatedAt;
  return profile;
}

/**
 * Replace the full stored list of custom ideal EQ curves. `raw` is the
 * renderer's normalized CustomIdealProfile[], validated + reconstructed
 * structurally here (never trust the renderer): must be an array, and each
 * kept entry is capped at MAX_CUSTOM_IDEAL_PROFILES. Returns the merged
 * effective settings.
 */
export function saveCustomIdealProfiles(raw: unknown): AppSettings {
  if (!Array.isArray(raw)) {
    throw new Error('Custom EQ curves must be a list — reopen the curve editor and save again.');
  }
  const kept: CustomIdealProfile[] = [];
  for (const entry of raw) {
    if (kept.length >= MAX_CUSTOM_IDEAL_PROFILES) break;
    const profile = sanitizeCustomIdealProfile(entry);
    if (profile) kept.push(profile);
  }
  return updateSettings({ customIdealProfiles: kept });
}

// ── Vocal profiles (dedicated full list replace, #1939) ─────────────────────
// SETTING_SPECS.vocalProfiles has no sanitizePatch, so saveVocalProfiles is the
// only main-side path that persists them. Ungated: the vocal EQ coach is a Labs
// experiment and a fingerprint is only a spectrum plus an EQ.

const VOCAL_EQ_BAND_TYPES: ReadonlySet<string> = new Set(['lowCut', 'lowShelf', 'peq', 'veq', 'highShelf', 'highCut']);
const VOCAL_HPF_SLOPES: ReadonlySet<number> = new Set([12, 18, 24]);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// The console runs at 48 kHz; a band or HPF at or past Nyquist (or at 0 Hz, or
// with Q ≤ 0) has no defined biquad response and would turn the coach's math
// into NaN, so main refuses it rather than trusting the renderer.
const VOCAL_EQ_NYQUIST_HZ = 24000;
const isAudibleHz = (v: unknown): v is number => isFiniteNumber(v) && v > 0 && v < VOCAL_EQ_NYQUIST_HZ;

function sanitizeVocalEqBand(v: unknown): VocalProfileEqBand | null {
  if (!isPlainObject(v) || typeof v.type !== 'string' || !VOCAL_EQ_BAND_TYPES.has(v.type)) return null;
  if (!isAudibleHz(v.freqHz) || !isFiniteNumber(v.gainDb) || !isFiniteNumber(v.q) || v.q <= 0) return null;
  return { type: v.type as VocalProfileEqBand['type'], freqHz: v.freqHz, gainDb: v.gainDb, q: v.q };
}

function sanitizeApprovedEq(v: unknown): VocalProfileRecord['approvedEq'] | undefined {
  if (v === null) return null;
  if (!isPlainObject(v) || !Array.isArray(v.bands)) return undefined;
  let hpf: NonNullable<VocalProfileRecord['approvedEq']>['hpf'] = null;
  if (v.hpf !== null) {
    if (!isPlainObject(v.hpf) || !isAudibleHz(v.hpf.freqHz) || !VOCAL_HPF_SLOPES.has(v.hpf.slope as number)) return undefined;
    hpf = { freqHz: v.hpf.freqHz, slope: v.hpf.slope as 12 | 18 | 24 };
  }
  const bands: VocalProfileEqBand[] = [];
  for (const b of v.bands) {
    const band = sanitizeVocalEqBand(b);
    if (!band) return undefined;
    bands.push(band);
  }
  return { hpf, bands };
}

/**
 * Validate + rebuild one stored vocal profile from an untrusted value. Returns
 * null for anything that does not structurally satisfy VocalProfileRecord.
 */
export function sanitizeVocalProfile(v: unknown): VocalProfileRecord | null {
  if (!isPlainObject(v) || v.version !== 1) return null;
  if (typeof v.id !== 'string' || v.id.trim() === '' || typeof v.name !== 'string' || typeof v.mic !== 'string') return null;
  if (typeof v.createdAt !== 'string' || !isFiniteNumber(v.lowFundamentalHz)) return null;
  const finiteArray = (a: unknown): a is number[] => Array.isArray(a) && a.every(isFiniteNumber);
  if (!finiteArray(v.freqs) || !finiteArray(v.rawDb) || v.freqs.length !== v.rawDb.length) return null;
  if (v.freqs.length === 0 || v.freqs.length > MAX_VOCAL_PROFILE_POINTS) return null;
  const grid = v.freqs;
  if (grid[0] <= 0 || grid.some((f, i) => i > 0 && f <= grid[i - 1])) return null;
  const approvedEq = sanitizeApprovedEq(v.approvedEq);
  if (approvedEq === undefined || !Array.isArray(v.persistentPeaks)) return null;
  const persistentPeaks: VocalProfileRecord['persistentPeaks'] = [];
  for (const p of v.persistentPeaks) {
    if (!isPlainObject(p) || !isFiniteNumber(p.freqHz) || !isFiniteNumber(p.prominenceDb) || !isFiniteNumber(p.persistence)) return null;
    persistentPeaks.push({ freqHz: p.freqHz, prominenceDb: p.prominenceDb, persistence: p.persistence });
  }
  return {
    version: 1,
    id: v.id,
    name: v.name.slice(0, MAX_VOCAL_PROFILE_LABEL_LEN),
    mic: v.mic.slice(0, MAX_VOCAL_PROFILE_LABEL_LEN),
    createdAt: v.createdAt,
    freqs: v.freqs,
    rawDb: v.rawDb,
    approvedEq,
    lowFundamentalHz: v.lowFundamentalHz,
    persistentPeaks,
  };
}

/** Keeps the valid entries of an untrusted list, capped at MAX_VOCAL_PROFILES. */
export function sanitizeVocalProfiles(raw: unknown): VocalProfileRecord[] {
  if (!Array.isArray(raw)) return [];
  const kept: VocalProfileRecord[] = [];
  for (const entry of raw) {
    if (kept.length >= MAX_VOCAL_PROFILES) break;
    const profile = sanitizeVocalProfile(entry);
    if (profile) kept.push(profile);
  }
  return kept;
}

/** Thrown by saveVocalProfiles when the payload is not a list. */
export const VOCAL_PROFILES_NOT_A_LIST_ERROR = 'Could not save vocal profiles. Open the vocal EQ coach and save the profile again.';

/** Replace the full stored list of vocal profiles (validated, capped). */
export function saveVocalProfiles(raw: unknown): AppSettings {
  if (!Array.isArray(raw)) throw new Error(VOCAL_PROFILES_NOT_A_LIST_ERROR);
  return updateSettings({ vocalProfiles: sanitizeVocalProfiles(raw) });
}

// ── Record rigs (dedicated full list replace) ────────────────────────────────
// Same shape as saveCustomIdealProfiles: SETTING_SPECS.recordRigs has no
// sanitizePatch, so this is the only main side path that persists rigs. The
// 'save-record-rigs' IPC handler checks isEntitled('saved-rigs') first; this
// function itself is unaware of licensing.

/** Thrown by saveRecordRigs when the payload is not a list. */
export const RECORD_RIGS_NOT_A_LIST_ERROR = 'Could not save record rigs. Open the Record tab and save the rig again.';

/**
 * Replace the full stored list of record rigs. `raw` is the renderer's
 * RecordRig[], validated and rebuilt structurally here (never trust the
 * renderer): it must be an array, invalid entries are dropped, and the list is
 * capped at MAX_RECORD_RIGS. Returns the merged effective settings.
 */
export function saveRecordRigs(raw: unknown): AppSettings {
  if (!Array.isArray(raw)) throw new Error(RECORD_RIGS_NOT_A_LIST_ERROR);
  return updateSettings({ recordRigs: sanitizeRecordRigs(raw) });
}
