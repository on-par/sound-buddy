// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ModeTabs, { RECORD_TAB_RECORDING_LABEL, SOUNDCHECK_TAB_LABEL } from './ModeTabs';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useSettingsStore } from './stores/settingsStore';
import { resolveModeSwitch } from './mode-switch';
import { createAnalyzeEntryStore, type AnalyzeEntryDeps } from './stores/analyzeEntryStore';
import type { AppSettings } from '../../electron/ipc/api';
import { iconSvg } from './report-card';
import { ALL_FEATURE_FLAGS_OFF, DEFAULT_FEATURE_FLAGS, resolveFeatureFlags } from '../../electron/feature-flags';
import { SOUNDCHECK_MODE_ID } from '../../electron/ipc/virtual-soundcheck-contract';

const ALL_FEATURE_FLAGS_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'all' });
const ALL_FEATURE_FLAGS_ON_EXCEPT_RECORD = { ...ALL_FEATURE_FLAGS_ON, record: false };

afterEach(() => {
  useRecordTakeStore.setState({ phase: 'idle' });
  useLiveCaptureStore.setState({ appMode: 'reportcard' });
  useSettingsStore.setState({ settings: null, settingsError: null, featureFlags: ALL_FEATURE_FLAGS_OFF });
});

function renderMarkup(): string {
  return renderToString(createElement(ModeTabs));
}

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    idealProfile: '', customIdealProfiles: [], storageDir: '', rigs: [], activeRigId: null,
    usageSignalEnabled: false, channelLabels: {}, channelGroups: {}, inputInstrumentProfiles: {},
    crashReportingEnabled: false, liveAdjustmentsEnabled: false, advancedFeaturesEnabled: true, shareChurchName: '',
    lineCheckCalibrationEnabled: false,
    weeklyReminderEnabled: false, weeklyReminderServiceDay: 0, liveEqPaneWidth: 360,
    measurementDeviceName: '', gradingProfile: 'casual', gradingRubric: {}, consoleNetworkConsentGranted: false,
    soundcheckBuses: [], splCalibrationOffsetDb: null, lastAppMode: '',
    ...overrides,
  } as AppSettings;
}

describe('ModeTabs', () => {
  it('renders all 11 buttons with their ids/data-mode', () => {
    const html = renderMarkup();
    expect(html.match(/<button/g)).toHaveLength(11);
    expect(html).toContain('id="nav-analyze" data-mode="analyze"');
    expect(html).toContain('id="nav-record" data-mode="record"');
    expect(html).toContain('id="nav-history" data-mode="history"');
    expect(html).toContain('data-mode="dir"');
    expect(html).toContain('data-mode="live"');
    expect(html).toContain('data-mode="console"');
    expect(html).toContain('data-mode="recent"');
    expect(html).toContain('data-mode="guide"');
    expect(html).toContain('data-mode="ringout"');
    expect(html).not.toContain('data-mode="reportcard"');
  });

  it('marks no tab active when appMode is reportcard (tab-less view)', () => {
    useLiveCaptureStore.setState({ appMode: 'reportcard' });
    const html = renderMarkup();
    expect(html).not.toContain('class="mode-tab active"');
  });

  it('marks whichever tab matches appMode as active instead', () => {
    useLiveCaptureStore.setState({ appMode: 'live' });
    const html = renderMarkup();
    const liveButton = html.slice(html.indexOf('data-mode="live"'), html.indexOf('data-mode="console"'));
    expect(html).toContain('class="mode-tab active" data-mode="live"');
    expect(liveButton).toContain('data-mode="live"');
    expect(liveButton).toContain('Session');
  });

  it('renders the tab-lock decoration on Live only', () => {
    const html = renderMarkup();
    const liveButton = html.slice(html.indexOf('data-mode="live"'), html.indexOf('data-mode="console"'));
    const dirButton = html.slice(html.indexOf('data-mode="dir"'), html.indexOf('data-mode="live"'));
    const consoleButton = html.slice(html.indexOf('data-mode="console"'), html.indexOf('data-mode="recent"'));
    expect(liveButton).toContain('class="tab-lock"');
    expect(dirButton).not.toContain('tab-lock');
    expect(consoleButton).not.toContain('tab-lock');
  });

  it('does not mark History active by default (only set via a redirect click)', () => {
    const html = renderMarkup();
    expect(html).toContain('id="nav-history" data-mode="history"');
    expect(html).not.toContain('class="mode-tab active" id="nav-history"');
  });

  it('keeps every tab unhidden while settings are still loading, given all flags on', () => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_ON });
    const html = renderMarkup();
    expect(html).not.toContain('hidden=""');
  });

  // #1520: flags default off, so a first render before getFeatureFlags
  // resolves hides every gated tab regardless of the Simple/Advanced gate —
  // the registry fails closed.
  it('hides every gated tab by default while flags are still loading, even in Advanced mode', () => {
    useSettingsStore.setState({ settings: settings() });
    const html = renderMarkup();

    for (const mode of ['record', 'dir', 'live', 'console', 'guide', 'ringout']) {
      const marker = `data-mode="${mode}"`;
      const start = html.indexOf(marker);
      const end = html.indexOf('</button>', start);
      expect(html.slice(start, end)).toContain('hidden=""');
    }
    for (const mode of ['analyze', 'history', 'recent']) {
      const marker = `data-mode="${mode}"`;
      const start = html.indexOf(marker);
      const end = html.indexOf('</button>', start);
      expect(html.slice(start, end)).not.toContain('hidden=""');
    }
  });

  it('marks advanced tabs hidden in Simple mode without removing them from the DOM', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }), featureFlags: ALL_FEATURE_FLAGS_ON });
    const html = renderMarkup();

    for (const mode of ['dir', 'live', 'console', 'recent', 'guide', 'ringout']) {
      const marker = `data-mode="${mode}"`;
      const start = html.indexOf(marker);
      const end = html.indexOf('</button>', start);
      const button = html.slice(start, end);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(button).toContain('hidden=""');
    }
    expect(html).not.toContain('data-mode="reportcard"');
    const analyzeStart = html.indexOf('id="nav-analyze"');
    const analyzeEnd = html.indexOf('</button>', analyzeStart);
    const analyzeButton = html.slice(analyzeStart, analyzeEnd);
    expect(analyzeStart).toBeGreaterThanOrEqual(0);
    expect(analyzeButton).not.toContain('hidden=""');

    const historyStart = html.indexOf('id="nav-history"');
    const historyEnd = html.indexOf('</button>', historyStart);
    const historyButton = html.slice(historyStart, historyEnd);
    expect(historyStart).toBeGreaterThanOrEqual(0);
    expect(historyButton).not.toContain('hidden=""');
  });

  it('renders no Report Card tab in Advanced mode', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_ON });
    const html = renderMarkup();

    expect(html).not.toContain('data-mode="reportcard"');
    for (const mode of ['analyze', 'history', 'dir', 'live', 'console', 'recent', 'guide', 'ringout']) {
      const marker = `data-mode="${mode}"`;
      const start = html.indexOf(marker);
      const end = html.indexOf('</button>', start);
      const button = html.slice(start, end);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(button).not.toContain('hidden=""');
    }
  });

  // #1520: the non-hedgehog workspace gate.
  describe('feature-flag gate (#1520)', () => {
    it('Advanced settings + all-off flags hide Directory/Session/Console/Build Guide/Ring Out; Analyze/History/Recent stay visible', () => {
      useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_OFF });
      const html = renderMarkup();

      for (const mode of ['record', 'dir', 'live', 'console', 'guide', 'ringout']) {
        const marker = `data-mode="${mode}"`;
        const start = html.indexOf(marker);
        const end = html.indexOf('</button>', start);
        expect(html.slice(start, end)).toContain('hidden=""');
      }
      for (const mode of ['analyze', 'history', 'recent']) {
        const marker = `data-mode="${mode}"`;
        const start = html.indexOf(marker);
        const end = html.indexOf('</button>', start);
        expect(html.slice(start, end)).not.toContain('hidden=""');
      }
    });

    it('flipping console on un-hides only Console', () => {
      useSettingsStore.setState({
        settings: settings(),
        featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console' }),
      });
      const html = renderMarkup();

      const consoleStart = html.indexOf('data-mode="console"');
      const consoleEnd = html.indexOf('</button>', consoleStart);
      expect(html.slice(consoleStart, consoleEnd)).not.toContain('hidden=""');

      // Session ('live') is default-on since ADR-0173, so it stays visible too.
      const liveStart = html.indexOf('data-mode="live"');
      expect(html.slice(liveStart, html.indexOf('</button>', liveStart))).not.toContain('hidden=""');
      for (const mode of ['dir', 'guide', 'ringout']) {
        const marker = `data-mode="${mode}"`;
        const start = html.indexOf(marker);
        const end = html.indexOf('</button>', start);
        expect(html.slice(start, end)).toContain('hidden=""');
      }
    });

    it('Simple settings with flags off show the same hidden set as before (only analyze and history visible)', () => {
      useSettingsStore.setState({
        settings: settings({ advancedFeaturesEnabled: false }),
        featureFlags: ALL_FEATURE_FLAGS_OFF,
      });
      const html = renderMarkup();

      for (const mode of ['record', 'dir', 'live', 'console', 'guide', 'ringout']) {
        const marker = `data-mode="${mode}"`;
        const start = html.indexOf(marker);
        const end = html.indexOf('</button>', start);
        expect(html.slice(start, end)).toContain('hidden=""');
      }
      for (const mode of ['analyze', 'history']) {
        const marker = `data-mode="${mode}"`;
        const start = html.indexOf(marker);
        const end = html.indexOf('</button>', start);
        expect(html.slice(start, end)).not.toContain('hidden=""');
      }
    });
  });
});

describe('ModeTabs Listen live wiring (#1485)', () => {
  const NO_ROOM_MIC = '';
  const ROOM_MIC = 'MOTU M2';

  const modeTabsSource = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'ModeTabs.tsx'), 'utf8');

  it('routes the Analyze tab through enterAnalyzeFromTab()', () => {
    expect(modeTabsSource).toContain('enterAnalyzeFromTab()');
    expect(modeTabsSource).not.toContain('useAnalyzeEntryStore');
  });

  // handleClick carries a justified /* c8 ignore */ (no jsdom in this harness),
  // so these text guards plus the behavioral matrix below are the unit tier's
  // only hold on the wiring; tests/e2e/analyze-listen-live.spec.ts is the
  // end-to-end gate.
  it('never reintroduces lineCheckCalibration into the tab wiring', () => {
    expect(modeTabsSource).not.toContain('lineCheckCalibration');
  });

  it('never reintroduces the feature-tier gate shouldOfferListenLive', () => {
    expect(modeTabsSource).not.toContain('shouldOfferListenLive');
  });

  it('can no longer reach the file chooser directly from the tab click', () => {
    expect(modeTabsSource).not.toContain('chooseAndAnalyzeFile');
  });

  // #1646: the Analyze tab always lands on the live-EQ view — the room mic
  // when one is configured, the system default input when not. There is no
  // dialog fork any more, so a tab click can never land on File or Settings.
  async function analyzeTabTarget(roomMic: string): Promise<'live-eq'> {
    const decision = resolveModeSwitch('analyze', 'reportcard');
    expect(decision).toEqual({ type: 'analyzeEntry' });

    const startSecondaryMeasurement = vi.fn(async () => {});
    const chooseAndAnalyzeFile = vi.fn(async () => {});
    const deps: AnalyzeEntryDeps = {
      chooseAndAnalyzeFile,
      getSecondaryDeviceName: () => roomMic,
      getCadence: () => ({ windowSecs: 3, meterIntervalMs: 100 }),
      startSecondaryMeasurement,
      stopSecondaryMeasurement: vi.fn(async () => {}),
      analyzeFilePath: vi.fn(async () => {}),
      getSecondaryInputCount: () => 1,
      getPersistedSecondaryDeviceName: () => '',
      adoptSecondaryDeviceName: vi.fn(),
      stopRecording: vi.fn(async () => {}),
      getBoardDevice: () => '',
      getBoardMeasurementChannel: () => null,
      isBoardCapturing: () => false,
      startBoardCapture: vi.fn(async () => {}),
      stopBoardCapture: vi.fn(async () => {}),
    };
    const store = createAnalyzeEntryStore(deps);
    await store.getState().enterAnalyze();

    expect(chooseAndAnalyzeFile).not.toHaveBeenCalled();
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(store.getState().listening).toBe(true);
    return 'live-eq';
  }

  const MATRIX: ReadonlyArray<{ advanced: boolean; roomMic: string }> = [
    { advanced: false, roomMic: NO_ROOM_MIC },
    { advanced: false, roomMic: ROOM_MIC },
    { advanced: true, roomMic: NO_ROOM_MIC },
    { advanced: true, roomMic: ROOM_MIC },
  ];

  // Proves neither the tier nor the room mic changes the outcome (#1646):
  // resolveModeSwitch/enterAnalyze take no settings argument at all.
  it.each(MATRIX)(
    'Advanced=$advanced roomMic="$roomMic" -> live-eq',
    async ({ roomMic }) => {
      expect(await analyzeTabTarget(roomMic)).toBe('live-eq');
    },
  );

  it('Simple mode reaches the live-EQ view in one click when a room mic is configured (AC1)', async () => {
    expect(await analyzeTabTarget(ROOM_MIC)).toBe('live-eq');
  });
});

describe('Mixer tab', () => {
  function mixerButton(html: string): string {
    const start = html.indexOf('data-mode="mixer"');
    return html.slice(start, html.indexOf('</button>', start));
  }

  it('sits directly after Console and carries a NEW badge', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_ON });
    const html = renderMarkup();
    const order = ['console', 'mixer', 'recent'].map((m) => html.indexOf(`data-mode="${m}"`));
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(mixerButton(html)).toContain('<span class="tab-new">NEW</span>');
    expect(mixerButton(html)).toContain('Mixer');
    expect(mixerButton(html)).not.toContain('hidden=""');
  });

  it('is hidden with no SOUND_BUDDY_FEATURES even with the Mixer tab setting on (default build)', () => {
    useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_OFF });
    expect(mixerButton(renderMarkup())).toContain('hidden=""');
  });

  it('is visible with the mixer flag on and the setting on or absent', () => {
    const mixerOn = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' });
    useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }), featureFlags: mixerOn });
    expect(mixerButton(renderMarkup())).not.toContain('hidden=""');
    useSettingsStore.setState({ settings: settings(), featureFlags: mixerOn });
    expect(mixerButton(renderMarkup())).not.toContain('hidden=""');
  });

  it('is hidden when the Mixer tab setting is off, even with console,mixer on (#1843)', () => {
    useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }), featureFlags: ALL_FEATURE_FLAGS_OFF });
    expect(mixerButton(renderMarkup())).toContain('hidden=""');
    useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }), featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,mixer' }) });
    expect(mixerButton(renderMarkup())).toContain('hidden=""');
  });

  it('keeps the Console tab hidden without the console flag while Mixer is visible (#1843)', () => {
    useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }), featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }) });
    const html = renderMarkup();
    const start = html.indexOf('data-mode="console"');
    expect(html.slice(start, html.indexOf('</button>', start))).toContain('hidden=""');
    expect(mixerButton(html)).not.toContain('hidden=""');
  });

  it('is hidden in Simple mode even with both flags on and the setting on', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, mixerTabEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_ON });
    expect(mixerButton(renderMarkup())).toContain('hidden=""');
  });
});

describe('Record tab', () => {
  const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });

  function recordButton(html: string): string {
    const start = html.lastIndexOf('<button', html.indexOf('data-mode="record"'));
    return html.slice(start, html.indexOf('</button>', start));
  }

  it('sits second, right after Analyze and before History', () => {
    const html = renderMarkup();
    const order = ['analyze', 'record', 'history'].map((m) => html.indexOf(`data-mode="${m}"`));
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(html.indexOf('data-mode="record"')).toBeLessThan(html.indexOf('data-mode="dir"'));
  });

  it('carries the record circle icon and no Pro lock (Free hides the tab by CSS instead)', () => {
    const button = recordButton(renderMarkup());
    expect(button).toContain(iconSvg('circle', 16));
    expect(button).not.toContain('tab-lock');
  });

  it('is hidden by default with the record flag off and no take running', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_ON_EXCEPT_RECORD });
    expect(recordButton(renderMarkup())).toContain('hidden=""');
  });

  it('shows with the record flag on in Advanced and Simple mode', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: RECORD_ON });
    expect(recordButton(renderMarkup())).not.toContain('hidden=""');
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }), featureFlags: RECORD_ON });
    expect(recordButton(renderMarkup())).not.toContain('hidden=""');
  });

  it('stays visible with the flag off while a take is running, so Stop is reachable', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_OFF });
    for (const phase of ['starting', 'recording', 'stopping'] as const) {
      useRecordTakeStore.setState({ phase });
      expect(recordButton(renderMarkup())).not.toContain('hidden=""');
    }
  });

  it('marks itself active while on the Record workspace', () => {
    useLiveCaptureStore.setState({ appMode: 'record' });
    expect(recordButton(renderMarkup())).toContain('class="mode-tab active"');
  });

  describe('rolling indicator (decision F)', () => {
    it('carries data-recording, the dot, and a recording name while a take is not idle', () => {
      useSettingsStore.setState({ settings: settings(), featureFlags: RECORD_ON });
      for (const phase of ['starting', 'recording', 'stopping'] as const) {
        useRecordTakeStore.setState({ phase });
        const button = recordButton(renderMarkup());
        expect(button).toContain('data-recording="true"');
        expect(button).toContain('<span class="tab-rec-dot" aria-hidden="true"></span>');
        expect(button).toContain(`aria-label="${RECORD_TAB_RECORDING_LABEL}"`);
      }
    });

    it('shows from every tab, not only on Record', () => {
      useSettingsStore.setState({ settings: settings(), featureFlags: RECORD_ON });
      useRecordTakeStore.setState({ phase: 'recording' });
      for (const appMode of ['analyze', 'recent', 'live'] as const) {
        useLiveCaptureStore.setState({ appMode });
        expect(recordButton(renderMarkup())).toContain('data-recording="true"');
      }
    });

    it('is absent while idle', () => {
      useSettingsStore.setState({ settings: settings(), featureFlags: RECORD_ON });
      const button = recordButton(renderMarkup());
      expect(button).not.toContain('data-recording');
      expect(button).not.toContain('tab-rec-dot');
      expect(button).not.toContain('aria-label');
    });

    it('never marks any other tab', () => {
      useSettingsStore.setState({ settings: settings(), featureFlags: ALL_FEATURE_FLAGS_ON });
      useRecordTakeStore.setState({ phase: 'recording' });
      const html = renderMarkup();
      expect(html.match(/data-recording=/g)).toHaveLength(1);
      expect(html.match(/tab-rec-dot/g)).toHaveLength(1);
    });

    it('names the tab without any dash', () => {
      expect(RECORD_TAB_RECORDING_LABEL).not.toMatch(/[-\u2013\u2014]/);
    });
  });
});

describe('Soundcheck tab (ADR-0176)', () => {
  const soundcheckOn = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'virtualSoundcheck' });
  function soundcheckButton(html: string): string {
    const at = html.indexOf(`data-mode="${SOUNDCHECK_MODE_ID}"`);
    return at < 0 ? '' : html.slice(at, html.indexOf('</button>', at));
  }

  it('is hidden with the default flags and with every flag off', () => {
    for (const featureFlags of [DEFAULT_FEATURE_FLAGS, ALL_FEATURE_FLAGS_OFF]) {
      useSettingsStore.setState({ settings: settings(), featureFlags });
      expect(soundcheckButton(renderMarkup())).toContain('hidden=""');
    }
  });

  it('sits after Mixer with its label and icon once the flag is on', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: soundcheckOn });
    const html = renderMarkup();
    const order = ['mixer', SOUNDCHECK_MODE_ID, 'recent'].map((m) => html.indexOf(`data-mode="${m}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(soundcheckButton(html)).not.toContain('hidden=""');
    expect(soundcheckButton(html)).toContain('<svg');
    expect(soundcheckButton(html).endsWith(SOUNDCHECK_TAB_LABEL)).toBe(true);
  });

  it('stays hidden in Simple mode, even with the flag on', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }), featureFlags: soundcheckOn });
    expect(soundcheckButton(renderMarkup())).toContain('hidden=""');
  });

  it('is the active tab in its own mode', () => {
    useSettingsStore.setState({ settings: settings(), featureFlags: soundcheckOn });
    useLiveCaptureStore.setState({ appMode: SOUNDCHECK_MODE_ID });
    expect(renderMarkup()).toContain(`class="mode-tab active" data-mode="${SOUNDCHECK_MODE_ID}"`);
  });
});
