// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import SettingsPanel, {
  SETTINGS_SECTIONS,
  type SettingsSection,
  commitShareChurchName,
  settingsSectionFor,
  initialSettingsSection,
  MIXER_TAB_TOGGLE_LABEL,
  FEATURE_FLAG_LABELS,
  VIRTUAL_SOUNDCHECK_APPLY_LABEL,
  RecordingFolderRow,
  FolderMissingNote,
  type SettingsControl,
} from './SettingsPanel';
import { RECORDING_FOLDER_LABEL, RECORDING_FOLDER_MISSING_NOTE, type RecordingFolderView } from './storage-settings';
import { SETTINGS_HELP_ENTRIES, SETTINGS_SECTION_HELP, resolveSettingsHelp } from './settings-help';
import { NEEDS_LABS } from './virtual-soundcheck/copy';
import { ElectronContext } from './useElectron';
import { createSettingsStore, useSettingsStore } from './stores/settingsStore';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useLicensingStore } from './stores/licensingStore';
import { createMockSoundBuddy } from './mock-sound-buddy';
import type { AppSettings } from '../../electron/ipc/api';
import { ALL_FEATURE_FLAGS_OFF, FEATURE_FLAG_IDS, resolveFeatureFlags } from '../../electron/feature-flags';

// PreflightSettings (composed into the Audio pane, #757) reads the pure
// classic scripts window.rigReconcile/window.preflight — real modules, same
// convention as PreflightSettings.test.ts. SettingsPlanStatus (composed into
// the About pane, #1191) likewise reads window.upgradePrompt.
const rigReconcile = require('../rig-reconcile.js');
const preflight = require('../preflight.js');
const upgradePrompt = require('../upgrade-prompt.js');

const MIXER_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' });
const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });
// Every flag that gates a General row with a help entry (Mixer tab, Recording folder).
const GATED_ROWS_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer,record' });

beforeEach(() => {
  (globalThis as { window?: unknown }).window = { rigReconcile, preflight, upgradePrompt };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  useSettingsStore.setState({ settings: null, settingsError: null, dialogOpen: false, dialogSection: null, featureFlags: ALL_FEATURE_FLAGS_OFF });
  useLiveCaptureStore.setState({ isCapturing: false });
  useLicensingStore.setState({ licenseStatus: null });
});

function renderMarkup(booted = false): string {
  const mock = createMockSoundBuddy();
  return renderToString(createElement(ElectronContext.Provider, { value: mock.api }, createElement(SettingsPanel, { booted })));
}

// The five HTML entities React's server renderer escapes in text children —
// note copy contains apostrophes and no others, but this documents the full
// set rather than special-casing one.
const NOTE_ENTITY_DECODE: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
};

function decodeNoteText(text: string): string {
  return Object.entries(NOTE_ENTITY_DECODE).reduce((acc, [entity, char]) => acc.split(entity).join(char), text);
}

function extractNoteText(html: string, noteId: string): string {
  const match = html.match(new RegExp(`<p[^>]*id="${noteId}"[^>]*>(.*?)</p>`));
  if (!match) throw new Error(`#${noteId} not rendered — SettingsNote/SETTINGS_HELP_ENTRIES drift`);
  return decodeNoteText(match[1]);
}

describe('SettingsPanel markup', () => {
  it('renders hidden by default with all top-level rail rows and panes present', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-dialog"');
    expect(html).toContain('style="display:none"');
    for (const section of SETTINGS_SECTIONS) {
      expect(html).toContain(`id="settings-tab-btn-${section}"`);
      expect(html).toContain(`id="settings-pane-${section}"`);
    }
  });

  it('shows flex display when the dialog is open', () => {
    useSettingsStore.setState({ dialogOpen: true });
    const html = renderMarkup();
    expect(html).toContain('style="display:flex"');
  });

  it('defaults to the General tab active and the About pane hidden', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-tab-btn-general" role="tab" aria-selected="true"');
    expect(html).toMatch(/id="settings-pane-general" style="display:flex"/);
    expect(html).toMatch(/id="settings-pane-storage" style="display:none"/);
    expect(html).toMatch(/id="settings-pane-about" style="display:none"/);
  });

  it('defaults to the Audio tab inactive and its pane hidden', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-tab-btn-audio" role="tab" aria-selected="false"');
    expect(html).toMatch(/id="settings-pane-audio" style="display:none"/);
  });

  it('defaults to the Console tab inactive and its pane hidden', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-tab-btn-console" role="tab" aria-selected="false"');
    expect(html).toMatch(/id="settings-pane-console" style="display:none"/);
  });

  it('wires section tab buttons through the table-driven section list', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('SETTINGS_SECTIONS.map((name)');
    expect(src).toContain('setSection(name);');
  });

  it('renders the storage pane path, usage, and change controls', () => {
    const html = renderMarkup();
    expect(html).toContain('id="storage-path"');
    expect(html).toContain('id="storage-usage"');
    expect(html).toContain('id="storage-change-btn"');
  });

  it('hides the storage reset button when the effective path is the default', () => {
    const html = renderMarkup();
    expect(html).toMatch(/id="storage-reset-btn"[^>]*style="display:none"/);
  });

  it('renders the persisted storage folder and shows the reset button when it is not the default', () => {
    useSettingsStore.setState({
      settings: {
        idealProfile: '', customIdealProfiles: [], storageDir: '/Volumes/Audio', rigs: [], activeRigId: null,
        usageSignalEnabled: false, channelLabels: {}, channelGroups: {}, inputInstrumentProfiles: {},
        crashReportingEnabled: false, liveAdjustmentsEnabled: false, vocalAutoEqEnabled: false, vocalAutoEqConsoleWriteEnabled: false, virtualSoundcheckApplyEnabled: false, vocalProfiles: [], advancedFeaturesEnabled: true, lineCheckCalibrationEnabled: false, shareChurchName: '', weeklyReminderEnabled: false, weeklyReminderServiceDay: 0,
        liveEqPaneWidth: 360, measurementDeviceName: '', gradingProfile: 'casual', gradingRubric: {}, consoleNetworkConsentGranted: false,
        soundcheckBuses: [],
        splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', mixerTabEnabled: true, multitrackRecordEnabled: false, featureFlagOverrides: {}, recordRigs: [], recordTracks: { tracks: [], rigId: null }, lastAppMode: '',
      },
    });
    const html = renderMarkup();
    expect(html).toContain('/Volumes/Audio');
    expect(html).not.toMatch(/id="storage-reset-btn"[^>]*style="display:none"/);
  });

  it('labels the Storage folder row with the shared recording folder label', () => {
    const html = renderMarkup();
    const storagePane = html.match(/id="settings-pane-storage"[\s\S]*?id="settings-pane-privacy"/)?.[0] ?? '';
    expect(storagePane).toContain(`<span>${RECORDING_FOLDER_LABEL}</span>`);
  });

  it('shows no folder missing note in the Storage pane before a usage report flags one', () => {
    expect(renderMarkup()).not.toContain('id="storage-folder-missing"');
  });

  it('renders an empty version footer before the app-version fetch resolves', () => {
    const html = renderMarkup();
    expect(html).toMatch(/<p class="ai-dialog-version" id="ai-dialog-version"><\/p>/);
  });

  it('renders the church-name field blank by default (no persisted settings)', () => {
    const html = renderMarkup();
    expect(html).toContain('id="share-church-name-input"');
    expect(html).toMatch(/id="share-church-name-input"[^>]*value=""/);
  });

  it('shows a persisted church name on initial render', () => {
    useSettingsStore.setState({ settings: { shareChurchName: 'Grace Chapel' } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).toMatch(/id="share-church-name-input"[^>]*value="Grace Chapel"/);
  });
});

describe('Settings chrome (#1008)', () => {
  it('renders the section list as a vertical rail, not a horizontal tab strip', () => {
    const html = renderMarkup();
    expect(html).toContain('class="settings-rail" role="tablist" aria-orientation="vertical"');
    expect(html).not.toContain('class="settings-tabs"');
    expect(html).not.toContain('class="settings-tab"');
  });

  it('gives every section a rail row that keeps its tab id, role and selected state', () => {
    const html = renderMarkup();
    for (const section of SETTINGS_SECTIONS) {
      const re = new RegExp(
        `class="settings-rail-item[^"]*" id="settings-tab-btn-${section}" role="tab" aria-selected="(true|false)"`
      );
      expect(html).toMatch(re);
    }
  });

  it('marks only the default General row active', () => {
    const html = renderMarkup();
    expect(html).toContain('class="settings-rail-item active" id="settings-tab-btn-general"');
    expect(html).toContain('class="settings-rail-item" id="settings-tab-btn-audio"');
  });

  it('renders a title bar holding the dialog title and a labelled close control', () => {
    const html = renderMarkup();
    const bar = html.match(/<div class="settings-titlebar">[\s\S]*?<\/div><\/div>/)?.[0] ?? '';
    expect(bar).toContain('id="settings-dialog-title"');
    expect(bar).toContain('id="settings-dialog-close"');
    expect(bar).toContain('aria-label="Close settings"');
  });

  it('wraps the rail and panes in the fixed-height body, and the help strip + actions in the footer', () => {
    const html = renderMarkup();
    expect(html).toContain('class="settings-body"');
    expect(html).toContain('class="settings-panes"');
    const footer = html.match(/<div class="settings-footer">[\s\S]*$/)?.[0] ?? '';
    expect(footer).toContain('id="settings-help-strip"');
    expect(footer).toContain('id="settings-dialog-done"');
  });

  // Click dispatch needs jsdom (absent from this harness by convention — see
  // the console-consent Revoke test above), so the close control's wiring is
  // asserted in source here and driven for real by settings.spec.ts.
  it('closes without saving from the backdrop, the title-bar control and Done via one handler', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('const closeSettingsDialog = () => useSettingsStore.getState().closeDialog();');
    expect((src.match(/onClick={closeSettingsDialog}/g) ?? []).length).toBe(2);
  });
});

describe('contextual help strip (#1007)', () => {
  it('renders every help-table entry as a visually-hidden note with a matching id', () => {
    // Every gated control on, so every help entry's control (and note) renders.
    useSettingsStore.setState({ featureFlags: GATED_ROWS_ON });
    const html = renderMarkup();
    for (const entry of SETTINGS_HELP_ENTRIES) {
      const re = new RegExp(`class="[^"]*settings-note-hidden[^"]*" id="${entry.noteId}"`);
      expect(html).toMatch(re);
    }
  });

  it('keeps the current note ids present in the markup', () => {
    const html = renderMarkup();
    const noteIds = [
      'advanced-features-note',
      'grading-profile-note',
      'grading-baseline-note',
      'grading-rubric-note',
      'weekly-reminder-note',
      'share-church-name-note',
      'storage-note',
      'usage-signal-note',
      'crash-reporting-note',
      'live-adjustments-note',
      'console-network-consent-note',
    ];
    for (const id of noteIds) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it('renders non-empty help text for every help-table entry', () => {
    // Every gated control on, so every help entry's note is in the markup.
    useSettingsStore.setState({ featureFlags: GATED_ROWS_ON });
    const html = renderMarkup();
    for (const entry of SETTINGS_HELP_ENTRIES) {
      expect(extractNoteText(html, entry.noteId).trim().length).toBeGreaterThan(0);
    }
  });

  it('wires aria-describedby from each control to its note element', () => {
    const html = renderMarkup();
    const pairs: [string, string][] = [
      ['advanced-features-toggle', 'advanced-features-note'],
      ['usage-signal-toggle', 'usage-signal-note'],
      ['crash-reporting-toggle', 'crash-reporting-note'],
      ['live-adjustments-toggle', 'live-adjustments-note'],
      ['grading-profile-select', 'grading-profile-note'],
      ['grading-baseline-select', 'grading-baseline-note'],
      ['rubric-rms-acceptableMin', 'grading-rubric-note'],
      ['weekly-reminder-toggle', 'weekly-reminder-note'],
      ['weekly-reminder-day', 'weekly-reminder-note'],
      ['share-church-name-input', 'share-church-name-note'],
      ['storage-change-btn', 'storage-note'],
    ];
    for (const [controlId, noteId] of pairs) {
      const re = new RegExp(
        `(id="${controlId}"[^>]*aria-describedby="${noteId}"|aria-describedby="${noteId}"[^>]*id="${controlId}")`
      );
      expect(html).toMatch(re);
    }
  });

  it('shows the General section description in the strip by default', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-help-strip"');
    expect(html).toContain(SETTINGS_SECTION_HELP.general);
  });

  it('marks the strip aria-hidden', () => {
    const html = renderMarkup();
    const re = /(id="settings-help-strip"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*id="settings-help-strip")/;
    expect(html).toMatch(re);
  });

  it('wires the row handlers and resolver in source', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('settingsHelpHandlers(control, setActiveHelp)');
    expect(src).toContain('resolveSettingsHelp(activeHelp, section)');
    expect(src).toContain('setActiveHelp(null)');
  });
});

describe('help strip and hidden note share source copy (#1182)', () => {
  it('renders each note element with text exactly equal to its resolved help-strip copy', () => {
    // Every gated control on, so every help entry's control (and note) renders.
    useSettingsStore.setState({ featureFlags: GATED_ROWS_ON });
    const html = renderMarkup();
    for (const entry of SETTINGS_HELP_ENTRIES) {
      const section = settingsSectionFor(entry.control);
      const resolved = resolveSettingsHelp(entry.control, section);
      expect(extractNoteText(html, entry.noteId)).toBe(resolved);
    }
  });
});

// The Audio pane composes RigControls/LiveSourceSettings/
// SecondaryMeasurementPanel/CaptureCadenceControls directly as JSX (no
// createPortal — see this file's header and the #727 plan for why), gated by
// the `booted` prop App.tsx now passes through so they don't mount before
// the boot scripts these subcomponents transitively depend on
// (window.liveCaptureRuntime et al.) have run.
//
// These controls used to be children of #tab-live, gated for free by the CSS
// rule `body.not-pro #tab-live > :not(.pro-gate) { display:none !important; }`
// (app.css). Rather than re-deriving Pro status in JS, the Audio pane joins
// that same rule (`body.not-pro #settings-pane-audio > :not(.pro-gate)`) —
// the pro-gate card and the moved controls are both always rendered here
// when booted, and CSS alone decides which is visible. Since this harness
// renders via `renderToString` with no CSS engine, the pro/free visibility
// split itself is covered live by app/tests/license.spec.ts and
// app/tests/entitlement-matrix.spec.ts, not here.
describe('Audio pane composition (#727)', () => {
  it('hides the Record group (Main / Measurement picker) with the record flag off — the default build', () => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
    const html = renderMarkup(true);
    expect(html).not.toContain('<h3 class="settings-group-title">Record</h3>');
    expect(html).not.toContain('id="record-main-channels"');
    expect(html).not.toContain('id="record-measurement-channels"');
  });

  it('shows the Record group (Main / Measurement picker) with the record flag on', () => {
    useSettingsStore.setState({ featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' }) });
    try {
      const html = renderMarkup(true);
      expect(html).toContain('<h3 class="settings-group-title">Record</h3>');
      expect(html).toContain('id="record-main-channels"');
      expect(html).toContain('id="record-measurement-channels"');
    } finally {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
    }
  });

  it('keeps the global input-device selector in the booted Audio pane (#1133)', () => {
    expect(renderMarkup(true)).toContain('id="device-select"');
  });

  it('renders the moved controls when booted', () => {
    const html = renderMarkup(true);
    expect(html).toContain('id="rig-select"');
    expect(html).toContain('id="device-select"');
    expect(html).toContain('id="measurement-source"');
    expect(html).toContain('id="secondary-measurement-device"');
    expect(html).toContain('id="meter-interval"');
    expect(html).toContain('id="window-secs"');
    expect(html).toContain('id="spl-cal-live-level"');
    expect(html).toContain('id="spl-cal-meter-input"');
    expect(html).toContain('id="spl-cal-apply"');
  });

  it('renders the secondary-measurement device select even with no settings loaded, defaulted to None', () => {
    const html = renderMarkup(true);
    expect(html).toContain('id="secondary-measurement-device"');
    expect(html).not.toContain('id="secondary-measurement-toggle"');
  });

  it('shows no "experimental" copy next to the secondary measurement device', () => {
    const html = renderMarkup(true);
    const label = html.match(/id="secondary-measurement-block"><span>(.*?)<\/span>/)?.[1];
    expect(label).toBeTruthy();
    expect(label).not.toMatch(/experimental/i);
    expect(html).not.toContain('secondary-measurement-toggle');
  });

  it('wires the room-mic row to its Listen live help note (#1482)', () => {
    const html = renderMarkup(true);
    expect(html).toContain('aria-describedby="secondary-measurement-note"');
    expect(html).toContain('id="secondary-measurement-note"');
    expect(html).toContain('id="secondary-measurement-block"');
  });

  it('renders none of the moved controls when not booted', () => {
    const html = renderMarkup(false);
    expect(html).not.toContain('id="rig-select"');
    expect(html).not.toContain('id="device-select"');
    expect(html).not.toContain('id="measurement-source"');
    expect(html).not.toContain('id="meter-interval"');
    expect(html).not.toContain('id="window-secs"');
    expect(html).not.toContain('id="preflight-save-btn"');
    expect(html).not.toContain('id="preflight-list"');
    expect(html).not.toContain('id="spl-cal-live-level"');
    expect(html).not.toContain('id="spl-cal-meter-input"');
  });

  it('composes the preflight checklist + Save baseline in the Audio pane when booted (#757)', () => {
    const html = renderMarkup(true);
    expect(html).toContain('id="preflight-save-btn"');
    expect(html).toContain('id="preflight-saved"');
    expect(html).toContain('id="preflight-banner"');
    expect(html).toContain('id="preflight-list"');
    expect(html).toContain('pf-row');
  });

  it('shows no capture-lock note while idle', () => {
    const html = renderMarkup(true);
    expect(html).not.toContain('id="settings-audio-capture-lock-note"');
  });

  it('shows the capture-lock note while capturing, without claiming rig, measurement source or the secondary device are locked', () => {
    useLiveCaptureStore.setState({ isCapturing: true });
    const html = renderMarkup(true);
    expect(html).toContain('id="settings-audio-capture-lock-note"');
    const note = html.match(/<p class="ai-dialog-note" id="settings-audio-capture-lock-note">(.*?)<\/p>/)?.[1] ?? '';
    expect(note).not.toMatch(/rig[^.]*locked/i);
    expect(note).toMatch(/Rig and input device changes restart capture/i);
    expect(note).not.toMatch(/input device[^.]*locked/i);
    expect(note).not.toMatch(/channel[^.]*locked/i);
    expect(note).not.toMatch(/measurement[^.]*locked/i);
  });

  // #727 follow-up fix: without a gate reaching this pane, a free-tier user
  // opening Settings → Audio could configure and save rigs, pick devices,
  // and tune capture cadence — a paywall bypass, since the Live tab's Pro
  // upgrade card no longer covers this surface once it moved outside
  // #tab-live. The pro-gate card renders alongside the controls (both always
  // present when booted); app.css's body.not-pro rule (asserted below)
  // is what actually decides which one is visible.
  it('always renders the Pro upgrade card next to the controls when booted', () => {
    const html = renderMarkup(true);
    expect(html).toContain('id="settings-audio-pro-gate"');
    expect(html).toContain('Live monitoring is a Pro feature');
    expect(html).toContain('id="rig-select"');
  });

  it('wires the Settings Audio-pane upgrade link to open the license dialog', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('id="settings-audio-pro-gate"');
    expect(src).toContain('useLicensingStore.getState().openDialog()');
  });

  // #1191: the audio pro-gate's checkout CTA sits before the license-key
  // link (both always rendered when booted, per the pro-gate's own
  // body.not-pro CSS gating), and opens Stripe checkout directly.
  it('renders a checkout CTA in the Audio pro-gate before the license-key link', () => {
    const html = renderMarkup(true);
    expect(html).toContain('id="settings-audio-checkout"');
    expect(html).toContain('data-checkout-open="true"');
    const gate = html.match(/<div class="pro-gate" id="settings-audio-pro-gate">[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(gate.indexOf('id="settings-audio-checkout"')).toBeGreaterThan(-1);
    expect(gate.indexOf('id="settings-audio-checkout"')).toBeLessThan(gate.indexOf('Upgrade — enter a license key'));
  });

  it('wires the Settings Audio-pane checkout CTA to open Stripe checkout', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('id="settings-audio-checkout"');
    expect(src).toContain("getSoundBuddy().openCheckout('monthly')");
  });

  // Guards the boundary-violation fix: SettingsPanel must not re-derive Pro
  // status from licenseStatus/badge() — it must reuse the single body.not-pro
  // gating hook (LicenseChrome.tsx) via the same CSS rule #tab-live uses.
  it('gates the Audio pane via the shared body.not-pro CSS rule, not its own license check', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).not.toContain('badge(');
    expect(src).not.toContain('licenseStatus');
    const css = fs.readFileSync(fileURLToPath(new URL('./styles/app.css', import.meta.url)), 'utf8');
    expect(css).toContain('body.not-pro #settings-pane-audio > :not(.pro-gate)');
  });
});

describe('console network consent status (#378)', () => {
  it('renders console network consent inside the Console pane, not the Storage pane', () => {
    const html = renderMarkup();
    const storagePane = html.match(/id="settings-pane-storage"[\s\S]*?id="settings-pane-audio"/)?.[0] ?? '';
    const consolePane = html.match(/id="settings-pane-console"[\s\S]*?id="settings-pane-about"/)?.[0] ?? '';
    expect(storagePane).not.toContain('id="console-network-consent-row"');
    expect(consolePane).toContain('id="console-network-consent-row"');
  });

  it('renders "Not granted" and no Revoke button by default (no persisted settings)', () => {
    const html = renderMarkup();
    expect(html).toContain('id="console-network-consent-row"');
    expect(html).toContain('Not granted');
    expect(html).not.toContain('id="console-network-consent-revoke-btn"');
  });

  it('renders "Not granted" and no Revoke button when consent is not granted', () => {
    useSettingsStore.setState({ settings: { consoleNetworkConsentGranted: false } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).toContain('Not granted');
    expect(html).not.toContain('id="console-network-consent-revoke-btn"');
  });

  it('renders "Granted" and the Revoke button when consent is granted', () => {
    useSettingsStore.setState({ settings: { consoleNetworkConsentGranted: true } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).toContain('Granted');
    expect(html).toContain('id="console-network-consent-revoke-btn"');
    expect(html).toContain('Revoke access');
  });

  it('has no checkbox capable of granting access — only a revoke button', () => {
    useSettingsStore.setState({ settings: { consoleNetworkConsentGranted: true } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).not.toMatch(/id="console-network-consent[^"]*"[^>]*type="checkbox"/);
  });

  // Revoke commits immediately via updateSettings, per ADR-0084's
  // commit-on-change rule — every Settings control persists on change, so a
  // security revoke can never be lost by a user who clicks it then closes
  // the dialog. Click dispatch itself needs jsdom (not available in this
  // harness), so this asserts the wiring exists in source, the same
  // source-assertion convention this file uses elsewhere (see
  // batch-settings-gate.test.ts for the tree-wide version of this check).
  it('the Revoke button commits consoleNetworkConsentGranted:false immediately via updateSettings', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('id="console-network-consent-revoke-btn"');
    expect(src).toContain("updateSettings({ consoleNetworkConsentGranted: false })");
  });

  it('the consent row derives from settingsStore with no local mirror (#1022)', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('const consoleNetworkConsentGranted = !!settings?.consoleNetworkConsentGranted');
    expect(src).not.toContain('setConsoleNetworkConsent' + 'Granted');
  });
});

describe('Mixer assist section (Cloud and Local assist)', () => {
  afterEach(() => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
  });

  it('is absent from every pane in a default build (mixer flag off)', () => {
    expect(renderMarkup()).not.toContain('id="mixer-assist-settings"');
  });

  it('renders inside the Console pane, after network access, when the mixer and console flags are on', () => {
    useSettingsStore.setState({ featureFlags: { ...ALL_FEATURE_FLAGS_OFF, console: true, mixer: true } });
    const html = renderMarkup();
    const consolePane = html.match(/id="settings-pane-console"[\s\S]*?id="settings-pane-about"/)?.[0] ?? '';
    expect(consolePane).toContain('id="mixer-assist-settings"');
    expect(consolePane.indexOf('console-network-consent-row')).toBeLessThan(consolePane.indexOf('mixer-assist-settings'));
  });
});

describe('commitShareChurchName', () => {
  it('persists the church name via settingsStore.updateSettings', async () => {
    const mock = createMockSoundBuddy();
    const store = createSettingsStore(() => mock.api);

    await commitShareChurchName(store, 'Grace Chapel');

    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ shareChurchName: 'Grace Chapel' }] });
  });

  it('persists an empty string to clear a previously-saved name', async () => {
    const mock = createMockSoundBuddy();
    const store = createSettingsStore(() => mock.api);

    await commitShareChurchName(store, '');

    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ shareChurchName: '' }] });
  });
});

// Debounced church-name persistence (#1020): the input's onChange/onBlur and
// the unmount cleanup effect all wire through a churchNameCommitter instance
// rather than calling commitShareChurchName directly (that call now lives
// only in the committer's injected `commit` dep and in its own definition).
// Click/input dispatch needs jsdom (not available in this harness), so this
// follows the file's established source-assertion pattern (see the
// console-consent Revoke test above).
describe('debounced church-name persistence (#1020)', () => {
  it('the input commits via the debounced committer, not directly, on change and blur', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('churchNameCommitter.change(e.target.value)');
    expect(src).toContain('churchNameCommitter.flush()');
  });

  it('cancels the debounced committer on unmount', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('() => churchNameCommitter.cancel()');
  });

  it('the church-name field commits only through the debounced committer', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    const directCallCount = (src.match(/commitShareChurchName\(useSettingsStore, shareChurchName\)/g) ?? []).length;
    expect(directCallCount).toBe(0);
    expect(src).toContain('createChurchNameCommitter({');
  });
});

// The Settings dialog's only footer action (#1021) — every control already
// persists on change (#1018/#1019/#1020), so Done just closes the dialog
// through the same closeDialog action the backdrop, the title-bar ✕ and
// Escape already share. No Save/Cancel affordance, no settings patch.
describe('the Done action (#1021)', () => {
  it('renders a single Done button and neither a Save nor a Cancel id', () => {
    const html = renderMarkup();
    expect(html).toContain('id="settings-dialog-done"');
    expect(html).toMatch(/id="settings-dialog-done"[^>]*>Done</);
    expect(html).not.toContain('settings-dialog-save');
    expect(html).not.toContain('settings-dialog-cancel');
  });

  it('renders exactly one button inside the footer action area', () => {
    const html = renderMarkup();
    const actions = html.split('rig-dialog-actions')[1] ?? '';
    const footer = actions.split('</div>')[0] + actions.split('</div>')[1];
    expect((footer.match(/<button/g) ?? []).length).toBe(1);
  });

  it('wires Done to the shared close handler, not to a save path', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toMatch(/id="settings-dialog-done"[\s\S]{0,200}onClick=\{closeSettingsDialog\}/);
    expect(src).not.toContain('function handleSave');
  });

  it('closing the dialog sends no updateSettings patch', async () => {
    const mock = createMockSoundBuddy();
    const store = createSettingsStore(() => mock.api);
    store.setState({ dialogOpen: true });
    store.getState().closeDialog();
    expect(store.getState().dialogOpen).toBe(false);
    expect(mock.calls.filter((c) => c.method === 'updateSettings')).toHaveLength(0);
  });
});

// Instant-apply Settings controls (#1018, epic #1000): the non-storage,
// non-church-name controls render straight from settingsStore's persisted
// `settings` (via instantSettingValues) and commit on change (via
// commitInstantSetting) — no local staged state, no Save-gated seeding.
// Click dispatch needs jsdom (absent from this harness by convention), so the
// commit wiring is asserted in source, same pattern the console-consent
// Revoke button and the storage-toggle-seeding tests used previously.
describe('instant-apply Settings controls (#1018)', () => {
  const NON_DEFAULT_SETTINGS = {
    advancedFeaturesEnabled: false,
    usageSignalEnabled: true,
    crashReportingEnabled: true,
    liveAdjustmentsEnabled: true,
    weeklyReminderEnabled: true,
    weeklyReminderServiceDay: 3,
    gradingProfile: 'broadcast',
  } as unknown as AppSettings;

  it('renders every control checked/selected from persisted non-default settings', () => {
    useSettingsStore.setState({ settings: NON_DEFAULT_SETTINGS });
    const html = renderMarkup();
    for (const id of ['usage-signal-toggle', 'crash-reporting-toggle', 'live-adjustments-toggle', 'weekly-reminder-toggle']) {
      expect(html).toMatch(new RegExp(`id="${id}"[^>]*checked=""`));
    }
    expect(html).toMatch(/<option[^>]*value="3"[^>]*selected|<option[^>]*selected[^>]*value="3"/);
    expect(html).toMatch(/<option[^>]*value="broadcast"[^>]*selected|<option[^>]*selected[^>]*value="broadcast"/);
    expect(html).not.toMatch(/id="advanced-features-toggle"[^>]*checked=""/);
  });

  it('renders no control checked and the defaults selected when no settings are loaded', () => {
    const html = renderMarkup();
    for (const id of ['usage-signal-toggle', 'crash-reporting-toggle', 'live-adjustments-toggle', 'weekly-reminder-toggle']) {
      expect(html).not.toMatch(new RegExp(`id="${id}"[^>]*checked=""`));
    }
    expect(html).toMatch(/<option[^>]*value="0"[^>]*selected|<option[^>]*selected[^>]*value="0"/);
    expect(html).toMatch(/<option[^>]*value="casual"[^>]*selected|<option[^>]*selected[^>]*value="casual"/);
    expect(html).toMatch(/id="advanced-features-toggle"[^>]*checked=""/);
  });

  it('renders the Advanced features row in General, checked from persisted settings and wired to its note', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true } as unknown as AppSettings });
    const html = renderMarkup();
    const generalPane = html.match(/id="settings-pane-general"[\s\S]*?id="settings-pane-storage"/)?.[0] ?? '';
    expect(generalPane).toContain('<h3 class="settings-group-title">Workspace</h3>');
    expect(generalPane.indexOf('Workspace')).toBeLessThan(generalPane.indexOf('Grading'));
    expect(generalPane).toContain('<span class="settings-row-label">Advanced features</span>');
    expect(generalPane).toMatch(/id="advanced-features-toggle"[^>]*checked=""/);
    expect(generalPane).toMatch(/id="advanced-features-toggle"[^>]*aria-describedby="advanced-features-note"/);
  });

  it('renders the vocal auto-EQ Labs row, checked only when the setting is on (#1938)', () => {
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: true } as unknown as AppSettings });
    const labs = renderMarkup().match(/id="settings-pane-labs"[\s\S]*$/)?.[0] ?? '';
    expect(labs).toContain('Vocal EQ coach');
    expect(labs).toMatch(/id="vocal-auto-eq-toggle"[^>]*checked=""/);
    expect(labs).toMatch(/id="vocal-auto-eq-toggle"[^>]*aria-describedby="vocal-auto-eq-note"/);
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: false } as unknown as AppSettings });
    expect(renderMarkup()).not.toMatch(/id="vocal-auto-eq-toggle"[^>]*checked=""/);
  });

  it('renders the apply-to-console Labs row under the coach row, warning that it changes the live console (#1940)', () => {
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: true, vocalAutoEqConsoleWriteEnabled: true } as unknown as AppSettings });
    const labs = renderMarkup().match(/id="settings-pane-labs"[\s\S]*$/)?.[0] ?? '';
    expect(labs).toContain('Vocal EQ coach: apply to console');
    expect(labs.indexOf('id="vocal-auto-eq-toggle"')).toBeLessThan(labs.indexOf('id="vocal-auto-eq-console-write-toggle"'));
    expect(labs).toMatch(/id="vocal-auto-eq-console-write-toggle"[^>]*checked=""/);
    expect(labs).toMatch(/id="vocal-auto-eq-console-write-toggle"[^>]*aria-describedby="vocal-auto-eq-console-write-note"/);
    expect(labs).toContain('changes the EQ on your live console');
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: true } as unknown as AppSettings });
    expect(renderMarkup()).not.toMatch(/id="vocal-auto-eq-console-write-toggle"[^>]*checked=""/);
  });

  it('renders the Virtual soundcheck apply row in Labs, checked only when the setting is on (ADR-0176)', () => {
    const labs = () => renderMarkup().match(/id="settings-pane-labs"[\s\S]*$/)?.[0] ?? '';
    const note = SETTINGS_HELP_ENTRIES.find((e) => e.control === 'virtualSoundcheckApply')!;
    useSettingsStore.setState({ settings: { virtualSoundcheckApplyEnabled: true } as unknown as AppSettings });
    expect(labs()).toContain(`<span class="settings-row-label">${VIRTUAL_SOUNDCHECK_APPLY_LABEL}</span>`);
    expect(labs()).toMatch(/id="virtual-soundcheck-apply-toggle"[^>]*checked=""/);
    expect(labs()).toMatch(new RegExp(`id="virtual-soundcheck-apply-toggle"[^>]*aria-describedby="${note.noteId}"`));
    expect(labs()).toContain(note.text);
    useSettingsStore.setState({ settings: { vocalAutoEqConsoleWriteEnabled: true } as unknown as AppSettings });
    expect(labs()).toContain('id="virtual-soundcheck-apply-toggle"');
    expect(labs()).not.toMatch(/id="virtual-soundcheck-apply-toggle"[^>]*checked=""/);
  });

  it('keeps the Virtual soundcheck Labs copy inside the copy locks, and the panel hint points at the row by name', () => {
    const note = SETTINGS_HELP_ENTRIES.find((e) => e.control === 'virtualSoundcheckApply')!.text;
    for (const text of [FEATURE_FLAG_LABELS.virtualSoundcheck, VIRTUAL_SOUNDCHECK_APPLY_LABEL, note]) {
      expect(text).not.toMatch(/[-\u2010-\u2015]/);
      expect(text).not.toMatch(/\b(agent|not|no|never|without|cannot)\b|n['\u2019]t\b/i);
    }
    expect(note).toContain(FEATURE_FLAG_LABELS.virtualSoundcheck);
    expect(NEEDS_LABS).toContain(VIRTUAL_SOUNDCHECK_APPLY_LABEL);
  });

  it('derives control values from instantSettingValues(settings) in source', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).toContain('instantSettingValues(settings)');
  });

  it('commits each control through commitInstantSetting with its own key', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    for (const key of [
      'gradingProfile',
      'advancedFeaturesEnabled',
      'weeklyReminderEnabled',
      'weeklyReminderServiceDay',
      'usageSignalEnabled',
      'crashReportingEnabled',
      'liveAdjustmentsEnabled',
      'lineCheckCalibrationEnabled',
      'mixerTabEnabled',
      'vocalAutoEqEnabled',
      'vocalAutoEqConsoleWriteEnabled',
      'virtualSoundcheckApplyEnabled',
    ]) {
      expect(src).toContain(`commitInstantSetting(useSettingsStore, '${key}'`);
    }
  });

  it('no longer stages the instant controls in local useState', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    for (const setter of [
      'setUsageSignalEnabled',
      'setCrashReportingEnabled',
      'setLiveAdjustmentsEnabled',
      'setWeeklyReminderEnabled',
      'setWeeklyReminderServiceDay',
      'setGradingProfile',
      'setAdvancedFeaturesEnabled',
    ]) {
      expect(src).not.toContain(setter);
    }
  });

  it('no longer stages the storage folder in local useState (#1019)', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect(src).not.toContain('pendingDir');
    expect(src).not.toContain('setPendingDir');
  });

  it('hides the line-check calibration row entirely while Advanced features is off', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: false, lineCheckCalibrationEnabled: true } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).not.toContain('line-check-calibration-toggle');
    expect(html).not.toContain('Line check calibration');
  });

  it('shows the line-check calibration row in Labs, checked from persisted settings, when Advanced features is on', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true, lineCheckCalibrationEnabled: true } as unknown as AppSettings });
    const html = renderMarkup();
    const labsPane = html.match(/id="settings-pane-labs"[\s\S]*?id="settings-pane-audio"/)?.[0] ?? '';
    expect(labsPane).toContain('<span class="settings-row-label">Line check calibration</span>');
    expect(labsPane).toMatch(/id="line-check-calibration-toggle"[^>]*checked=""/);
    expect(labsPane).toMatch(/id="line-check-calibration-toggle"[^>]*aria-describedby="line-check-calibration-note"/);
  });

  it('hides the Mixer tab toggle with the mixer flag off (SOUND_BUDDY_FEATURES=-mixer), even in Advanced', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true, mixerTabEnabled: true } as unknown as AppSettings, featureFlags: ALL_FEATURE_FLAGS_OFF });
    expect(renderMarkup()).not.toContain('id="mixer-tab-toggle"');
    useSettingsStore.setState({ featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: '-mixer' }) });
    expect(renderMarkup()).not.toContain('id="mixer-tab-toggle"');
  });

  it('shows the Mixer tab toggle checked out of the box (default flags, no settings saved)', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true } as unknown as AppSettings, featureFlags: resolveFeatureFlags({}) });
    expect(renderMarkup()).toMatch(/id="mixer-tab-toggle"[^>]*checked=""/);
  });

  it('shows the Mixer tab toggle in the General Workspace group, checked by default, with the mixer flag on (#1843)', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true } as unknown as AppSettings, featureFlags: MIXER_ON });
    const html = renderMarkup();
    const generalPane = html.match(/id="settings-pane-general"[\s\S]*?id="settings-pane-audio"/)?.[0] ?? '';
    expect(generalPane).toContain(`<span class="settings-row-label">${MIXER_TAB_TOGGLE_LABEL}</span>`);
    expect(generalPane).toMatch(/id="mixer-tab-toggle"[^>]*checked=""/);
    expect(generalPane).toMatch(/id="mixer-tab-toggle"[^>]*aria-describedby="mixer-tab-note"/);
  });

  it('renders the Mixer tab toggle unchecked once it is turned off (#1843)', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true, mixerTabEnabled: false } as unknown as AppSettings, featureFlags: MIXER_ON });
    const html = renderMarkup();
    expect(html).toContain('id="mixer-tab-toggle"');
    expect(html).not.toMatch(/id="mixer-tab-toggle"[^>]*checked=""/);
  });

  it('hides the Mixer tab row while Advanced features is off (Simple mode never shows Mixer) (#1843)', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: false, mixerTabEnabled: true } as unknown as AppSettings, featureFlags: MIXER_ON });
    expect(renderMarkup()).not.toContain('id="mixer-tab-toggle"');
  });

  it('labels the Mixer tab toggle and its help as a digital mixer, not an X32 (#1843)', () => {
    const help = SETTINGS_HELP_ENTRIES.find((e) => e.control === 'mixerTab');
    expect(help?.text).toMatch(/digital mixer/);
    for (const copy of [MIXER_TAB_TOGGLE_LABEL, help?.text ?? '', SETTINGS_SECTION_HELP.console]) {
      expect(copy).not.toMatch(/X32|M32|Midas|Behringer/i);
    }
  });

  it('shows the Multitrack recording toggle in General with every flag off (every build), unchecked by default', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: false } as unknown as AppSettings, featureFlags: ALL_FEATURE_FLAGS_OFF });
    const html = renderMarkup();
    const generalPane = html.match(/id="settings-pane-general"[\s\S]*?id="settings-pane-audio"/)?.[0] ?? '';
    expect(generalPane).toContain('id="multitrack-record-toggle"');
    expect(generalPane).not.toMatch(/id="multitrack-record-toggle"[^>]*checked=""/);
  });

  it('renders the Multitrack recording toggle checked once the setting is on', () => {
    useSettingsStore.setState({ settings: { multitrackRecordEnabled: true } as unknown as AppSettings, featureFlags: ALL_FEATURE_FLAGS_OFF });
    expect(renderMarkup()).toMatch(/id="multitrack-record-toggle"[^>]*checked=""/);
  });

  it('renders the line-check calibration row unchecked when the flag is off', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true, lineCheckCalibrationEnabled: false } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).toContain('line-check-calibration-toggle');
    expect(html).not.toMatch(/id="line-check-calibration-toggle"[^>]*checked=""/);
  });
});

const CONFIGURED_SETTINGS = { storageDir: '/Volumes/Audio', advancedFeaturesEnabled: false } as unknown as AppSettings;

function generalPaneOf(html: string): string {
  return html.match(/id="settings-pane-general"[\s\S]*?id="settings-pane-storage"/)?.[0] ?? '';
}

describe('Settings > General recording folder row', () => {
  it('is absent with the record flag off (the default build)', () => {
    useSettingsStore.setState({ settings: CONFIGURED_SETTINGS, featureFlags: ALL_FEATURE_FLAGS_OFF });
    const html = renderMarkup();
    expect(html).not.toContain('id="general-recording-folder"');
    expect(html).not.toContain('id="recording-folder-note"');
  });

  it('renders in the Workspace group right after the Multitrack recording toggle with the record flag on', () => {
    useSettingsStore.setState({ settings: CONFIGURED_SETTINGS, featureFlags: RECORD_ON });
    const general = generalPaneOf(renderMarkup());
    const toggleAt = general.indexOf('id="multitrack-record-toggle"');
    const rowAt = general.indexOf('id="general-recording-folder"');
    expect(toggleAt).toBeGreaterThan(-1);
    expect(rowAt).toBeGreaterThan(toggleAt);
    expect(rowAt).toBeLessThan(general.indexOf('Grading'));
    expect(general).toContain(`<span class="ai-field-label">${RECORDING_FOLDER_LABEL}</span>`);
  });

  it('shows the same folder the Storage pane shows, with Change and Use default for a configured folder', () => {
    useSettingsStore.setState({ settings: CONFIGURED_SETTINGS, featureFlags: RECORD_ON });
    const html = renderMarkup();
    expect(generalPaneOf(html)).toMatch(/id="general-recording-folder-path"[^>]*>\/Volumes\/Audio</);
    expect(html).toMatch(/id="storage-path"[^>]*>\/Volumes\/Audio</);
    expect(html).toContain('id="general-recording-folder-change"');
    expect(html).toContain('id="general-recording-folder-default"');
  });

  it('shows the default folder and no Use default button when nothing is configured', () => {
    useSettingsStore.setState({ settings: { storageDir: '' } as unknown as AppSettings, featureFlags: RECORD_ON });
    const html = renderMarkup();
    const pathText = html.match(/id="general-recording-folder-path"[^>]*>([^<]*)</)?.[1];
    const storageText = html.match(/id="storage-path"[^>]*>([^<]*)</)?.[1];
    expect(pathText).toBeTruthy();
    expect(pathText).toBe(storageText);
    expect(html).toContain('id="general-recording-folder-change"');
    expect(html).not.toContain('id="general-recording-folder-default"');
  });

  it('wires the row to its help note', () => {
    useSettingsStore.setState({ settings: CONFIGURED_SETTINGS, featureFlags: RECORD_ON });
    const html = renderMarkup();
    expect(html).toMatch(/id="general-recording-folder-change"[^>]*aria-describedby="recording-folder-note"/);
    expect(html).toContain('id="recording-folder-note"');
  });

  it('shows no missing note on first render (no usage report yet)', () => {
    useSettingsStore.setState({ settings: CONFIGURED_SETTINGS, featureFlags: RECORD_ON });
    expect(renderMarkup()).not.toContain('id="general-recording-folder-missing"');
  });

  it('commits both rows through the shared folder action and applies the refreshed usage seed', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./SettingsPanel.tsx', import.meta.url)), 'utf8');
    expect((src.match(/applyStorageFolderAction\(api, useSettingsStore, 'choose'\)/g) ?? []).length).toBe(1);
    expect((src.match(/applyStorageFolderAction\(api, useSettingsStore, 'default'\)/g) ?? []).length).toBe(1);
    expect(src).toContain('.then(applyStorageSeed)');
    expect(src).not.toContain('chooseStorageFolder(api, useSettingsStore)');
  });
});

describe('RecordingFolderRow', () => {
  const noop = () => {};
  const render = (view: RecordingFolderView) =>
    renderToString(createElement(RecordingFolderRow, { view, onChange: noop, onUseDefault: noop, help: {} }));

  it('renders the path and the Change button', () => {
    const html = render({ path: '/Volumes/Audio', isDefault: false, showMissingNote: false });
    expect(html).toMatch(/id="general-recording-folder-path"[^>]*>\/Volumes\/Audio</);
    expect(html).toMatch(/<button[^>]*id="general-recording-folder-change"/);
  });

  it('renders Use default only when the folder is not the default', () => {
    expect(render({ path: '/a', isDefault: false, showMissingNote: false })).toContain('id="general-recording-folder-default"');
    expect(render({ path: '/d', isDefault: true, showMissingNote: false })).not.toContain('id="general-recording-folder-default"');
  });

  it('renders the missing note only when the view asks for it', () => {
    const shown = render({ path: '/Volumes/Gone', isDefault: false, showMissingNote: true });
    expect(shown).toContain('id="general-recording-folder-missing"');
    expect(shown).toContain(RECORDING_FOLDER_MISSING_NOTE);
    expect(render({ path: '/Volumes/Audio', isDefault: false, showMissingNote: false })).not.toContain(
      'id="general-recording-folder-missing"'
    );
  });
});

describe('FolderMissingNote', () => {
  it('renders the shared note under the given id, announced politely', () => {
    const html = renderToString(createElement(FolderMissingNote, { id: 'storage-folder-missing' }));
    expect(html).toMatch(/<p[^>]*id="storage-folder-missing"[^>]*role="status"/);
    expect(html).toContain(RECORDING_FOLDER_MISSING_NOTE);
  });
});

// SettingsSection type import is exercised for its type only — a runtime
// assertion would be redundant, but the import must resolve (compile-time
// proof the export still exists post-#657's AI-tab removal, now widened for
// the #726 Audio tab).
describe('SettingsSection', () => {
  it('includes all seven information-architecture sections', () => {
    const sections: readonly SettingsSection[] = SETTINGS_SECTIONS;
    expect(sections).toEqual(['general', 'audio', 'console', 'storage', 'privacy', 'labs', 'about']);
  });

  it('maps every current Settings control to its target section', () => {
    const expectations: Record<SettingsControl, SettingsSection> = {
      gradingProfile: 'general',
      gradingBaseline: 'general',
      gradingRubric: 'general',
      advancedFeatures: 'general',
      mixerTab: 'general',
      weeklyReminder: 'general',
      weeklyReminderServiceDay: 'general',
      shareChurchName: 'general',
      recordingFolder: 'general',
      rig: 'audio',
      inputDevice: 'audio',
      measurementSource: 'audio',
      secondaryMeasurementDevice: 'audio',
      meterRate: 'audio',
      meterWindow: 'audio',
      preflight: 'audio',
      splCalibration: 'audio',
      consoleNetworkConsent: 'console',
      storageDir: 'storage',
      diskUsage: 'storage',
      usageSignal: 'privacy',
      crashReporting: 'privacy',
      liveAdjustments: 'labs',
      vocalAutoEq: 'labs',
      vocalAutoEqConsoleWrite: 'labs',
      virtualSoundcheckApply: 'labs',
      lineCheckCalibration: 'labs',
      version: 'about',
      license: 'about',
    };
    for (const [setting, section] of Object.entries(expectations) as [SettingsControl, SettingsSection][]) {
      expect(settingsSectionFor(setting)).toBe(section);
      expect(SETTINGS_SECTIONS).toContain(section);
    }
  });
});

// #1468 (lc-05): narrows settingsStore.dialogSection for the dialog-open
// effect — a plain open (no request) keeps the existing 'general' default; a
// targeted open (e.g. openDialog('audio')) lands there.
describe('initialSettingsSection', () => {
  it('falls back to general when no section was requested', () => {
    expect(initialSettingsSection(null)).toBe('general');
  });

  it('passes through a requested section unchanged', () => {
    expect(initialSettingsSection('audio')).toBe('audio');
  });
});

describe('Settings row grid (#1009)', () => {
  it('renders a group header for every ungated group', () => {
    const html = renderMarkup();
    for (const title of ['Workspace', 'Grading', 'Reminders', 'Sharing', 'Network access', 'Location', 'Diagnostics', 'Experiments', 'Application']) {
      expect(html).toContain(`<h3 class="settings-group-title">${title}</h3>`);
    }
  });

  it('renders a group header for every boot-gated Audio group once booted', () => {
    const html = renderMarkup(true);
    for (const title of ['Rig', 'Input', 'Measurement', 'Metering', 'Calibration']) {
      expect(html).toContain(`<h3 class="settings-group-title">${title}</h3>`);
    }
  });

  it('wraps groups in a section.settings-group element', () => {
    const html = renderMarkup();
    expect(html).toContain('<section class="settings-group">');
  });

  it('does not render the boot-gated Audio groups before booted', () => {
    const html = renderMarkup(false);
    expect(html).not.toContain('<h3 class="settings-group-title">Rig</h3>');
  });

  it('puts each checkbox row caption before its control, in a settings-row-label span', () => {
    const html = renderMarkup();
    expect(html).toContain('<span class="settings-row-label">Share anonymous usage counts</span>');
    expect(html.indexOf('Share anonymous usage counts')).toBeLessThan(html.indexOf('id="usage-signal-toggle"'));
    expect(html.indexOf('Send crash reports')).toBeLessThan(html.indexOf('id="crash-reporting-toggle"'));
    expect(html).not.toContain('daw-workspace-toggle');
    expect(html).not.toContain('experimental DAW-style Live workspace');
  });

  it('keeps every toggle a real checkbox input', () => {
    const html = renderMarkup();
    for (const id of ['advanced-features-toggle', 'weekly-reminder-toggle', 'usage-signal-toggle', 'crash-reporting-toggle', 'live-adjustments-toggle']) {
      expect(html).toMatch(new RegExp(`type="checkbox" id="${id}"`));
    }
  });

  it('substitutes no role-based control for any Settings toggle', () => {
    const html = renderMarkup(true);
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('role="checkbox"');
    for (const id of ['advanced-features-toggle', 'weekly-reminder-toggle', 'usage-signal-toggle', 'crash-reporting-toggle', 'live-adjustments-toggle']) {
      expect(html).not.toMatch(new RegExp(`<button[^>]*id="${id}"`));
    }
  });

  it('keeps the pro-gate a direct child of the Audio pane', () => {
    const html = renderMarkup(true);
    expect(html).toMatch(/id="settings-pane-audio"[^>]*>\s*<div class="pro-gate"/);
  });
});

describe('Labs ▸ Feature flags', () => {
  function labsPane(): string {
    return renderMarkup().match(/id="settings-pane-labs"[\s\S]*?id="settings-pane-audio"/)?.[0] ?? '';
  }

  it('has one labelled checkbox per FEATURE_FLAG_IDS entry, after Experiments', () => {
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true } as unknown as AppSettings, featureFlags: ALL_FEATURE_FLAGS_OFF });
    const pane = labsPane();
    expect(Object.keys(FEATURE_FLAG_LABELS).sort()).toEqual([...FEATURE_FLAG_IDS].sort());
    for (const id of FEATURE_FLAG_IDS) {
      expect(pane).toMatch(new RegExp(`<span class="settings-row-label">${FEATURE_FLAG_LABELS[id]}</span><input type="checkbox" id="feature-flag-${id}-toggle"`));
      expect(pane.indexOf(`feature-flag-${id}-toggle`)).toBeGreaterThan(pane.indexOf('vocal-auto-eq-console-write-toggle'));
    }
  });

  it('checks each row from the resolved featureFlags', () => {
    const flags = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,-mixer' });
    useSettingsStore.setState({ settings: { advancedFeaturesEnabled: true } as unknown as AppSettings, featureFlags: flags });
    const pane = labsPane();
    for (const id of FEATURE_FLAG_IDS) {
      const checked = new RegExp(`id="feature-flag-${id}-toggle"[^>]*checked=""`).test(pane);
      expect(checked).toBe(flags[id]);
    }
  });
});
