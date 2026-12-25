// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// React island for the unified Settings dialog (#76, #91, TD-001 slice 3,
// #421, combined into one tabbed modal by #204; AI Engineer tab removed by
// #657 — the renderer no longer advertises a feature that can't run in a
// packaged build, see #658/#659 for the IPC/main-process follow-up) —
// replaces the static #storage-dialog markup + openStorageSettings()/
// saveStorageSettings() in inline-app.js with a component backed by
// settingsStore. Renders the same inner ids/classes the static markup had
// (index.html) so the existing e2e suite (app/tests/e2e/settings.spec.ts)
// keeps driving the same selectors. The dialog stays permanently in the DOM —
// `display` toggles via `dialogOpen`.
//
// Settings-only chrome (#1008, epic #999): the card is a fixed-size frame
// with a title bar, a left category rail in place of the old horizontal tab
// strip, and a footer holding #1007's help strip next to the single Done
// action (#1021): every control persists on change, so closing the dialog
// writes nothing. The
// section buttons keep their `settings-tab-btn-<name>` ids and `role="tab"`
// — ten e2e specs address them — only the presentation classes changed
// (`.settings-tabs` -> `.settings-rail`, `.settings-tab` ->
// `.settings-rail-item`). Every new CSS rule is scoped to
// `.settings-dialog-card` or a `.settings-*` class only this file renders, so
// the shared `.rig-dialog-card` used by nine other dialogs is untouched.
//
// The Audio pane (#726's scaffold) composes RigControls/LiveSourceSettings/
// SecondaryMeasurementPanel/CaptureCadenceControls directly as JSX (#727) —
// no createPortal, unlike the Live tab's static-markup islands, since this
// dialog is 100% React-owned already and has no static per-control DOM
// anchor to portal onto. The `booted` prop (passed from App.tsx) gates their
// mount timing in place of the {booted && createPortal(...)} guard those
// components previously got for free from App.tsx.
//
// These controls used to be children of #tab-live, gated for free by
// app.css's `body.not-pro #tab-live > :not(.pro-gate) { display:none
// !important; }`. Rather than re-deriving Pro status here (LicenseChrome.tsx
// keeps "every Pro surface keys off body.not-pro in CSS" as the single
// gating hook), this pane joins that same rule: the pro-gate div and the
// moved controls are both always rendered when booted, and app.css's
// `body.not-pro #settings-pane-audio > :not(.pro-gate)` rule (mirroring the
// #tab-live rule) hides/shows them exactly like the Live tab
// always did.
//
// Instant-apply Settings controls (#1018, epic #1000): these controls
// covered by settings-instant-apply.ts (grading strictness, weekly reminder
// + service day, usage signal, crash reporting, and live
// adjustments) render straight from settingsStore's persisted `settings` via
// instantSettingValues and commit on change via commitInstantSetting — no
// local staged state, no Save-gated seeding. The storage folder now persists
// on change too (#1019, via commitStorageDir/chooseStorageFolder in
// storage-settings.ts) — the church-name field now persists on a debounced
// change too (#1020, via church-name-debounce.ts), leaving console-network
// consent as the one remaining bespoke commit path. #1021 removed the
// footer's Save/Cancel pair and the staged-form diffing machinery that fed
// it — the dialog's only action is now a close-only Done button.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { StoreApi, UseBoundStore } from 'zustand';
import { useElectron, getSoundBuddy } from './useElectron';
import { useStoreShallow } from './stores/useStoreShallow';
import { useSettingsStore, type SettingsState } from './stores/settingsStore';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useLicensingStore } from './stores/licensingStore';
import {
  DEFAULT_STORAGE_PATH,
  RECORDING_FOLDER_LABEL,
  RECORDING_FOLDER_MISSING_NOTE,
  loadStorageSeed,
  recordingFolderView,
  applyStorageFolderAction,
  type RecordingFolderView,
  type StorageSeed,
} from './storage-settings';
import { instantSettingValues, commitInstantSetting, commitFeatureFlagOverride } from './settings-instant-apply';
import { FEATURE_FLAG_IDS, type FeatureFlagId } from '../../electron/feature-flags';
import GradingRubricEditor from './GradingRubricEditor';
import { createChurchNameCommitter, type ChurchNameCommitter } from './church-name-debounce';
import { MAX_CHURCH_NAME_LEN } from './share-card';
import { iconSvg } from './report-card';
import RigControls from './RigControls';
import LiveSourceSettings from './LiveSourceSettings';
import SecondaryMeasurementPanel from './SecondaryMeasurementPanel';
import RecordSourceSettings from './RecordSourceSettings';
import CaptureCadenceControls from './CaptureCadenceControls';
import SplCalibrationPanel from './SplCalibrationPanel';
import PreflightSettings from './PreflightSettings';
import SettingsPlanStatus from './SettingsPlanStatus';
import MixerAssistSettings from './MixerAssistSettings';
import {
  SETTINGS_HELP_ENTRIES,
  resolveSettingsHelp,
  settingsHelpHandlers,
  settingsHelpNoteId,
  type SettingsHelpHandlers,
} from './settings-help';

export type SettingsSection = 'general' | 'audio' | 'console' | 'storage' | 'privacy' | 'labs' | 'about';

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  'general',
  'audio',
  'console',
  'storage',
  'privacy',
  'labs',
  'about',
];

// Narrows settingsStore's nullable dialogSection request (#1468, lc-05) to a
// concrete landing section for the dialog-open effect below: a caller that
// asked for a specific section (e.g. openDialog('audio'))
// lands there; a plain openDialog() (dialogSection === null, e.g. the gear
// icon) keeps the existing 'general' default.
export function initialSettingsSection(requested: SettingsSection | null): SettingsSection {
  return requested ?? 'general';
}

const SECTION_LABELS: Record<SettingsSection, string> = {
  general: 'General',
  audio: 'Audio',
  console: 'Console',
  storage: 'Storage',
  privacy: 'Privacy',
  labs: 'Labs',
  about: 'About',
};

/** #1843: the persisted Mixer tab toggle's label — names the tab, not a console model. */
export const MIXER_TAB_TOGGLE_LABEL = 'Mixer tab';

// Settings ▸ Labs ▸ Experiments. virtual-soundcheck/copy.ts names this row in
// the hint it shows while the setting is off; SettingsPanel.test.ts pins the two.
export const VIRTUAL_SOUNDCHECK_APPLY_LABEL = 'Virtual soundcheck: apply to console';

// Settings ▸ Labs ▸ Feature flags: one row per FEATURE_FLAG_IDS entry.
export const FEATURE_FLAG_LABELS: Readonly<Record<FeatureFlagId, string>> = {
  reportCard: 'Report card',
  directory: 'Directory batch analysis',
  session: 'Session workspace',
  console: 'Console workspace',
  buildGuide: 'Build guide',
  ringOut: 'Ring out',
  mixer: MIXER_TAB_TOGGLE_LABEL,
  mixerCloudAssistLogin: 'Mixer cloud sign in',
  mixerListen: 'Mixer channel listening',
  mixerDynamics: 'Mixer dynamics',
  mixerAssistFeatures: 'Smart mixing features',
  record: 'Record tab',
  virtualSoundcheck: 'Virtual soundcheck smart mixing',
};

export type SettingsControl =
  | 'advancedFeatures'
  | 'mixerTab'
  | 'gradingProfile'
  | 'gradingBaseline'
  | 'gradingRubric'
  | 'weeklyReminder'
  | 'weeklyReminderServiceDay'
  | 'shareChurchName'
  | 'recordingFolder'
  | 'rig'
  | 'inputDevice'
  | 'measurementSource'
  | 'secondaryMeasurementDevice'
  | 'meterRate'
  | 'meterWindow'
  | 'preflight'
  | 'splCalibration'
  | 'consoleNetworkConsent'
  | 'storageDir'
  | 'diskUsage'
  | 'usageSignal'
  | 'crashReporting'
  | 'liveAdjustments'
  | 'vocalAutoEq'
  | 'vocalAutoEqConsoleWrite'
  | 'virtualSoundcheckApply'
  | 'lineCheckCalibration'
  | 'version'
  | 'license';

const SETTING_SECTION_TARGETS: readonly { setting: SettingsControl; section: SettingsSection }[] = [
  { setting: 'advancedFeatures', section: 'general' },
  { setting: 'mixerTab', section: 'general' },
  { setting: 'gradingProfile', section: 'general' },
  { setting: 'gradingBaseline', section: 'general' },
  { setting: 'gradingRubric', section: 'general' },
  { setting: 'weeklyReminder', section: 'general' },
  { setting: 'weeklyReminderServiceDay', section: 'general' },
  { setting: 'shareChurchName', section: 'general' },
  { setting: 'recordingFolder', section: 'general' },
  { setting: 'rig', section: 'audio' },
  { setting: 'inputDevice', section: 'audio' },
  { setting: 'measurementSource', section: 'audio' },
  { setting: 'secondaryMeasurementDevice', section: 'audio' },
  { setting: 'meterRate', section: 'audio' },
  { setting: 'meterWindow', section: 'audio' },
  { setting: 'preflight', section: 'audio' },
  { setting: 'splCalibration', section: 'audio' },
  { setting: 'consoleNetworkConsent', section: 'console' },
  { setting: 'storageDir', section: 'storage' },
  { setting: 'diskUsage', section: 'storage' },
  { setting: 'usageSignal', section: 'privacy' },
  { setting: 'crashReporting', section: 'privacy' },
  { setting: 'liveAdjustments', section: 'labs' },
  { setting: 'vocalAutoEq', section: 'labs' },
  { setting: 'vocalAutoEqConsoleWrite', section: 'labs' },
  { setting: 'virtualSoundcheckApply', section: 'labs' },
  { setting: 'lineCheckCalibration', section: 'labs' },
  { setting: 'version', section: 'about' },
  { setting: 'license', section: 'about' },
];

export function settingsSectionFor(setting: SettingsControl): SettingsSection {
  const target = SETTING_SECTION_TARGETS.find((entry) => entry.setting === setting);
  if (!target) throw new Error(`No Settings section mapped for ${setting}`);
  return target.section;
}

// Day-of-week options for the weekly reminder's service-day <select> (#268),
// index-aligned with Date.prototype.getDay() (0 = Sunday … 6 = Saturday).
const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

type SettingsStoreHandle = UseBoundStore<StoreApi<SettingsState>>;

// Persists the Share Image church-name field (#265) straight through
// settingsStore — a plain string setting, committed the moment the debounced
// church-name committer settles (there's no separate "test" step for it).
export async function commitShareChurchName(store: SettingsStoreHandle, value: string): Promise<void> {
  await store.getState().updateSettings({ shareChurchName: value });
}

// Renders a single row's help note from SETTINGS_HELP_ENTRIES (#1007) — the
// same table backs both this always-in-DOM, visually-hidden paragraph and
// the footer help strip, so the two copies of this prose can never drift.
// `className` defaults to the shared `.ai-dialog-note` styling, but the
// storage note keeps its own `storage-note` class (#storage-note) instead.
function SettingsNote({ control, className = 'ai-dialog-note' }: { control: SettingsControl; className?: string }) {
  const entry = SETTINGS_HELP_ENTRIES.find((e) => e.control === control);
  if (!entry) return null;
  return (
    <p className={`${className} settings-note-hidden`} id={entry.noteId}>
      {entry.text}
    </p>
  );
}

// Small-caps group header + hairline divider (#1009) — the wrapper the
// Settings row grid keys off. Related rows go inside one of these; the
// two-column layout itself comes from app.css's .settings-pane block, so no
// row markup (including the five composed Audio components) has to change.
function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{title}</h3>
      {children}
    </section>
  );
}

// The configured recording folder is gone or its drive is unplugged
// (get-storage-usage: !isDefault && !exists). Shared by the General row and
// the Storage pane so both say the same thing.
export function FolderMissingNote({ id }: { id: string }) {
  return (
    <p className="ai-dialog-note" id={id} role="status">
      {RECORDING_FOLDER_MISSING_NOTE}
    </p>
  );
}

// Settings > General's Recording folder row (Record tab). It reads and writes
// the same storageDir as the Storage pane; the parent owns the handlers so
// both rows share one commit and usage refresh path (applyStorageFolderAction).
export function RecordingFolderRow({
  view,
  onChange,
  onUseDefault,
  help,
}: {
  view: RecordingFolderView;
  onChange: () => void;
  onUseDefault: () => void;
  help: Partial<SettingsHelpHandlers>;
}) {
  const noteId = settingsHelpNoteId('recordingFolder');
  return (
    <>
      <div className="ai-field" id="general-recording-folder" {...help}>
        <span className="ai-field-label">{RECORDING_FOLDER_LABEL}</span>
        <div className="storage-path-row">
          <span className="storage-path" id="general-recording-folder-path" title={view.path}>
            {view.path}
          </span>
          <button
            type="button"
            id="general-recording-folder-change"
            className="btn btn-secondary sm"
            data-icon="folder"
            aria-describedby={noteId}
            onClick={onChange}
          >
            Change…
          </button>
          {view.isDefault ? null : (
            <button
              type="button"
              id="general-recording-folder-default"
              className="btn btn-secondary sm"
              aria-describedby={noteId}
              onClick={onUseDefault}
            >
              Use default
            </button>
          )}
        </div>
      </div>
      {view.showMissingNote ? <FolderMissingNote id="general-recording-folder-missing" /> : null}
    </>
  );
}

export default function SettingsPanel({ booted = false }: { booted?: boolean }) {
  const api = useElectron();
  const { settings, dialogOpen, dialogSection, featureFlags } = useStoreShallow(useSettingsStore, (s) => ({
    settings: s.settings,
    dialogOpen: s.dialogOpen,
    dialogSection: s.dialogSection,
    featureFlags: s.featureFlags,
  }));
  const isCapturing = useStoreShallow(useLiveCaptureStore, (s) => s.isCapturing);

  const [version, setVersion] = useState('');
  // Seeded eagerly from the store's current settings (not just the
  // dialog-open effect below) so a server-rendered/initial pass already shows
  // the persisted value — the effect below only re-syncs it on reopen.
  const [shareChurchName, setShareChurchName] = useState(() => settings?.shareChurchName ?? '');

  // One debounced committer per mount (#1020) — typing re-arms the window and
  // only the settled value reaches settingsStore, so a burst of keystrokes is
  // a single updateSettings round-trip instead of one per character.
  const churchNameCommitterRef = useRef<ChurchNameCommitter | null>(null);
  if (!churchNameCommitterRef.current) {
    churchNameCommitterRef.current = createChurchNameCommitter({
      schedule: (cb, ms) => setTimeout(cb, ms),
      cancel: (handle) => clearTimeout(handle),
      commit: (value) => void commitShareChurchName(useSettingsStore, value),
    });
  }
  const churchNameCommitter = churchNameCommitterRef.current;

  /* c8 ignore start -- unmount cleanup only; this harness renders with
     react-dom/server (no jsdom), so effects never run. The cancel() behavior
     it wires is unit-tested in church-name-debounce.test.ts. */
  useEffect(() => () => churchNameCommitter.cancel(), [churchNameCommitter]);
  /* c8 ignore stop */

  const [section, setSection] = useState<SettingsSection>('general');
  // The row currently hovered or keyboard-focused (#1007) — drives the
  // footer help strip via resolveSettingsHelp; null means "nothing active",
  // which falls back to the current section's one-line description.
  const [activeHelp, setActiveHelp] = useState<SettingsControl | null>(null);
  const helpFor = (control: SettingsControl) => settingsHelpHandlers(control, setActiveHelp);
  const [defaultPath, setDefaultPath] = useState(DEFAULT_STORAGE_PATH);
  const [usageText, setUsageText] = useState('Calculating disk usage…');
  const [folderMissing, setFolderMissing] = useState(false);
  /* c8 ignore start -- React state setters fed by the dialog-open effect and
     the folder buttons' async results; neither runs under renderToString. The
     seed it applies is built and tested in storage-settings.ts. */
  const applyStorageSeed = (seed: StorageSeed) => {
    setDefaultPath(seed.defaultPath);
    setUsageText(seed.usageText);
    setFolderMissing(seed.folderMissing);
  };
  /* c8 ignore stop */

  /* c8 ignore start -- fetches the storage seed and app version on open;
     needs a real Electron bridge round-trip, exercised by settings.spec.ts.
     No jsdom in this harness (constitution forbids adding a new framework),
     so effects never run under renderToString. */
  useEffect(() => {
    if (!dialogOpen) return;
    setSection(initialSettingsSection(dialogSection));
    setActiveHelp(null);
    setUsageText('Calculating disk usage…');
    let cancelled = false;
    void (async () => {
      const storageSeed = await loadStorageSeed(api);
      if (cancelled) return;
      setShareChurchName(settings?.shareChurchName ?? '');
      applyStorageSeed(storageSeed);
      try {
        const v = await api.getAppVersion();
        if (!cancelled) setVersion(`Sound Buddy ${v}`);
      } catch {
        if (!cancelled) setVersion('');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dialogOpen, dialogSection]);
  /* c8 ignore stop */

  /* c8 ignore start -- document-level Escape close (inline-app.js:3671–3676, same pattern as LicensePanel). */
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') useSettingsStore.getState().closeDialog();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  /* c8 ignore stop */

  // Backdrop click, the title-bar close control (#1008) and Done all close
  // without writing a patch — one handler so the three can't drift.
  const closeSettingsDialog = () => useSettingsStore.getState().closeDialog();

  // One view model for both recording folder rows (General and Storage), so a
  // commit from either is reflected in both on the next render.
  const folderView = recordingFolderView(settings, { defaultPath, usageText, folderMissing });
  /* c8 ignore start -- click handlers, no jsdom in this harness; the commit and
     usage refresh they run is applyStorageFolderAction (storage-settings.test.ts). */
  const changeStorageFolder = () => void applyStorageFolderAction(api, useSettingsStore, 'choose').then(applyStorageSeed);
  const useDefaultStorageFolder = () => void applyStorageFolderAction(api, useSettingsStore, 'default').then(applyStorageSeed);
  /* c8 ignore stop */
  const controlValues = instantSettingValues(settings);
  // Derived, never mirrored (#1022): the row is a pure display of the persisted
  // flag, so a grant made outside this dialog (ADR-0006's first-run modal) or a
  // revoke here is reflected on the next render with no reopen.
  const consoleNetworkConsentGranted = !!settings?.consoleNetworkConsentGranted;

  return (
    <div
      id="settings-dialog"
      className="rig-dialog"
      style={{ display: dialogOpen ? 'flex' : 'none' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSettingsDialog();
      }}
    >
      <div className="rig-dialog-card settings-dialog-card">
        <div className="settings-titlebar">
          <div className="rig-dialog-title" id="settings-dialog-title">
            Settings
          </div>
          <button
            type="button"
            id="settings-dialog-close"
            className="settings-close-btn"
            aria-label="Close settings"
            onClick={closeSettingsDialog}
          >
            ✕
          </button>
        </div>
        <div className="settings-body">
          <div className="settings-rail" role="tablist" aria-orientation="vertical">
            {SETTINGS_SECTIONS.map((name) => (
              <button
                key={name}
                type="button"
                className={'settings-rail-item' + (section === name ? ' active' : '')}
                id={`settings-tab-btn-${name}`}
                role="tab"
                aria-selected={section === name}
                onClick={() => {
                  setSection(name);
                  setActiveHelp(null);
                }}
              >
                {SECTION_LABELS[name]}
              </button>
            ))}
          </div>
          <div className="settings-panes">
        <div className="settings-pane" id="settings-pane-general" style={{ display: section === 'general' ? 'flex' : 'none' }}>
          <SettingsGroup title="Workspace">
            <label className="ai-enable-row" {...helpFor('advancedFeatures')}>
              <span className="settings-row-label">Advanced features</span>
              <input
                type="checkbox"
                id="advanced-features-toggle"
                aria-describedby={settingsHelpNoteId('advancedFeatures')}
                checked={controlValues.advancedFeaturesEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'advancedFeaturesEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="advancedFeatures" />
            {/* The Mixer tab toggle exists only while the `mixer` feature flag
                is on (default on) — without it the tab is gone regardless. */}
            {controlValues.advancedFeaturesEnabled && featureFlags.mixer ? (
              <>
                <label className="ai-enable-row" {...helpFor('mixerTab')}>
                  <span className="settings-row-label">{MIXER_TAB_TOGGLE_LABEL}</span>
                  <input
                    type="checkbox"
                    id="mixer-tab-toggle"
                    aria-describedby={settingsHelpNoteId('mixerTab')}
                    checked={controlValues.mixerTabEnabled}
                    onChange={(e) => void commitInstantSetting(useSettingsStore, 'mixerTabEnabled', e.target.checked)}
                  />
                </label>
                <SettingsNote control="mixerTab" />
              </>
            ) : null}
            <label className="ai-enable-row">
              <span className="settings-row-label">Multitrack recording</span>
              <input
                type="checkbox"
                id="multitrack-record-toggle"
                checked={controlValues.multitrackRecordEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'multitrackRecordEnabled', e.target.checked)}
              />
            </label>
            {/* Where Record tab takes save: the same storageDir as Storage. */}
            {featureFlags.record ? (
              <>
                <RecordingFolderRow
                  view={folderView}
                  onChange={changeStorageFolder}
                  onUseDefault={useDefaultStorageFolder}
                  help={helpFor('recordingFolder')}
                />
                <SettingsNote control="recordingFolder" />
              </>
            ) : null}
          </SettingsGroup>
          <SettingsGroup title="Grading">
            <label className="ai-field" id="grading-profile-field" {...helpFor('gradingProfile')}>
              <span className="ai-field-label">Grading strictness</span>
              <div className="select-wrap">
                <select
                  id="grading-profile-select"
                  aria-label="Grading strictness"
                  aria-describedby={settingsHelpNoteId('gradingProfile')}
                  value={controlValues.gradingProfile}
                  onChange={(e) => void commitInstantSetting(useSettingsStore, 'gradingProfile', e.target.value as 'casual' | 'broadcast')}
                >
                  <option value="casual">Casual / volunteer</option>
                  <option value="broadcast">Broadcast-ready</option>
                </select>
                <span className="select-caret" data-icon="chevron-down" />
              </div>
            </label>
            <SettingsNote control="gradingProfile" />
            <GradingRubricEditor baselineHelp={helpFor('gradingBaseline')} rubricHelp={helpFor('gradingRubric')} />
            <SettingsNote control="gradingBaseline" />
            <SettingsNote control="gradingRubric" />
          </SettingsGroup>
          <SettingsGroup title="Reminders">
            <label className="ai-enable-row" {...helpFor('weeklyReminder')}>
              <span className="settings-row-label">Remind me to grade my weekly service</span>
              <input
                type="checkbox"
                id="weekly-reminder-toggle"
                aria-describedby={settingsHelpNoteId('weeklyReminder')}
                checked={controlValues.weeklyReminderEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'weeklyReminderEnabled', e.target.checked)}
              />
            </label>
            <label className="ai-field" {...helpFor('weeklyReminder')}>
              <span className="ai-field-label">Service day</span>
              <div className="select-wrap">
                <select
                  id="weekly-reminder-day"
                  aria-label="Service day"
                  aria-describedby={settingsHelpNoteId('weeklyReminder')}
                  value={controlValues.weeklyReminderServiceDay}
                  onChange={(e) => void commitInstantSetting(useSettingsStore, 'weeklyReminderServiceDay', Number(e.target.value))}
                >
                  {DAY_LABELS.map((label, i) => (
                    <option key={label} value={i}>
                      {label}
                    </option>
                  ))}
                </select>
                <span className="select-caret" data-icon="chevron-down" />
              </div>
            </label>
            <SettingsNote control="weeklyReminder" />
          </SettingsGroup>
          <SettingsGroup title="Sharing">
            <label className="ai-field" id="share-church-name-field" {...helpFor('shareChurchName')}>
              <span className="ai-field-label">Church name (for shared images)</span>
              <input
                type="text"
                id="share-church-name-input"
                className="rig-dialog-input"
                placeholder="Leave blank to keep shared images anonymous"
                autoComplete="off"
                spellCheck={false}
                maxLength={MAX_CHURCH_NAME_LEN}
                aria-describedby={settingsHelpNoteId('shareChurchName')}
                value={shareChurchName}
                onChange={(e) => {
                  setShareChurchName(e.target.value);
                  churchNameCommitter.change(e.target.value);
                }}
                onBlur={() => churchNameCommitter.flush()}
              />
            </label>
            <SettingsNote control="shareChurchName" />
          </SettingsGroup>
        </div>
        <div className="settings-pane" id="settings-pane-storage" style={{ display: section === 'storage' ? 'flex' : 'none' }}>
          <SettingsGroup title="Location">
            <label className="ai-field" {...helpFor('storageDir')}>
              <span>{RECORDING_FOLDER_LABEL}</span>
              <div className="storage-path-row">
                <span className="storage-path" id="storage-path">
                  {folderView.path}
                </span>
                <button
                  type="button"
                  id="storage-change-btn"
                  className="btn btn-secondary sm"
                  data-icon="folder"
                  aria-describedby={settingsHelpNoteId('storageDir')}
                  onClick={changeStorageFolder}
                >
                  Change…
                </button>
              </div>
            </label>
            <p className="storage-usage" id="storage-usage">
              {usageText}
            </p>
            {folderView.showMissingNote ? <FolderMissingNote id="storage-folder-missing" /> : null}
            <p className="storage-unlimited">Analyzed files stay in a folder you choose on this Mac.</p>
            <SettingsNote control="storageDir" className="storage-note" />
            <button
              type="button"
              id="storage-reset-btn"
              className="btn btn-secondary sm"
              style={{ display: folderView.isDefault ? 'none' : undefined }}
              onClick={useDefaultStorageFolder}
            >
              Use default
            </button>
          </SettingsGroup>
        </div>
        <div className="settings-pane" id="settings-pane-privacy" style={{ display: section === 'privacy' ? 'flex' : 'none' }}>
          <SettingsGroup title="Diagnostics">
            <label className="ai-enable-row" {...helpFor('usageSignal')}>
              <span className="settings-row-label">Share anonymous usage counts</span>
              <input
                type="checkbox"
                id="usage-signal-toggle"
                aria-describedby={settingsHelpNoteId('usageSignal')}
                checked={controlValues.usageSignalEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'usageSignalEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="usageSignal" />
            <label className="ai-enable-row" {...helpFor('crashReporting')}>
              <span className="settings-row-label">Send crash reports</span>
              <input
                type="checkbox"
                id="crash-reporting-toggle"
                aria-describedby={settingsHelpNoteId('crashReporting')}
                checked={controlValues.crashReportingEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'crashReportingEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="crashReporting" />
          </SettingsGroup>
        </div>
        <div className="settings-pane" id="settings-pane-labs" style={{ display: section === 'labs' ? 'flex' : 'none' }}>
          <SettingsGroup title="Experiments">
            <label className="ai-enable-row" {...helpFor('liveAdjustments')}>
              <span className="settings-row-label">Try experimental live adjustments</span>
              <input
                type="checkbox"
                id="live-adjustments-toggle"
                aria-describedby={settingsHelpNoteId('liveAdjustments')}
                checked={controlValues.liveAdjustmentsEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'liveAdjustmentsEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="liveAdjustments" />
            <label className="ai-enable-row" {...helpFor('vocalAutoEq')}>
              <span className="settings-row-label">Vocal EQ coach</span>
              <input
                type="checkbox"
                id="vocal-auto-eq-toggle"
                aria-describedby={settingsHelpNoteId('vocalAutoEq')}
                checked={controlValues.vocalAutoEqEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'vocalAutoEqEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="vocalAutoEq" />
            <label className="ai-enable-row" {...helpFor('vocalAutoEqConsoleWrite')}>
              <span className="settings-row-label">Vocal EQ coach: apply to console</span>
              <input
                type="checkbox"
                id="vocal-auto-eq-console-write-toggle"
                aria-describedby={settingsHelpNoteId('vocalAutoEqConsoleWrite')}
                checked={controlValues.vocalAutoEqConsoleWriteEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'vocalAutoEqConsoleWriteEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="vocalAutoEqConsoleWrite" />
            <label className="ai-enable-row" {...helpFor('virtualSoundcheckApply')}>
              <span className="settings-row-label">{VIRTUAL_SOUNDCHECK_APPLY_LABEL}</span>
              <input
                type="checkbox"
                id="virtual-soundcheck-apply-toggle"
                aria-describedby={settingsHelpNoteId('virtualSoundcheckApply')}
                checked={controlValues.virtualSoundcheckApplyEnabled}
                onChange={(e) => void commitInstantSetting(useSettingsStore, 'virtualSoundcheckApplyEnabled', e.target.checked)}
              />
            </label>
            <SettingsNote control="virtualSoundcheckApply" />
          </SettingsGroup>
          <SettingsGroup title="Feature flags">
            {FEATURE_FLAG_IDS.map((id) => (
              <label className="ai-enable-row" key={id}>
                <span className="settings-row-label">{FEATURE_FLAG_LABELS[id]}</span>
                <input
                  type="checkbox"
                  id={`feature-flag-${id}-toggle`}
                  checked={featureFlags[id]}
                  onChange={(e) => void commitFeatureFlagOverride(useSettingsStore, id, e.target.checked)}
                />
              </label>
            ))}
          </SettingsGroup>
          {controlValues.advancedFeaturesEnabled ? (
            <SettingsGroup title="Line check">
              <label className="ai-enable-row" {...helpFor('lineCheckCalibration')}>
                <span className="settings-row-label">Line check calibration</span>
                <input
                  type="checkbox"
                  id="line-check-calibration-toggle"
                  aria-describedby={settingsHelpNoteId('lineCheckCalibration')}
                  checked={controlValues.lineCheckCalibrationEnabled}
                  onChange={(e) => void commitInstantSetting(useSettingsStore, 'lineCheckCalibrationEnabled', e.target.checked)}
                />
              </label>
              <SettingsNote control="lineCheckCalibration" />
            </SettingsGroup>
          ) : null}
        </div>
        <div className="settings-pane" id="settings-pane-audio" style={{ display: section === 'audio' ? 'flex' : 'none' }}>
          <div className="pro-gate" id="settings-audio-pro-gate">
            <span className="pg-icon" dangerouslySetInnerHTML={{ __html: iconSvg('lock', 22) }} />
            <span className="pg-title">Live monitoring is a Pro feature</span>
            <span className="pg-msg">Capture and monitor multi-channel audio in real time, with saved rigs.</span>
            <button
              type="button"
              id="settings-audio-checkout"
              className="btn btn-primary sm pg-cta"
              data-checkout-open
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => {
                // 'monthly' mirrors upgrade-prompt.js's UPGRADE_CTA_PLAN — the
                // low-friction plan every gate/Settings checkout CTA opens.
                try { getSoundBuddy().openCheckout('monthly')?.catch(() => {}); }
                catch { /* preload missing */ }
              }}
            >
              Upgrade to Pro
            </button>
            <button
              type="button"
              className="pg-link"
              onClick={() => useLicensingStore.getState().openDialog()}
            >
              Upgrade — enter a license key
            </button>
          </div>
          {isCapturing && (
            <p className="ai-dialog-note" id="settings-audio-capture-lock-note">
              A capture is running — record folder and meter cadence sliders are locked until
              it stops. Rig and input device changes restart capture on the selected setup.
              The board measurement channel and the Measurement Input can still be changed.
            </p>
          )}
          {booted && (
            <SettingsGroup title="Rig">
              <RigControls />
            </SettingsGroup>
          )}
          {booted && (
            <SettingsGroup title="Input">
              <LiveSourceSettings />
            </SettingsGroup>
          )}
          <SettingsGroup title="Measurement">
            {booted && (
              <div
                aria-describedby={settingsHelpNoteId('secondaryMeasurementDevice')}
                {...helpFor('secondaryMeasurementDevice')}
              >
                <SecondaryMeasurementPanel />
              </div>
            )}
            <SettingsNote control="secondaryMeasurementDevice" />
          </SettingsGroup>
          {/* Analyze record is behind the `record` flag (env or Multitrack recording). */}
          {booted && featureFlags.record && (
            <SettingsGroup title="Record">
              <RecordSourceSettings />
            </SettingsGroup>
          )}
          {booted && (
            <SettingsGroup title="Metering">
              <CaptureCadenceControls />
            </SettingsGroup>
          )}
          <SettingsGroup title="Calibration">
            {booted && (
              <div aria-describedby={settingsHelpNoteId('splCalibration')} {...helpFor('splCalibration')}>
                <SplCalibrationPanel />
              </div>
            )}
            <SettingsNote control="splCalibration" />
          </SettingsGroup>
          {/* Preflight checklist + Save baseline (#757): relocated here from the
              Live tab's PreflightPanel — same view-model the old panel used. */}
          {booted && <PreflightSettings />}
        </div>
        <div className="settings-pane" id="settings-pane-console" style={{ display: section === 'console' ? 'flex' : 'none' }}>
          <SettingsGroup title="Network access">
            <div
              className="ai-enable-row"
              id="console-network-consent-row"
              aria-describedby={settingsHelpNoteId('consoleNetworkConsent')}
              {...helpFor('consoleNetworkConsent')}
            >
              <span className="settings-row-label">
                Console network access: {consoleNetworkConsentGranted ? 'Granted' : 'Not granted'}
              </span>
              {consoleNetworkConsentGranted && (
                <button
                  type="button"
                  id="console-network-consent-revoke-btn"
                  className="btn btn-secondary sm"
                  aria-describedby={settingsHelpNoteId('consoleNetworkConsent')}
                  onClick={() => {
                    void useSettingsStore.getState().updateSettings({ consoleNetworkConsentGranted: false });
                  }}
                >
                  Revoke access
                </button>
              )}
            </div>
            <SettingsNote control="consoleNetworkConsent" />
          </SettingsGroup>
          <MixerAssistSettings />
        </div>
        <div className="settings-pane" id="settings-pane-about" style={{ display: section === 'about' ? 'flex' : 'none' }}>
          <SettingsGroup title="Application">
            <p className="ai-dialog-version" id="ai-dialog-version">
              {version}
            </p>
            <p className="ai-dialog-note">Licensed under the Sound Buddy Desktop Application License.</p>
          </SettingsGroup>
          {booted && (
            <SettingsGroup title="Plan">
              <SettingsPlanStatus />
            </SettingsGroup>
          )}
        </div>
          </div>
        </div>
        <div className="settings-footer">
          {/* Visual-only affordance (#1007) — screen readers already get this
              copy through each control's aria-describedby, so an announced
              strip would double-read it on every hover. */}
          <p className="settings-help-strip" id="settings-help-strip" aria-hidden="true">
            {resolveSettingsHelp(activeHelp, section)}
          </p>
          <div className="rig-dialog-actions">
          <button type="button" id="settings-dialog-done" className="btn btn-primary sm" onClick={closeSettingsDialog}>
            Done
          </button>
          </div>
        </div>
      </div>
    </div>
  );
}
