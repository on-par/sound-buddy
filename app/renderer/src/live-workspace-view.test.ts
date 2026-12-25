// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  stripViewAt,
  livePanelView,
  lapFocusView,
  lapObservationContext,
  currentEqPaneChannels,
  liveWorkspaceToolbarHTML,
  liveSetupStepsView,
  liveSetupStepsHTML,
  addTrackDisabled,
  dawShellHTML,
  dawTrackHeaderHTML,
  dawShellPatchView,
  dawTrackRows,
  dawTrackListEntries,
  dawStatusLineView,
  liveAdjustmentsPanelHTML,
  statsRowView,
  liveStatsRowView,
  eqPaneLevelTilesView,
  selectedEqPaneLevelTilesView,
  boardRunning,
  captureConfigLocked,
  monitorRestartAllowed,
  liveWorkspaceViewState,
  dawTrackLevelPatchView,
  patchTrackHeadLevels,
  createTrackNodeCache,
  eqPaneTickPatchEnabled,
  type LiveWorkspaceViewState,
  type TrackHeadLevelShellLike,
  type QuerySelectorLike,
} from './live-workspace-view';
import { sessionTabSessionPickerView } from './session-tab-session-picker';
import { levelPercent, type LiveDevice, type StripConfig, type ChannelGroup, type LiveEvent, type LiveMeterChannel } from './live-capture-panel';
import type { AppSettings } from '../../electron/ipc/api';
import { dawTimelineX, dawRulerTicks, dawLaneGridlines, DAW_TIMELINE_SPAN_SECS, DAW_TIMELINE_ORIGIN_PX, DAW_TIMELINE_PX_PER_SECOND } from './daw-shell-runtime';
import { createTimelineScale } from './timeline-scale';
import { createTimelineTempo } from './timeline-bpm';
import { timelineRulerLabels } from './timeline-ruler-labels';
import type { SessionTabWaveformClip, SessionTabWaveformView } from './session-tab-waveforms';
import { sessionTabPlaybackView } from './session-tab-playback';
import { LOOP_BRACE_CLASS, LOOP_HANDLE_START_CLASS, LOOP_HANDLE_END_CLASS } from './loopBrace.render';
import { timelineBpmControlView, TIMELINE_BPM_REJECTED_MESSAGE } from './timeline-bpm-control';
import { TIMELINE_OVERVIEW_MIN_DURATION_SECS } from './timeline-overview';
import { formatRulerElapsed } from './timeline-ruler-labels';
import { createTimelineZoomModel, applyTimelineZoom, timelineZoomControlsView, TIMELINE_ZOOM_BUTTON_IDS } from './timeline-zoom-controls';
import { applyTimelineFollowEvent, createTimelineFollowModel, timelineFollowView, TIMELINE_FOLLOW_BUTTON_ID } from './timeline-follow-scroll';

// The pure helper classic-scripts the view module reads off `window` — real
// modules (not hand-rolled stubs), same convention as
// liveCaptureStore.test.ts / arm-state.test.ts.
const armState = require('../arm-state.js');
const groupState = require('../group-state.js');
const rigReconcile = require('../rig-reconcile.js');
const trackWorkspace = require('../track-workspace.js');
const instrumentProfiles = require('../instrument-profiles.js');
const liveSetupState = require('../live-setup-state.js');
const liveAdjustmentsState = require('../live-adjustments-state.js');
const dawWorkspaceState = require('../daw-workspace-state.js');
const dawPlayheadState = require('../daw-playhead-state.js');
const dawWaveformState = require('../daw-waveform-state.js');
const grading = require('../grading.js');

function countClassToken(html: string, token: string): number {
  return html.match(new RegExp(`<div class="[^"]*\\b${token}\\b`, 'g'))?.length ?? 0;
}

const DEVICES: LiveDevice[] = [
  { index: 0, name: 'Scarlett 18i20', channels: 8, default_sr: 48000 },
  { index: 1, name: 'Built-in Microphone', channels: 2, default_sr: 44100 },
];

const CONFIG: StripConfig[] = [
  { kind: 'mono', a: 0, b: 1, armed: true },
  { kind: 'mono', a: 1, b: 2, armed: false },
];

const GROUPS: ChannelGroup[] = [{ name: 'Drums', members: [0], collapsed: true }];

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    idealProfile: '', customIdealProfiles: [], storageDir: '', rigs: [], activeRigId: null,
    usageSignalEnabled: false, channelLabels: {}, channelGroups: {}, inputInstrumentProfiles: {},
    crashReportingEnabled: false, liveAdjustmentsEnabled: false, vocalAutoEqEnabled: false, vocalAutoEqConsoleWriteEnabled: false, virtualSoundcheckApplyEnabled: false, vocalProfiles: [], advancedFeaturesEnabled: true, lineCheckCalibrationEnabled: false, shareChurchName: '', weeklyReminderEnabled: false,
    weeklyReminderServiceDay: 0, liveEqPaneWidth: 360,
    measurementDeviceName: '', gradingProfile: 'casual', gradingRubric: {}, consoleNetworkConsentGranted: false,
    soundcheckBuses: [],
    splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', mixerTabEnabled: true, multitrackRecordEnabled: false, featureFlagOverrides: {}, recordRigs: [], recordTracks: { tracks: [], rigId: null }, lastAppMode: '',
    ...overrides,
  };
}

const TICK_CHANNELS: LiveMeterChannel[] = [
  { name: 'Vocals', rms: -18, peak: -6, clipping: false, centroid: 2400,
    bands: { sub_bass: -58, bass: -30, low_mid: -24, mid: -12, high_mid: -20, presence: -28, brilliance: -80 } },
  { name: 'Band', rms: -22, peak: -9, clipping: false, centroid: 300,
    bands: { sub_bass: -20, bass: -10, low_mid: -26, mid: -30, high_mid: -34, presence: -40, brilliance: -50 } },
];

function makeState(overrides: Partial<LiveWorkspaceViewState> = {}): LiveWorkspaceViewState {
  return {
    channelConfig: CONFIG,
    channelGroups: GROUPS,
    devices: DEVICES,
    selectedDevice: '',
    isCapturing: false,
    liveMode: 'monitor',
    appMode: 'live',
    selectedChannel: null,
    measurementSource: null,
    focusedInputIndex: null,
    mutedChannels: {},
    soloedChannels: {},
    lastTick: null,
    lastLiveChannels: null,
    liveWindows: [],
    settings: settings(),
    lapCoaching: null,
    mainsHumWarnings: {},
    playheadElapsedMs: 0,
    ...overrides,
    sessionPicker: overrides.sessionPicker ?? null,
    sessionWaveforms: overrides.sessionWaveforms ?? null,
    sessionPlayback: overrides.sessionPlayback ?? null,
    capturePhase: overrides.capturePhase ?? 'idle',
    sessionRoutingDrawerOpen: overrides.sessionRoutingDrawerOpen ?? false,
    timelineBpm: overrides.timelineBpm ?? null,
    timelineZoom: overrides.timelineZoom ?? null,
    timelineFollow: overrides.timelineFollow ?? null,
    channelPickerIndex: overrides.channelPickerIndex ?? null,
    consoleNaming: overrides.consoleNaming ?? null,
  };
}

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    trackWorkspace, groupState, armState, rigReconcile, instrumentProfiles,
    liveSetupState, liveAdjustmentsState, dawWorkspaceState, dawPlayheadState,
    dawWaveformState, grading,
  };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('boardRunning (#847)', () => {
  it('returns true when isCapturing is true and demoting false', () => {
    expect(boardRunning({ isCapturing: true, demoting: false })).toBe(true);
  });

  it('returns true when isCapturing is false and demoting true (holds the board live across the stop IPC)', () => {
    expect(boardRunning({ isCapturing: false, demoting: true })).toBe(true);
  });

  it('returns false when both are false', () => {
    expect(boardRunning({ isCapturing: false, demoting: false })).toBe(false);
  });
});

describe('Session take clips (#1072)', () => {
  const sessionWaveforms: SessionTabWaveformView = {
    generating: false,
    clips: [{ trackIndex: 3, stripIndex: 1, leftPx: dawTimelineX(0), widthPx: 16, pxPerSecond: DAW_TIMELINE_PX_PER_SECOND, pairs: [], bucketsPerSecond: 2 }],
  };

  it('threads the discrete view into one mapped lane and fingerprints its geometry', () => {
    const state = makeState({ sessionWaveforms });
    const rows = dawTrackRows(state);
    const html = dawShellHTML(state);

    expect(rows[0].takeClip).toBeNull();
    expect(rows[1].takeClip).toEqual(sessionWaveforms.clips[0]);
    expect((html.match(/data-session-track-index/g) ?? [])).toHaveLength(1);
    expect(html.indexOf('data-session-track-index="3"')).toBeGreaterThan(html.indexOf('daw-channel-lane" data-ch="1"'));
    expect(html).toContain(`style="left:${dawTimelineX(0)}px;width:16px"`);
    expect(dawShellPatchView(state).laneSignature).toContain(`${dawTimelineX(0)}\u000116`);
  });

  it('shows only the generation hint while a loaded session is generating', () => {
    const html = dawShellHTML(makeState({ sessionWaveforms: { generating: true, clips: [] } }));
    expect(html).toContain('Generating waveforms…');
    expect(html).not.toContain('daw-take-clip');
  });
});

describe('Session toolbar playback (#1073)', () => {
  it('includes the compact Session transport beside the session picker', () => {
    const html = dawShellHTML(makeState({
      sessionPlayback: sessionTabPlaybackView({ tracks: [{ kind: 'mono' }] }, false, true),
    }));

    expect(html).toContain('id="daw-session-play"');
    expect(html).toContain('id="daw-session-stop"');
    expect(html).toContain('id="daw-session-loop"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('id="daw-session-return"');
    expect(html).toContain('daw-session-playback-btn');
  });

  it('keeps default callers free of Session playback markup', () => {
    expect(liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings()).sessionPlayback).toBeNull();
    expect(dawShellHTML(makeState())).not.toContain('daw-session-playback-btn');
  });
});

describe('Session routing drawer shell (#1089)', () => {
  it('places supplied routing content after the drawer heading', () => {
    const html = dawShellHTML(makeState({ sessionRoutingDrawerOpen: true }), '<div id="routing-controls">Controls</div>');

    const sectionStart = html.indexOf('<section class="daw-session-routing-drawer"');
    const heading = html.indexOf('<h2 class="daw-session-routing-title">Routing</h2>');
    const controls = html.indexOf('<div id="routing-controls">Controls</div>');
    const sectionEnd = html.indexOf('</section>', sectionStart);
    expect(sectionStart).toBeLessThan(heading);
    expect(heading).toBeLessThan(controls);
    expect(controls).toBeLessThan(sectionEnd);
  });

  it('renders an expanded Routing toggle and visible drawer after the arrangement and status line', () => {
    const html = dawShellHTML(makeState({ sessionRoutingDrawerOpen: true }));

    expect(html).toContain('id="daw-session-routing-toggle"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="daw-session-routing-drawer"');
    expect(html).toContain('<section class="daw-session-routing-drawer" id="daw-session-routing-drawer" aria-label="Routing">');
    expect(html).not.toContain('daw-session-routing-drawer" id="daw-session-routing-drawer" aria-label="Routing" hidden');
    expect(html.indexOf('<div class="daw-arrangement">')).toBeLessThan(html.indexOf('<section class="daw-session-routing-drawer"'));
    expect(html.indexOf('<div class="daw-status-line">')).toBeLessThan(html.indexOf('<section class="daw-session-routing-drawer"'));
  });

  it('keeps the Routing drawer collapsed for default callers', () => {
    const html = dawShellHTML(makeState());

    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<section class="daw-session-routing-drawer" id="daw-session-routing-drawer" aria-label="Routing" hidden>');
  });
});

describe('Session BPM control (#1276)', () => {
  it('renders the default 120 BPM control inside the transport row', () => {
    const html = dawShellHTML(makeState());

    expect(html).toContain('id="daw-session-bpm"');
    expect(html).toContain('value="120"');
    const bpmIndex = html.indexOf('id="daw-session-bpm"');
    expect(bpmIndex).toBeGreaterThan(html.indexOf('daw-transport-time'));
    expect(bpmIndex).toBeLessThan(html.indexOf('live-meters-toolbar'));
  });

  it("sources the ruler's bars/beats labels from the supplied BPM control tempo", () => {
    const html240 = dawShellHTML(makeState({ timelineBpm: timelineBpmControlView(createTimelineTempo(240)) }));
    expect(html240).toContain('value="240"');
    expect(html240).toContain('>11.1<');

    const htmlDefault = dawShellHTML(makeState());
    expect(htmlDefault).toContain('>6.1<');
  });

  it('shows invalid feedback from the supplied control view', () => {
    const html = dawShellHTML(makeState({
      timelineBpm: timelineBpmControlView(createTimelineTempo(), TIMELINE_BPM_REJECTED_MESSAGE),
    }));

    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain(TIMELINE_BPM_REJECTED_MESSAGE);
  });

  it('leaves default callers with no BPM control', () => {
    expect(liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings()).timelineBpm).toBeNull();
  });
});

describe('Session zoom/fit controls (#1284)', () => {
  it('renders the compact five-button cluster and range readout inside the transport row', () => {
    const html = dawShellHTML(makeState());

    expect(html).toContain('class="daw-transport-zoom daw-transport-group"');
    for (const id of Object.values(TIMELINE_ZOOM_BUTTON_IDS)) expect(html).toContain(`id="${id}"`);
    const zoomIndex = html.indexOf('class="daw-transport-zoom daw-transport-group"');
    expect(zoomIndex).toBeGreaterThan(html.indexOf('daw-transport-time'));
    expect(zoomIndex).toBeLessThan(html.indexOf('live-meters-toolbar'));
  });

  it("renders the supplied zoom view's rangeLabel when one is passed via liveWorkspaceViewState", () => {
    const model = applyTimelineZoom(createTimelineZoomModel(180), 'zoom-in', { durationSecs: 180, playheadSecs: 0, selection: null });
    const view = timelineZoomControlsView(model, { durationSecs: 180, playheadSecs: 0, selection: null });
    const html = dawShellHTML(makeState({ timelineZoom: view }));

    expect(html).toContain(view.rangeLabel);
  });

  it('falls back to a full-range cluster when no zoom view is supplied', () => {
    expect(liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings()).timelineZoom).toBeNull();
    const html = dawShellHTML(makeState());
    expect(html).toContain('0:00 - 0:01');
  });
});

describe('Session follow-scroll toggle (#1286)', () => {
  it('emits the toggle pressed inside the transport row, after the zoom cluster, when a paused view is supplied', () => {
    const view = timelineFollowView(applyTimelineFollowEvent(createTimelineFollowModel(), 'manual-scroll'));
    const html = dawShellHTML(makeState({ timelineFollow: view }));

    expect(html).toContain(`id="${TIMELINE_FOLLOW_BUTTON_ID}"`);
    expect(html).toContain('aria-pressed="false"');
    const followIndex = html.indexOf(`id="${TIMELINE_FOLLOW_BUTTON_ID}"`);
    expect(followIndex).toBeGreaterThan(html.indexOf('class="daw-transport-zoom daw-transport-group"'));
    expect(followIndex).toBeLessThan(html.indexOf('live-meters-toolbar'));
  });

  it('falls back to the default following toggle (aria-pressed="true") when no follow view is supplied', () => {
    expect(liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings()).timelineFollow).toBeNull();
    const html = dawShellHTML(makeState());
    expect(html).toContain(`id="${TIMELINE_FOLLOW_BUTTON_ID}" aria-pressed="true"`);
  });
});

describe('Track channel picker open index (#1404)', () => {
  it('defaults to every picker closed when no open index is supplied', () => {
    expect(liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings()).channelPickerIndex).toBeNull();
  });
});

describe('stripViewAt', () => {
  it('marks the strip selected when its index is the selectedChannel', () => {
    const view = stripViewAt(makeState({ selectedChannel: 1 }), 1, TICK_CHANNELS[1]);
    expect(view.selected).toBe(true);
    expect(stripViewAt(makeState({ selectedChannel: 1 }), 0, TICK_CHANNELS[0]).selected).toBe(false);
  });

  it('resolves the display name from the strip label, then the device channel, then "Ch N"', () => {
    const labelled = stripViewAt(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Kick' }] }), 0, TICK_CHANNELS[0]);
    expect(labelled.displayName).toBe('Kick');
    expect(stripViewAt(makeState(), 0, TICK_CHANNELS[0]).displayName).toBe('Vocals');
    expect(stripViewAt(makeState(), 2, {} as LiveMeterChannel).displayName).toBe('Ch 3');
  });

  it('resolves the group index and collapse state', () => {
    const view = stripViewAt(makeState(), 0, TICK_CHANNELS[0]);
    expect(view.groupIndex).toBe(0);
    expect(view.groupCollapsed).toBe(true);
    expect(stripViewAt(makeState(), 1, TICK_CHANNELS[1]).groupIndex).toBe(-1);
    expect(stripViewAt(makeState(), 1, TICK_CHANNELS[1]).groupCollapsed).toBe(false);
  });

  it('reads armed from the strip (default-armed unless explicitly false)', () => {
    expect(stripViewAt(makeState(), 0, TICK_CHANNELS[0]).armed).toBe(true);
    expect(stripViewAt(makeState(), 1, TICK_CHANNELS[1]).armed).toBe(false);
  });

  it('leaves profile derivation to the selected-channel inspector', () => {
    const view = stripViewAt(makeState(), 0, TICK_CHANNELS[0]);
    expect(view).not.toHaveProperty('instrumentProfileId');
    expect(view).not.toHaveProperty('instrumentAuto');
  });
});

describe('livePanelView', () => {
  it('maps device channels, live running, and groups', () => {
    const view = livePanelView(makeState({ selectedDevice: '0', isCapturing: true }));
    expect(view.deviceChannels).toBe(8);
    expect(view.liveRunning).toBe(true);
    expect(view.groups).toBe(GROUPS);
  });

  it('threads liveMode through — the per-strip arm stamp derives from it (#711)', () => {
    expect(livePanelView(makeState({ liveMode: 'record' })).liveMode).toBe('record');
    expect(livePanelView(makeState({ liveMode: 'monitor' })).liveMode).toBe('monitor');
  });

  it('falls back to the default-device channel count', () => {
    expect(livePanelView(makeState()).deviceChannels).toBe(8);
  });
});

describe('lapFocusView', () => {
  it('reports the focused index and every input with its resolved name/profile', () => {
    const view = lapFocusView(makeState({
      focusedInputIndex: 1,
      lastLiveChannels: TICK_CHANNELS,
      channelConfig: [{ ...CONFIG[0], label: 'Kick' }],
    }));
    expect(view.focusedIndex).toBe(1);
    expect(view.inputs).toEqual([
      { index: 0, name: 'Kick', profile: expect.objectContaining({ id: 'kick', label: 'Kick drum' }) },
    ]);
  });
});

describe('lapObservationContext', () => {
  it('resolves the source, focus, label, and validity from state (#614)', () => {
    const ctx = lapObservationContext(makeState({ measurementSource: 1, focusedInputIndex: 0 })) as {
      measurementSource: number;
      focusIndex: number | null;
      label: string | null;
      mixValid: boolean;
      inputValid: boolean;
      clipping: boolean;
    };
    expect(ctx.measurementSource).toBe(1);
    expect(ctx.focusIndex).toBe(0);
    expect(ctx.label).toBe('Track 2');
    expect(ctx.mixValid).toBe(false);
    expect(ctx.inputValid).toBe(false);
    expect(ctx.clipping).toBe(false);
  });

  it('uses channel 0 for a null measurement source and names the strip label', () => {
    const ctx = lapObservationContext(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Kick' }] })) as { label: string };
    expect(ctx.label).toBe('Kick');
  });
});

describe('currentEqPaneChannels', () => {
  it('returns the latest tick channels once any have arrived', () => {
    expect(currentEqPaneChannels(makeState({ lastLiveChannels: TICK_CHANNELS }))).toBe(TICK_CHANNELS);
  });

  it('falls back to all-idle placeholder channels before the first tick', () => {
    const channels = currentEqPaneChannels(makeState());
    expect(channels).toHaveLength(CONFIG.length);
    expect(channels.every((ch) => ch.idle === true)).toBe(true);
    expect(channels.every((ch) => ch.bands.sub_bass === -120)).toBe(true);
  });
});

describe('addTrackDisabled', () => {
  it('disables at the device channel cap', () => {
    const full: StripConfig[] = Array.from({ length: 8 }, (_, i) => ({ kind: 'mono', a: i, b: (i + 1) % 8, armed: true }));
    expect(addTrackDisabled(makeState({ channelConfig: full }))).toBe(true);
  });

  it('#1403: enables while monitoring — the tab is always-monitoring, so a capture running alone must not lock it', () => {
    expect(addTrackDisabled(makeState({ isCapturing: true, liveMode: 'monitor' }))).toBe(false);
  });

  it('disables while an active recording is running', () => {
    expect(addTrackDisabled(makeState({ isCapturing: true, liveMode: 'record' }))).toBe(true);
  });

  it('enables otherwise', () => {
    expect(addTrackDisabled(makeState())).toBe(false);
  });
});

describe('captureConfigLocked', () => {
  it('is false while monitoring', () => {
    expect(captureConfigLocked({ isCapturing: true, liveMode: 'monitor' })).toBe(false);
  });

  it('is true while an active recording is running', () => {
    expect(captureConfigLocked({ isCapturing: true, liveMode: 'record' })).toBe(true);
  });

  it('is true during the record→monitor demote window (#847)', () => {
    expect(captureConfigLocked({ isCapturing: false, liveMode: 'record', demoting: true })).toBe(true);
  });

  it('is false while idle', () => {
    expect(captureConfigLocked({ isCapturing: false, liveMode: 'monitor' })).toBe(false);
  });

  it('treats an omitted demoting as false', () => {
    expect(captureConfigLocked({ isCapturing: false, liveMode: 'record' })).toBe(false);
  });
});

describe('monitorRestartAllowed', () => {
  const base = { isCapturing: true, liveMode: 'monitor' as const, promoting: false, stopping: false, demoting: false };

  it('is true only for a plain running monitor session', () => {
    expect(monitorRestartAllowed(base)).toBe(true);
  });

  it('is false while recording', () => {
    expect(monitorRestartAllowed({ ...base, liveMode: 'record' })).toBe(false);
  });

  it('is false while promoting', () => {
    expect(monitorRestartAllowed({ ...base, promoting: true })).toBe(false);
  });

  it('is false while stopping', () => {
    expect(monitorRestartAllowed({ ...base, stopping: true })).toBe(false);
  });

  it('is false while demoting', () => {
    expect(monitorRestartAllowed({ ...base, demoting: true })).toBe(false);
  });

  it('is false while idle', () => {
    expect(monitorRestartAllowed({ ...base, isCapturing: false })).toBe(false);
  });
});

describe('#1942: Name from console', () => {
  it('shows no Name from console button without a connected console', () => {
    expect(liveWorkspaceToolbarHTML(makeState())).not.toContain('live-ws-name-from-console');
  });

  it('shows the button once a console is connected, disabled while the routing is read', () => {
    const ready = liveWorkspaceToolbarHTML(makeState({ consoleNaming: { status: 'ready', error: null } }));
    expect(ready).toMatch(/<button[^>]*id="live-ws-name-from-console"[^>]*>Name from console<\/button>/);
    expect(ready).not.toMatch(/id="live-ws-name-from-console"[^>]*disabled/);
    const loading = liveWorkspaceToolbarHTML(makeState({ consoleNaming: { status: 'loading', error: null } }));
    expect(loading).toMatch(/id="live-ws-name-from-console"[^>]*disabled/);
  });

  it('shows a failed routing read as an escaped status message', () => {
    const html = liveWorkspaceToolbarHTML(makeState({ consoleNaming: { status: 'error', error: 'Check <the> console' } }));
    expect(html).toContain('<span class="live-ws-console-error" role="status">Check &lt;the&gt; console</span>');
  });

  it('marks console-named track heads routed or assumed, and leaves typed names unmarked', () => {
    const base = { index: 0, name: 'Kick', armed: true, armDisabled: false, muted: false, soloed: false, monitorActive: true, levelPercent: 0, takeClip: null };
    const routed = dawTrackHeaderHTML({ ...base, consoleNamed: 'routed' });
    expect(routed).toMatch(/class="daw-track-head-console-mark"[^>]*title="Named from the console&#39;s routing"/);
    const assumed = dawTrackHeaderHTML({ ...base, consoleNamed: 'assumed' });
    expect(assumed).toContain('daw-track-head-console-mark assumed');
    expect(dawTrackHeaderHTML(base)).not.toContain('daw-track-head-console-mark');
  });

  it('carries the strip label source onto the track row', () => {
    const rows = dawTrackRows(makeState({ channelConfig: [{ kind: 'mono', a: 0, b: 1, label: 'Kick', labelFrom: 'console-assumed' }, { kind: 'mono', a: 1, b: 2, label: 'Typed' }] }));
    expect(rows[0].consoleNamed).toBe('assumed');
    expect(rows[1].consoleNamed).toBeUndefined();
  });
});

describe('liveWorkspaceToolbarHTML', () => {
  it('renders Add track, the cap count, and advanced controls once a track exists', () => {
    const html = liveWorkspaceToolbarHTML(makeState());
    expect(html).toContain('id="live-ws-add"');
    expect(html).toContain('id="live-ws-cap"');
    expect(html).toContain('2 / 8 used');
    expect(html).toContain('id="live-ws-arm-count"');
    expect(html).toContain('>1 / 2 armed</span>');
  });

  it('hides the advanced cluster at zero tracks (guided first use)', () => {
    const html = liveWorkspaceToolbarHTML(makeState({ channelConfig: [] }));
    expect(html).not.toContain('live-ws-arm-count');
    expect(html).not.toContain('live-ws-new-group');
    expect(html).toContain('0 / 8 used');
  });

  it('disables Add at the cap and New group while capturing', () => {
    const full: StripConfig[] = Array.from({ length: 8 }, (_, i) => ({ kind: 'mono', a: i, b: (i + 1) % 8, armed: true }));
    const html = liveWorkspaceToolbarHTML(makeState({ channelConfig: full, isCapturing: true }));
    expect(html).toMatch(/id="live-ws-add"[^>]*disabled/);
    expect(html).toMatch(/id="live-ws-new-group"[^>]*disabled/);
  });

  it('disables the arm cluster only while actually recording (#757)', () => {
    const recording = liveWorkspaceToolbarHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(recording).toMatch(/id="live-ws-arm-all"[^>]*disabled/);
    expect(recording).toMatch(/id="live-ws-disarm-all"[^>]*disabled/);
    const monitoring = liveWorkspaceToolbarHTML(makeState({ isCapturing: true, liveMode: 'monitor' }));
    expect(monitoring).not.toMatch(/id="live-ws-arm-all"[^>]*disabled/);
  });

  it('#1403: renders Add track enabled while monitoring and disabled while recording', () => {
    const monitoring = liveWorkspaceToolbarHTML(makeState({ isCapturing: true, liveMode: 'monitor' }));
    expect(monitoring).toContain('id="live-ws-add">');
    const recording = liveWorkspaceToolbarHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(recording).toMatch(/id="live-ws-add"[^>]*disabled/);
  });
});

describe('liveSetupStepsView / liveSetupStepsHTML', () => {
  it('marks device/track done and activates the first undone step', () => {
    const steps = liveSetupStepsView(makeState());
    expect(steps.map((s) => ({ key: s.key, done: s.done, active: s.active }))).toEqual([
      { key: 'device', done: true, active: false },
      { key: 'track', done: true, active: false },
      { key: 'start', done: false, active: true },
    ]);
  });

  it('labels the final step from liveMode', () => {
    expect(liveSetupStepsView(makeState())[2].label).toBe('Start monitoring');
    expect(liveSetupStepsView(makeState({ liveMode: 'record' }))[2].label).toBe('Start recording');
  });

  it('renders a done check icon, the active hint, and numbered steps', () => {
    const steps = liveSetupStepsView(makeState());
    const html = liveSetupStepsHTML(steps);
    expect(html).toContain('<li class="ls-step done');
    expect(html).toContain('<li class="ls-step active"');
    expect(html).toContain('svg');
    expect(html).toContain('Press the Session Record button when you’re ready.');
    expect(html).toContain('>3</span>');
  });
});


describe('dawShellHTML / dawShellPatchView', () => {
  it('composes the supplied session picker into the DAW toolbar', () => {
    const picker = sessionTabSessionPickerView(
      [{ sessionDir: '/recordings/sunday', name: 'Sunday AM', createdAt: '2026-08-17T10:00:00.000Z' }],
      '/recordings/sunday',
      { name: 'Sunday AM', tracks: [] },
      'Could not read session.json.',
    );
    const html = dawShellHTML(makeState({ sessionPicker: picker }));

    expect(html).toContain('daw-session-picker');
    expect(html).toContain('Sunday AM');
    expect(html).toContain('open session folder…');
    expect(html).toContain('Could not read session.json.');
  });

  it('leaves the picker null for existing view-state callers', () => {
    const state = liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings: {} } }, settings());
    expect(state.sessionPicker).toBeNull();
  });

  it('copies lc.mainsHum.warnings into mainsHumWarnings (#1392)', () => {
    const warnings = { 1: { channelIndex: 1, channelName: 'Bass DI', frequencyHz: 60 as const } };
    const state = liveWorkspaceViewState({ ...makeState(), demoting: false, mainsHum: { eligibility: {}, warnings } }, settings());
    expect(state.mainsHumWarnings).toBe(warnings);
  });

  it('AC1: renders the overview strip between the transport and the arrangement', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain('class="daw-overview"');
    expect(html).toMatch(/class="daw-overview-range" style="left:\d+%;width:\d+%"/);
    const overviewIndex = html.indexOf('daw-overview');
    expect(overviewIndex).toBeGreaterThan(html.indexOf('daw-transport'));
    expect(overviewIndex).toBeLessThan(html.indexOf('daw-arrangement'));
  });

  it('grows the overview total readout once recorded elapsed time passes the floor', () => {
    const defaultHtml = dawShellHTML(makeState());
    const longHtml = dawShellHTML(makeState({ playheadElapsedMs: (TIMELINE_OVERVIEW_MIN_DURATION_SECS + 500) * 1000 }));
    expect(longHtml).toContain(`class="daw-overview-total">${formatRulerElapsed(TIMELINE_OVERVIEW_MIN_DURATION_SECS + 500)}</span>`);
    expect(defaultHtml).toContain(`class="daw-overview-total">${formatRulerElapsed(TIMELINE_OVERVIEW_MIN_DURATION_SECS)}</span>`);
    expect(longHtml).not.toContain(`class="daw-overview-total">${formatRulerElapsed(TIMELINE_OVERVIEW_MIN_DURATION_SECS)}</span>`);
  });

  it('renders the loaded take duration label when a cached clip exceeds the floor', () => {
    const clip: SessionTabWaveformClip = {
      trackIndex: 0, stripIndex: 0, leftPx: 0,
      widthPx: (TIMELINE_OVERVIEW_MIN_DURATION_SECS + 200) * DAW_TIMELINE_PX_PER_SECOND,
      pxPerSecond: DAW_TIMELINE_PX_PER_SECOND, pairs: [], bucketsPerSecond: 2,
    };
    const sessionWaveforms: SessionTabWaveformView = { generating: false, clips: [clip] };
    const html = dawShellHTML(makeState({ sessionWaveforms }));
    expect(html).toContain(`class="daw-overview-total">${formatRulerElapsed(TIMELINE_OVERVIEW_MIN_DURATION_SECS + 200)}</span>`);
  });

  it('derives each header row state and RMS level from the shared snapshot', () => {
    const rows = dawTrackRows(makeState({
      mutedChannels: { 0: true }, soloedChannels: { 1: true },
      lastLiveChannels: TICK_CHANNELS,
    }));
    expect(rows).toMatchObject([
      { index: 0, armed: true, muted: true, soloed: false },
      { index: 1, armed: false, muted: false, soloed: true },
    ]);
    expect(rows[0].levelPercent).toBeCloseTo(levelPercent(TICK_CHANNELS[0].rms, false), 10);
    expect(rows[1].levelPercent).toBeCloseTo(levelPercent(TICK_CHANNELS[1].rms, false), 10);
  });

  it('uses a zero header level for missing or idle live channels', () => {
    expect(dawTrackRows(makeState())[0].levelPercent).toBe(0);
    expect(dawTrackRows(makeState({ lastLiveChannels: [{ ...TICK_CHANNELS[0], idle: true }] }))[0].levelPercent).toBe(0);
  });

  it('builds an accessible escaped track header with its initial inline level', () => {
    const html = dawTrackHeaderHTML({ index: 0, name: 'Kick &lt;3', armed: true, armDisabled: false, muted: false, soloed: true, monitorActive: true, levelPercent: 70, takeClip: null });
    expect(html).toMatch(/class="[^"]*\bdaw-track-head-arm\b[^"]*"/);
    expect(html).toContain('aria-label="Disarm track"');
    expect(html).toContain('title="Disarm track"');
    expect(html).not.toContain('>Arm</button>');
    expect(html).toMatch(/class="[^"]*\bdaw-track-head-mute\b[^"]*"/);
    expect(html).toContain('aria-label="Mute track"');
    expect(html).toMatch(/class="[^"]*\bdaw-track-head-mute\b[^"]*" aria-label="Mute track" aria-pressed="false"/);
    expect(html).toMatch(/class="[^"]*\bdaw-track-head-solo\b[^"]*"/);
    expect(html).toContain('aria-label="Unsolo track"');
    expect(html).toMatch(/class="[^"]*\bdaw-track-head-remove\b[^"]*"/);
    expect(html).toContain('aria-label="Remove track"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('style="width:70%"');
    expect(html).toContain('>Kick &lt;3</span>');
  });

  it('renders an overview-only head row with no per-channel setting controls (#849)', () => {
    const html = dawTrackHeaderHTML({ index: 0, name: 'Vox 1', armed: false, armDisabled: false, muted: false, soloed: false, monitorActive: true, levelPercent: 0, takeClip: null });
    expect(html).not.toContain('<select');
    expect(html).not.toContain('daw-track-head-def');
    expect(html).not.toContain('daw-track-head-input');
    expect(html).toContain('daw-track-head-index');
    expect(html).toContain('daw-track-head-name');
    expect(html).toContain('daw-track-head-arm');
    expect(html).toContain('daw-track-head-mute');
    expect(html).toContain('daw-track-head-solo');
    expect(html).toContain('daw-track-head-level');
    expect(html).toContain('daw-track-head-meta');
    expect(html).toContain('daw-track-head-remove');
  });

  it('disables only track-header Arm controls during an active recording (#1058)', () => {
    const armButton = (html: string) => html.match(/<button type="button" class="[^"]*\bdaw-track-head-arm\b[^"]*"[^>]*>/)?.[0];
    const recordingHTML = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    const recordingHeads = recordingHTML.slice(
      recordingHTML.indexOf('<div class="daw-track-heads'),
      recordingHTML.indexOf('<div class="daw-timeline">'),
    );
    expect(armButton(recordingHeads)).toContain('disabled');
    expect(armButton(recordingHeads)).toContain('title="Disarm track"');
    expect(recordingHeads.match(/class="[^"]*\bdaw-track-head-arm\b[^"]*"[^>]* disabled/g)).toHaveLength(CONFIG.length);
    expect(recordingHeads).not.toContain('<select');
    expect(armButton(dawShellHTML(makeState({ isCapturing: true, liveMode: 'monitor' })))).not.toContain('disabled');
    expect(armButton(dawShellHTML(makeState({ isCapturing: false, liveMode: 'record' })))).not.toContain('disabled');
  });

  it('keeps header markup byte-identical for equal rows', () => {
    const row = { index: 0, name: 'Kick', armed: true, armDisabled: false, muted: false, soloed: false, monitorActive: true, levelPercent: 0, takeClip: null };
    expect(dawTrackHeaderHTML(row)).toBe(dawTrackHeaderHTML(row));
  });

  it('renders a mains-hum warning badge in the meta slot when mainsHumHz is set (#1392)', () => {
    const html = dawTrackHeaderHTML({
      index: 0, name: 'Kick &lt;3', armed: true, armDisabled: false, muted: false, soloed: false,
      monitorActive: true, levelPercent: 0, takeClip: null, mainsHumHz: 60,
    });
    expect(html).toContain('class="daw-track-head-meta daw-track-head-meta-warn"');
    expect(html).toContain('role="status"');
    expect(html).toContain('>60 Hz hum</span>');
    expect(html).not.toContain('>Live</span>');
    const title = html.match(/daw-track-head-meta-warn"[^>]*title="([^"]*)"/)?.[1] ?? '';
    expect(title).toContain('Kick &lt;3');
    expect(title).toContain('60 Hz');
  });

  it('renders the unflagged meta span unchanged when mainsHumHz is absent', () => {
    const html = dawTrackHeaderHTML({
      index: 0, name: 'Kick', armed: true, armDisabled: false, muted: false, soloed: false,
      monitorActive: true, levelPercent: 0, takeClip: null,
    });
    expect(html).toContain('<span class="daw-track-head-meta">Live</span>');
    expect(html).not.toContain('daw-track-head-meta-warn');
  });

  it('renders controls once per track but never in the master header', () => {
    const html = dawShellHTML(makeState());
    expect(html.split('daw-track-head-arm').length - 1).toBe(CONFIG.length);
    const master = html.slice(html.indexOf('daw-master-head'));
    expect(master).not.toContain('daw-track-head-arm');
  });

  it('keeps no <select> anywhere in the track-head column (#849)', () => {
    const html = dawShellHTML(makeState());
    const headColumn = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(headColumn).not.toContain('<select');
  });

  it('every track head shows a channel badge, and only the open index also shows a picker (#1404, ADR-0133)', () => {
    const rows = dawTrackRows(makeState({ channelPickerIndex: 1 }));
    const htmls = rows.map((row) => dawTrackHeaderHTML(row));
    expect(htmls[0]).toContain('daw-track-head-channel-badge');
    expect(htmls[0]).not.toContain('daw-track-channel-picker');
    expect(htmls[0]).not.toContain('<select');
    expect(htmls[1]).toContain('daw-track-head-channel-badge');
    expect(htmls[1]).toContain('daw-track-channel-picker');
    expect(htmls[1]).toContain('<select');
  });

  it('renders the transport header, ruler, and mix lane', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain('daw-shell');
    expect(html).toContain('daw-transport');
    expect(html).toContain('daw-ruler');
    expect(html).toContain('daw-mix-lane');
    expect(html).toContain('daw-transport-time');
  });

  it('renders one playhead segment per timeline region while recording and none at the shell level (#1049)', () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html).toContain('<span class="daw-playhead daw-playhead-ruler" aria-hidden="true"></span>');
    expect(html).toContain('<span class="daw-playhead daw-playhead-lanes" aria-hidden="true"></span>');
    expect(html.split('class="daw-playhead').length - 1).toBe(2);
    expect(html).not.toContain('<div class="daw-playhead"></div>');
  });

  it("the ruler segment is the ruler row's last child, above every tick (#1049)", () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html.indexOf('daw-playhead-ruler')).toBeGreaterThan(html.lastIndexOf('class="daw-ruler-tick"'));
    expect(html.indexOf('daw-playhead-ruler')).toBeLessThan(html.indexOf('<div class="daw-lane-column">'));
  });

  it("the lane segment is the lane column's last child, above every lane (#1049)", () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html.indexOf('daw-playhead-lanes')).toBeGreaterThan(html.indexOf('daw-mix-lane'));
    expect(html.indexOf('daw-playhead-lanes')).toBeLessThan(html.indexOf('<div class="daw-status-line">'));
  });

  it('both segments render while recording with zero configured tracks (#1049)', () => {
    const html = dawShellHTML(makeState({ channelConfig: [], isCapturing: true, liveMode: 'record' }));
    expect(html).toContain('<span class="daw-playhead daw-playhead-ruler" aria-hidden="true"></span>');
    expect(html).toContain('<span class="daw-playhead daw-playhead-lanes" aria-hidden="true"></span>');
  });

  it('omits recording playhead and generated waveform canvases while monitoring (#1124)', () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'monitor' }));
    expect(html).toContain('daw-transport-state-monitoring');
    expect(html).not.toContain('daw-playhead');
    expect(html).not.toContain('daw-channel-waveform');
    expect(html).not.toContain('daw-mix-waveform');
    expect(html).toContain('daw-channel-lane');
    expect(html).toContain('daw-lane-grid');
  });

  it('keeps the recording playhead and waveform canvases while recording (#1124)', () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html).toContain('daw-transport-state-recording');
    expect(html).toContain('daw-playhead');
    expect(html).toContain('daw-channel-waveform');
    expect(html).toContain('daw-mix-waveform');
  });

  it('keeps a timeline playhead for recorded-session playback without live waveform canvases (#1124)', () => {
    const html = dawShellHTML(makeState({
      sessionPlayback: sessionTabPlaybackView({ tracks: [{ kind: 'mono' }] }, false, true),
    }));
    expect(html).toContain('daw-playhead');
    expect(html).not.toContain('daw-channel-waveform');
    expect(html).not.toContain('daw-mix-waveform');
  });

  it('maps one lane per channel config entry with an escaped name', () => {
    const html = dawShellHTML(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Kick <3' }], isCapturing: true, liveMode: 'record' }));
    expect(html).toContain('data-ch="0"');
    expect(html).toContain('>Kick &lt;3</span>');
    expect(html).toContain('daw-channel-waveform');
  });

  it('resolves lane names from the latest tick channels while the shell shows (#39)', () => {
    const html = dawShellHTML(makeState({ lastLiveChannels: TICK_CHANNELS }));
    expect(html).toContain('>Vocals</span>');
  });

  it('renders the empty-state row with no channels', () => {
    expect(dawShellHTML(makeState({ channelConfig: [] }))).toContain('Add your first track');
  });

  it('stamps the transport chip and capture-mode token from live state', () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html).toContain('daw-transport-state-recording');
    expect(html).toContain('data-capture-mode="recording"');
    expect(dawShellHTML(makeState({ isCapturing: true, liveMode: 'monitor' }))).toContain('daw-transport-state-monitoring');
    expect(dawShellHTML(makeState())).toContain('daw-transport-state-stopped');
  });

  it('renders ruler ticks from the shared timeline geometry (#1032)', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain('class="daw-ruler-tick"');
    expect(html).toContain(`style="left:${dawTimelineX(0)}px"`);
    expect(html).toContain(`style="left:${dawTimelineX(10)}px"`);
    const scale = createTimelineScale('default');
    expect(html).toContain(`style="left:${scale.timeToX(0)}px"`);
    expect(html).toContain(`style="left:${scale.timeToX(10)}px"`);
    const occurrences = html.split('class="daw-ruler-tick"').length - 1;
    expect(occurrences).toBe(dawRulerTicks(DAW_TIMELINE_SPAN_SECS).length);
    expect(html).toContain('<div class="daw-ruler">');
  });

  it('renders lane gridlines from the shared timeline geometry (#1033)', () => {
    const state = makeState();
    const html = dawShellHTML(state);
    expect(html).toContain('class="daw-lane-grid"');
    expect(html).toContain('class="daw-gridline major"');
    expect(html).toContain(`<span class="daw-gridline" style="left:${dawTimelineX(5)}px"></span>`);
    expect(html).toContain(`<span class="daw-gridline major" style="left:${dawTimelineX(10)}px"></span>`);
    const scale = createTimelineScale('default');
    expect(html).toContain(`style="left:${scale.timeToX(5)}px"`);
    expect(html).toContain(`style="left:${scale.timeToX(10)}px"`);
    const perLane = dawLaneGridlines(DAW_TIMELINE_SPAN_SECS).length;
    const total = html.split('class="daw-gridline').length - 1;
    expect(total).toBe(perLane * (1 + state.channelConfig.length)); // mix lane + one per channel lane
  });

  it('emits ruler-tick and gridline left values unchanged from the pre-#1263 fixed-scale rendering (#1263)', () => {
    const html = dawShellHTML(makeState());
    for (const tick of dawRulerTicks(DAW_TIMELINE_SPAN_SECS)) {
      expect(html).toContain(`<span class="daw-ruler-tick" style="left:${dawTimelineX(tick.timeSecs)}px"></span>`);
    }
    for (const line of dawLaneGridlines(DAW_TIMELINE_SPAN_SECS)) {
      expect(html).toContain(`style="left:${dawTimelineX(line.timeSecs)}px"`);
    }
  });

  it('renders a bars/beats and an elapsed-time readout on the ruler (#1275)', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain('class="daw-ruler-label"');
    expect(html).toContain('class="daw-ruler-label-bars"');
    expect(html).toContain('class="daw-ruler-label-time"');
    expect(html).toContain('>1.1</span>');
    expect(html).toContain('>0:00</span>');
    const expectedLabels = timelineRulerLabels(DAW_TIMELINE_SPAN_SECS, createTimelineScale('default'), createTimelineTempo());
    const occurrences = html.split('class="daw-ruler-label"').length - 1;
    expect(occurrences).toBe(expectedLabels.length);
  });

  it('both readouts share one positioned element at the tick x (#1275)', () => {
    const html = dawShellHTML(makeState());
    const scale = createTimelineScale('default');
    const labels = timelineRulerLabels(DAW_TIMELINE_SPAN_SECS, scale, createTimelineTempo());
    for (const label of labels) {
      expect(label.xPx).toBe(scale.timeToX(label.timeSecs));
      expect(html).toContain(
        `<span class="daw-ruler-label" style="left:${label.xPx}px">`
          + `<span class="daw-ruler-label-bars">${label.bars}</span>`
          + `<span class="daw-ruler-label-time">${label.elapsed}</span>`
          + `</span>`
      );
    }
  });

  it('labels sit between the ruler ticks and the ruler playhead (#1275)', () => {
    const html = dawShellHTML(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(html.indexOf('daw-ruler-label')).toBeGreaterThan(html.lastIndexOf('class="daw-ruler-tick"'));
    expect(html.indexOf('daw-ruler-label')).toBeLessThan(html.indexOf('daw-playhead-ruler'));
  });

  it('leaves every ruler tick and gridline pixel unchanged (#1275)', () => {
    const html = dawShellHTML(makeState());
    for (const tick of dawRulerTicks(DAW_TIMELINE_SPAN_SECS)) {
      expect(html).toContain(`<span class="daw-ruler-tick" style="left:${tick.xPx}px"></span>`);
    }
  });

  it('seeds the transport time from the bridged playhead elapsed so a rebuild never flashes 0:00', () => {
    const html = dawShellHTML(makeState({ playheadElapsedMs: 90000 }));
    expect(html).toContain('>1:30</span>');
  });

  it('signatures the lanes by joined escaped names so a same-count rig swap forces a rebuild', () => {
    const a = dawShellPatchView(makeState());
    const b = dawShellPatchView(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Renamed' }, CONFIG[1]] }));
    expect(a.laneSignature).not.toBe(b.laneSignature);
    expect(a.laneSignature).toContain('\u0000');
  });

  it('composes the shared Session Record control into the transport', () => {
    const html = dawShellHTML(makeState({ capturePhase: 'recording' }));
    expect(html).toContain('id="daw-session-record"');
    expect(html).toContain('daw-session-record--recording');
    expect(html).toContain('>Stop</button>');
  });

  it('wraps the ruler and lanes in a semantic arrangement frame (#1042)', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain('<div class="daw-arrangement">');
    expect(html).toContain('<div class="daw-track-heads');
    expect(html).toContain('<div class="daw-timeline">');
    expect(html).toContain('<div class="daw-lane-column">');
  });

  it('nests the ruler in the timeline region, not the track-header column (#1042)', () => {
    const html = dawShellHTML(makeState());
    // The head column is now populated (#1043), so anchor on its opening tag
    // rather than the #1042 empty-column literal.
    const heads = html.indexOf('<div class="daw-track-heads');
    const timeline = html.indexOf('<div class="daw-timeline">');
    const ruler = html.indexOf('<div class="daw-ruler">');
    const laneColumn = html.indexOf('<div class="daw-lane-column">');
    // Head column is closed before the timeline region opens, so the ruler
    // cannot be inside it; inside the timeline the ruler precedes the lane
    // column, and every lane lives in the lane column.
    expect(heads).toBeGreaterThan(-1);
    expect(timeline).toBeGreaterThan(heads);
    expect(ruler).toBeGreaterThan(timeline);
    expect(laneColumn).toBeGreaterThan(ruler);
    expect(html.indexOf('daw-mix-lane')).toBeGreaterThan(laneColumn);
    expect(html.indexOf('daw-channel-lane')).toBeGreaterThan(laneColumn);
  });

  it('keeps the empty-state row inside the lane column (#1042)', () => {
    const html = dawShellHTML(makeState({ channelConfig: [] }));
    expect(html.indexOf('Add your first track'))
      .toBeGreaterThan(html.indexOf('<div class="daw-lane-column">'));
  });

  it('emits the head-column width from the shared timeline origin so CSS cannot drift (#1042)', () => {
    expect(dawShellHTML(makeState()))
      .toContain(`<div class="daw-shell" style="--daw-head-w:${DAW_TIMELINE_ORIGIN_PX}px">`);
  });

  it('the ruler origin is the lane column time origin — both start at the shared t=0 x (#1042)', () => {
    const html = dawShellHTML(makeState());
    expect(html).toContain(`<span class="daw-ruler-tick" style="left:${DAW_TIMELINE_ORIGIN_PX}px"></span>`);
    expect(html).toContain(`<span class="daw-gridline major" style="left:${DAW_TIMELINE_ORIGIN_PX}px"></span>`);
    expect(dawTimelineX(0)).toBe(DAW_TIMELINE_ORIGIN_PX);
  });

  it('is pure — equal state renders an identical frame with no DOM or store reads (#1042)', () => {
    expect(dawShellHTML(makeState())).toBe(dawShellHTML(makeState()));
  });

  it('opens the head column with a ruler gutter, ahead of any track head (#1048)', () => {
    const html = dawShellHTML(makeState());
    const heads = html.indexOf('<div class="daw-track-heads');
    const gutter = html.indexOf('<div class="daw-ruler-gutter"></div>');
    const firstHead = html.search(/class="[^"]*\bdaw-track-head\b/);
    expect(gutter).toBeGreaterThan(heads);
    expect(gutter).toBeLessThan(firstHead);
    expect(html.split('<div class="daw-ruler-gutter"></div>').length - 1).toBe(1);
    const timelineSlice = html.slice(html.indexOf('<div class="daw-timeline">'));
    expect(timelineSlice).not.toContain('daw-ruler-gutter');
  });

  it('pairs the zero-track empty state with an empty head cell (#1048)', () => {
    const html = dawShellHTML(makeState({ channelConfig: [] }));
    const headsSlice = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(headsSlice.split('class="daw-empty-head"').length - 1).toBe(1);
    expect(html.split('daw-empty-state').length - 1).toBe(1);
    expect(html).toContain('class="daw-master-head"');
  });

  it('emits no empty head cell when tracks are configured (#1048)', () => {
    expect(dawShellHTML(makeState())).not.toContain('daw-empty-head');
  });
});

describe('Session loop brace (#1313)', () => {
  it('renders the loop brace and its handles inside the ruler when a recorded session is loaded', () => {
    const html = dawShellHTML(makeState({
      sessionPlayback: sessionTabPlaybackView({ tracks: [{ kind: 'mono' }] }, false, true),
    }));
    expect(html).toContain(LOOP_BRACE_CLASS);
    expect(html).toContain('daw-loop-brace-ruler');
    expect(html).toContain(LOOP_HANDLE_START_CLASS);
    expect(html).toContain(LOOP_HANDLE_END_CLASS);
    const rulerStart = html.indexOf('<div class="daw-ruler">');
    const laneColumnStart = html.indexOf('<div class="daw-lane-column">');
    const braceIndex = html.indexOf(LOOP_BRACE_CLASS);
    expect(braceIndex).toBeGreaterThan(rulerStart);
    expect(braceIndex).toBeLessThan(laneColumnStart);
  });

  it('emits no loop brace with no session loaded', () => {
    const html = dawShellHTML(makeState({ sessionPlayback: null }));
    expect(html).not.toContain('daw-loop-brace');
  });

  it('#1314: emitted only while the Loop toggle is on', () => {
    const manifest = { tracks: [{ kind: 'mono' as const }] };
    const loopingOn = dawShellHTML(makeState({ sessionPlayback: sessionTabPlaybackView(manifest, false, true) }));
    const loopingOff = dawShellHTML(makeState({ sessionPlayback: sessionTabPlaybackView(manifest, false, false) }));
    expect(loopingOn).toContain('daw-loop-brace-ruler');
    expect(loopingOff).not.toContain('daw-loop-brace');
  });
});

describe('dawTrackRows / configured track rows (#1043)', () => {
  it('returns one entry per configured channel with sequential 0-based indices, resolved through resolveStripLabel', () => {
    const rows = dawTrackRows(makeState());
    expect(rows.map((r) => r.index)).toEqual([0, 1]);
    expect(rows).toHaveLength(CONFIG.length);
  });

  it('escapes a user-entered label', () => {
    const rows = dawTrackRows(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Kick <3' }] }));
    expect(rows[0].name).toBe('Kick &lt;3');
  });

  it('falls back to the latest tick channel name', () => {
    const rows = dawTrackRows(makeState({ lastLiveChannels: TICK_CHANNELS }));
    expect(rows[0].name).toBe('Vocals');
  });

  it('sets mainsHumHz only on the flagged row, and only while capturing (#1392)', () => {
    const capturing = dawTrackRows(makeState({
      isCapturing: true,
      mainsHumWarnings: { 1: { channelIndex: 1, channelName: 'B', frequencyHz: 50 } },
    }));
    expect(capturing[0].mainsHumHz).toBeNull();
    expect(capturing[1].mainsHumHz).toBe(50);

    const idle = dawTrackRows(makeState({
      isCapturing: false,
      mainsHumWarnings: { 1: { channelIndex: 1, channelName: 'B', frequencyHz: 50 } },
    }));
    expect(idle.every((row) => row.mainsHumHz === null)).toBe(true);
  });

  it('derives monitor activity from mute and solo without changing armed state (#1056)', () => {
    const ordinary = dawTrackRows(makeState());
    expect(ordinary.map((row) => row.monitorActive)).toEqual([true, true]);

    const muted = dawTrackRows(makeState({ mutedChannels: { 0: true } }));
    expect(muted[0]).toMatchObject({ armed: true, muted: true, monitorActive: false });
    expect(muted[1].monitorActive).toBe(true);

    const soloed = dawTrackRows(makeState({ soloedChannels: { 1: true } }));
    expect(soloed.map((row) => row.monitorActive)).toEqual([false, true]);

    const finalSoloCleared = dawTrackRows(makeState({ soloedChannels: {} }));
    expect(finalSoloCleared.map((row) => row.monitorActive)).toEqual([true, true]);

    const mutedSolo = dawTrackRows(makeState({ mutedChannels: { 1: true }, soloedChannels: { 1: true } }));
    expect(mutedSolo[1]).toMatchObject({ muted: true, soloed: true, monitorActive: false });
  });

  it('derives each row\'s channel picker from the strip, device channel count, and open index (#1404)', () => {
    const rows = dawTrackRows(makeState());
    expect(rows[0].channelPicker).toMatchObject({ index: 0, open: false, locked: false, badgeText: '1', kind: 'mono', a: 0, deviceChannels: 8 });
    expect(rows[1].channelPicker).toMatchObject({ index: 1, open: false, badgeText: '2' });

    const opened = dawTrackRows(makeState({ channelPickerIndex: 1 }));
    expect(opened[0].channelPicker?.open).toBe(false);
    expect(opened[1].channelPicker?.open).toBe(true);
  });

  it('locks the channel picker only during an active recording, never while merely monitoring (#1404, ADR-0132/0133)', () => {
    const monitoring = dawTrackRows(makeState({ isCapturing: true, liveMode: 'monitor' }));
    expect(monitoring[0].channelPicker?.locked).toBe(false);

    const recording = dawTrackRows(makeState({ isCapturing: true, liveMode: 'record' }));
    expect(recording[0].channelPicker?.locked).toBe(true);
  });

  it('marks only dimmed channel lanes and clears that modifier after the final solo (#1056)', () => {
    const laneAt = (html: string, index: number) => html.match(new RegExp(`<div class="(daw-lane daw-channel-lane[^"]*)" data-ch="${index}">`))?.[1];

    const mutedHTML = dawShellHTML(makeState({ mutedChannels: { 0: true } }));
    expect(laneAt(mutedHTML, 0)).toContain('daw-channel-lane--dimmed');
    expect(laneAt(mutedHTML, 1)).not.toContain('daw-channel-lane--dimmed');

    const soloedHTML = dawShellHTML(makeState({ soloedChannels: { 1: true } }));
    expect(laneAt(soloedHTML, 0)).toContain('daw-channel-lane--dimmed');
    expect(laneAt(soloedHTML, 1)).not.toContain('daw-channel-lane--dimmed');

    const clearedHTML = dawShellHTML(makeState({ soloedChannels: {} }));
    expect(laneAt(clearedHTML, 0)).not.toContain('daw-channel-lane--dimmed');
    expect(laneAt(clearedHTML, 1)).not.toContain('daw-channel-lane--dimmed');
    expect(clearedHTML).not.toContain('daw-mix-lane daw-channel-lane--dimmed');
  });

  it('dawShellHTML renders one .daw-track-head per configured channel, in lane order', () => {
    const html = dawShellHTML(makeState({ channelGroups: [] }));
    expect(countClassToken(html, 'daw-track-head')).toBe(CONFIG.length);
    const headsSlice = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(headsSlice.indexOf('data-ch="0"')).toBeLessThan(headsSlice.indexOf('data-ch="1"'));
  });

  it('stamps selected state on DAW track heads for the EQ-pane interaction contract', () => {
    const html = dawShellHTML(makeState({ selectedChannel: 1 }));
    expect(html).toMatch(/class="[^"]*\bdaw-track-head\b[^"]*\bselected\b[^"]*" data-ch="1" aria-current="true"/);
    const first = html.match(/<div class="[^"]*\bdaw-track-head\b[^"]*" data-ch="0"[^>]*>/)?.[0] ?? '';
    expect(first).not.toContain('selected');
    expect(first).not.toContain('aria-current');
  });

  it('uses DAW track heads without the retired meter hook', () => {
    expect(dawShellHTML(makeState())).toContain('daw-track-heads');
    expect(dawShellHTML(makeState())).not.toContain('sb-' + 'live-meters');
  });

  it('renders DAW track heads in grouped order with group collapse state and drag handles', () => {
    const state = makeState({
      channelConfig: [...CONFIG, { kind: 'mono', a: 2, b: 3, armed: true }],
      channelGroups: [
        { name: 'Drums', members: [2, 0], collapsed: true },
      ],
    });
    const entries = dawTrackListEntries(state);
    expect(entries.map((entry) => entry.type === 'track' ? entry.row.index : entry.type)).toEqual(['group', 2, 0, 'ungrouped', 1]);

    const html = dawShellHTML(state);
    const headsSlice = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(headsSlice).toContain('class="live-group-head collapsed" data-group="0"');
    expect(headsSlice.indexOf('data-ch="2"')).toBeLessThan(headsSlice.indexOf('data-ch="0"'));
    expect(headsSlice.indexOf('data-ch="0"')).toBeLessThan(headsSlice.indexOf('class="live-group-head ungrouped"'));
    expect(headsSlice).toMatch(/class="[^"]*\bdaw-track-head\b[^"]*\bidle\b[^"]*\bgroup-collapsed\b[^"]*" data-ch="2"/);
    expect(headsSlice).toMatch(/class="[^"]*\bdaw-track-head\b[^"]*\bidle\b[^"]*\bgroup-collapsed\b[^"]*" data-ch="0"/);
    expect(headsSlice).toContain('class="daw-track-head-drag"');
    expect(html).toContain('class="daw-lane-group-spacer collapsed" data-group="0"');
    expect(html).toContain('class="daw-lane-group-spacer ungrouped" data-group="-1"');
  });

  it('each head row carries a track-header representation with the resolved name and a 1-based displayed index', () => {
    const html = dawShellHTML(makeState({ channelConfig: [{ ...CONFIG[0], label: 'Kick <3' }] }));
    const headsSlice = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(headsSlice).toContain('class="daw-track-head-index"');
    expect(headsSlice).toMatch(/class="[^"]*\bdaw-track-head-name\b[^"]*"/);
    expect(headsSlice).toContain('>1</span>');
    expect(headsSlice).toContain('>Kick &lt;3</span>');
  });

  it('unarmed configured tracks get both a head row and a lane', () => {
    const html = dawShellHTML(makeState({ channelConfig: [{ kind: 'mono', a: 3, b: 4, armed: false }], channelGroups: [] }));
    expect(html).toMatch(/class="[^"]*\bdaw-track-head\b[^"]*" data-ch="0"/);
    expect(html).toContain('class="daw-lane daw-channel-lane" data-ch="0"');
    expect(html).not.toContain('Add your first track');
  });

  it('head and lane row counts stay in parity across every supplied view state', () => {
    for (const length of [0, 1, 2, 3]) {
      const config = Array.from({ length }, () => ({ ...CONFIG[0] }));
      const html = dawShellHTML(makeState({ channelConfig: config, channelGroups: [] }));
      const headCount = countClassToken(html, 'daw-track-head');
      const laneCount = html.split('class="daw-lane daw-channel-lane"').length - 1;
      expect(headCount).toBe(length);
      expect(laneCount).toBe(length);
    }
  });

  it('empty config renders a head column with no track rows, only the master row, and still shows the lane empty state (#1044)', () => {
    const html = dawShellHTML(makeState({ channelConfig: [] }));
    expect(countClassToken(html, 'daw-track-head')).toBe(0);
    expect(html).toContain('class="daw-master-head"');
    expect(html).toContain('Add your first track');
  });

  it('dawShellHTML is pure — equal state renders an identical head column, and changing channelConfig changes it', () => {
    expect(dawShellHTML(makeState())).toBe(dawShellHTML(makeState()));
    const withTracks = dawShellHTML(makeState());
    const withoutTracks = dawShellHTML(makeState({ channelConfig: [] }));
    expect(withTracks).not.toBe(withoutTracks);
  });
});

describe('dawTrackLevelPatchView / patchTrackHeadLevels (#1411)', () => {
  it('dawTrackLevelPatchView returns one entry per configured strip, matching dawTrackRows\' levelPercent', () => {
    const state = makeState({ lastLiveChannels: TICK_CHANNELS });
    const rows = dawTrackRows(state);
    const patches = dawTrackLevelPatchView(state);
    expect(patches).toEqual(rows.map((row) => ({ index: row.index, levelPercent: row.levelPercent })));
    expect(patches[0].levelPercent).toBeCloseTo(levelPercent(TICK_CHANNELS[0].rms, false), 10);
  });

  function fakeShell(nodes: Record<string, { style: { width: string } }>): TrackHeadLevelShellLike {
    return { querySelector: (selector: string) => nodes[selector] ?? null };
  }

  it('writes each patch\'s levelPercent onto its selected node', () => {
    const fill = { style: { width: '' } };
    const shell = fakeShell({ '.daw-track-head[data-ch="0"] .daw-track-head-level-fill': fill });
    patchTrackHeadLevels(shell, [{ index: 0, levelPercent: 70 }]);
    expect(fill.style.width).toBe('70%');
  });

  it('leaves other fills patched when one selector resolves to null', () => {
    const fill1 = { style: { width: '' } };
    const shell = fakeShell({ '.daw-track-head[data-ch="1"] .daw-track-head-level-fill': fill1 });
    expect(() => patchTrackHeadLevels(shell, [
      { index: 0, levelPercent: 10 },
      { index: 1, levelPercent: 55 },
    ])).not.toThrow();
    expect(fill1.style.width).toBe('55%');
  });

  it('is a no-op for a null shell', () => {
    expect(() => patchTrackHeadLevels(null, [{ index: 0, levelPercent: 10 }])).not.toThrow();
  });
});

describe('overall-mix row and status line (#1044)', () => {
  it('dawStatusLineView pluralizes the track count', () => {
    expect(dawStatusLineView(makeState({ channelConfig: [] })).tracks).toBe('No tracks');
    expect(dawStatusLineView(makeState({ channelConfig: [CONFIG[0]] })).tracks).toBe('1 track');
    expect(dawStatusLineView(makeState()).tracks).toBe('2 tracks');
  });

  it('dawStatusLineView.capture always equals the transport chip', () => {
    const states = [
      makeState(),
      makeState({ isCapturing: true, liveMode: 'monitor' }),
      makeState({ isCapturing: true, liveMode: 'record' }),
    ];
    const expected = ['Stopped', 'Monitoring', 'Recording'];
    states.forEach((state, i) => {
      const view = dawStatusLineView(state);
      expect(view.capture).toBe(dawShellPatchView(state).transportChip);
      expect(view.capture).toBe(expected[i]);
    });
  });

  it('dawStatusLineView.device reads the selected device name, escaped, or a fallback', () => {
    expect(dawStatusLineView(makeState()).device).toBe('No device selected');
    expect(dawStatusLineView(makeState({ selectedDevice: '0' })).device).toBe('Scarlett 18i20');
    const escapedState = makeState({
      devices: [{ index: 9, name: 'Mixer <2>', channels: 2, default_sr: 48000 }],
      selectedDevice: '9',
    });
    expect(dawStatusLineView(escapedState).device).toBe('Mixer &lt;2&gt;');
  });

  it('dawShellHTML renders the status line below the arrangement content', () => {
    const state = makeState();
    const html = dawShellHTML(state);
    const view = dawStatusLineView(state);
    expect(html).toContain('<div class="daw-status-line">');
    expect(html.indexOf('<div class="daw-status-line">')).toBeGreaterThan(html.indexOf('daw-mix-lane'));
    expect(html.indexOf('<div class="daw-status-line">')).toBeGreaterThan(html.indexOf('<div class="daw-lane-column">'));
    expect(html).toContain(`<span class="daw-status-tracks">${view.tracks}</span>`);
    expect(html).toContain(`<span class="daw-status-capture">${view.capture}</span>`);
    expect(html).toContain(`<span class="daw-status-device">${view.device}</span>`);
  });

  it('the overall-mix head cell closes the head column', () => {
    const html = dawShellHTML(makeState());
    const slice = html.slice(html.indexOf('<div class="daw-track-heads'), html.indexOf('<div class="daw-timeline">'));
    expect(slice).toContain('class="daw-master-head"');
    expect(slice).toContain('>Overall mix</span>');
    expect(slice.indexOf('class="daw-master-head"')).toBeGreaterThan(slice.lastIndexOf('daw-track-head'));
  });

  it('the mix lane closes the lane column', () => {
    const html = dawShellHTML(makeState());
    expect(html.indexOf('daw-mix-lane')).toBeGreaterThan(html.lastIndexOf('daw-channel-lane'));
  });

  it('the master row is never counted as a track row', () => {
    for (const length of [0, 1, 2, 3]) {
      const config = Array.from({ length }, () => ({ ...CONFIG[0] }));
      const html = dawShellHTML(makeState({ channelConfig: config, channelGroups: [] }));
      expect(countClassToken(html, 'daw-track-head')).toBe(length);
      expect(html.split('class="daw-master-head"').length - 1).toBe(1);
    }
  });

  it('the overall-mix row still renders with no configured tracks', () => {
    const html = dawShellHTML(makeState({ channelConfig: [] }));
    expect(html).toContain('class="daw-master-head"');
    expect(html).toContain('daw-mix-lane');
    expect(html).toContain('Add your first track');
  });

  it('dawShellHTML stays pure and reflects the supplied snapshot, not fixed markup', () => {
    const states = [
      makeState(),
      makeState({ channelConfig: [] }),
      makeState({ isCapturing: true, liveMode: 'record' }),
      makeState({ selectedDevice: '1' }),
    ];
    for (const state of states) {
      expect(dawShellHTML({ ...state })).toBe(dawShellHTML({ ...state }));
    }
    const withTracks = dawShellHTML(makeState());
    const withoutTracks = dawShellHTML(makeState({ channelConfig: [] }));
    expect(withTracks).not.toBe(withoutTracks);
    const noDevice = dawShellHTML(makeState());
    const withDevice = dawShellHTML(makeState({ selectedDevice: '1' }));
    expect(noDevice).not.toBe(withDevice);
  });
});

describe('Currently checking indicator (#1464)', () => {
  function checkingState(overrides: Partial<LiveWorkspaceViewState> = {}) {
    return makeState({ settings: settings({ lineCheckCalibrationEnabled: true }), ...overrides });
  }

  it('renders "Currently checking: {displayName}" when exactly one channel is soloed and the flag is on', () => {
    const state = checkingState({ soloedChannels: { 0: true } });
    expect(dawStatusLineView(state).currentlyChecking).toBe(`Currently checking: ${dawTrackRows(state)[0].name}`);
  });

  it('shows no indicator when no channel is soloed', () => {
    expect(dawStatusLineView(checkingState({ soloedChannels: {} })).currentlyChecking).toBeNull();
  });

  it('shows no indicator when more than one channel is soloed (ambiguous)', () => {
    expect(dawStatusLineView(checkingState({ soloedChannels: { 0: true, 1: true } })).currentlyChecking).toBeNull();
  });

  it('shows no indicator when the flag is off, regardless of solo state', () => {
    const state = makeState({ settings: settings({ lineCheckCalibrationEnabled: false }), soloedChannels: { 0: true } });
    expect(dawStatusLineView(state).currentlyChecking).toBeNull();
  });

  it('shows no indicator when settings has not loaded yet', () => {
    const state = makeState({ settings: null, soloedChannels: { 0: true } });
    expect(dawStatusLineView(state).currentlyChecking).toBeNull();
  });

  it('resolves the same displayName the track head already resolves, including escaping a user-entered label', () => {
    const state = checkingState({
      channelConfig: [{ ...CONFIG[0], label: 'Kick <3' }],
      soloedChannels: { 0: true },
    });
    expect(dawStatusLineView(state).currentlyChecking).toBe('Currently checking: Kick &lt;3');
  });

  it('dawShellHTML renders the indicator span between capture and device when present, and omits it otherwise', () => {
    const withIndicator = dawShellHTML(checkingState({ soloedChannels: { 0: true } }));
    const view = dawStatusLineView(checkingState({ soloedChannels: { 0: true } }));
    expect(withIndicator).toContain(`<span class="daw-status-currently-checking">${view.currentlyChecking}</span>`);
    expect(withIndicator.indexOf('daw-status-capture')).toBeLessThan(withIndicator.indexOf('daw-status-currently-checking'));
    expect(withIndicator.indexOf('daw-status-currently-checking')).toBeLessThan(withIndicator.indexOf('daw-status-device'));

    const withoutIndicator = dawShellHTML(checkingState({ soloedChannels: {} }));
    expect(withoutIndicator).not.toContain('daw-status-currently-checking');
  });
});

describe('liveAdjustmentsPanelHTML', () => {
  it('returns empty when the experimental flag is off', () => {
    expect(liveAdjustmentsPanelHTML(makeState())).toBe('');
  });

  it('renders the panel on the Live tab once the flag is on', () => {
    const html = liveAdjustmentsPanelHTML(makeState({ settings: settings({ liveAdjustmentsEnabled: true }) }));
    expect(html).toContain('live-adjustments-panel');
    expect(html).toContain('Live adjustments');
  });

  it('passes the rolling windows, measurement source, focus view, and coaching through', () => {
    const coaching = liveAdjustmentsState.createCoachingState();
    const html = liveAdjustmentsPanelHTML(makeState({
      settings: settings({ liveAdjustmentsEnabled: true }),
      liveWindows: [{ type: 'window', window: 1, ts: 0, channels: [], masking: [] } as LiveEvent],
      lastLiveChannels: TICK_CHANNELS,
      measurementSource: 1,
      focusedInputIndex: 0,
      lapCoaching: coaching,
    }));
    expect(html).toContain('Listening…');
    // Focused-input inspector lists both configured strips.
    expect(html).toContain('Focused input');
    expect(html).toContain('<option value="0" selected>Vocals</option>');
  });
});

describe('statsRowView', () => {
  it('renders the file-analysis stats with the exact threshold tones', () => {
    const view = statsRowView(
      { rmsDbfs: -8, peakDbfs: -0.5, dynamicRangeDb: 12, clipping: false },
      { spectralCentroid: 1200 },
    );
    expect(view).toEqual({
      rms: '-8.0', rmsUnit: 'dBFS', rmsTone: '', peak: '-0.5', peakUnit: 'dBFS', peakTone: 'issue', headroom: '0.5', headroomTone: 'issue',
      dr: '12.0', drTone: '', clip: 'No', clipTone: '', centroid: '1,200',
    });
  });

  it('always returns dBFS units regardless of any live calibration state (#846 — file analysis never converts to SPL)', () => {
    const view = statsRowView({ rmsDbfs: -8, peakDbfs: -0.5, dynamicRangeDb: 12, clipping: false }, {});
    expect(view.rmsUnit).toBe('dBFS');
    expect(view.peakUnit).toBe('dBFS');
  });

  it('flags a hot RMS and a crushed DR as checks', () => {
    const view = statsRowView(
      { rmsDbfs: -4, peakDbfs: -10, dynamicRangeDb: 4, clipping: true },
      { spectralCentroid: 900 },
    );
    expect(view.rmsTone).toBe('check');
    expect(view.drTone).toBe('check');
    expect(view.clip).toBe('YES');
    expect(view.clipTone).toBe('issue');
  });

  it('renders an em dash centroid when the spectrum carries none', () => {
    expect(statsRowView({ rmsDbfs: -20, peakDbfs: -10, dynamicRangeDb: 10, clipping: false }, {}).centroid).toBe('—');
  });

  it('uses an unavailable neutral headroom when the file peak is non-finite', () => {
    const view = statsRowView({ rmsDbfs: -20, peakDbfs: Number.POSITIVE_INFINITY, dynamicRangeDb: 10, clipping: false }, {});
    expect(view.headroom).toBe('—');
    expect(view.headroomTone).toBe('');
  });
});

describe('liveStatsRowView', () => {
  it('renders the live variant with an em-dash DR and CLIP marker', () => {
    const view = liveStatsRowView({ rms: -5, peak: -0.5, clipping: true, centroid: 3000, bands: {} } as LiveMeterChannel);
    expect(view.rms).toBe('-5.0');
    expect(view.rmsTone).toBe('check');
    expect(view.peakTone).toBe('issue');
    expect(view.headroom).toBe('0.5');
    expect(view.headroomTone).toBe('issue');
    expect(view.dr).toBe('—');
    expect(view.clip).toBe('CLIP');
    expect(view.clipTone).toBe('issue');
    expect(view.centroid).toBe('3,000');
  });

  it('uses em dashes for the centroid and No for a clean clip', () => {
    const view = liveStatsRowView({ rms: -20, peak: -10, clipping: false, centroid: undefined, bands: {} } as LiveMeterChannel);
    expect(view.clip).toBe('No');
    expect(view.centroid).toBe('—');
    expect(view.headroom).toBe('10.0');
    expect(view.headroomTone).toBe('');
  });

  it('uses an em dash for headroom when the peak is unavailable', () => {
    const view = liveStatsRowView({ rms: Number.NaN, peak: Number.POSITIVE_INFINITY, clipping: false, bands: {} } as LiveMeterChannel);
    expect(view.peak).toBe('-∞');
    expect(view.headroom).toBe('—');
    expect(view.headroomTone).toBe('');
  });

  it('with no offset argument stays on dBFS units (regression guard for #767 uncalibrated behavior)', () => {
    const ch = { rms: -5, peak: -0.5, clipping: true, centroid: 3000, bands: {} } as LiveMeterChannel;
    const view = liveStatsRowView(ch);
    expect(view.rms).toBe('-5.0');
    expect(view.rmsUnit).toBe('dBFS');
    expect(view.peak).toBe('-0.5');
    expect(view.peakUnit).toBe('dBFS');
  });

  it('with an offset converts rms/peak to dB SPL and labels the units accordingly (#846)', () => {
    const ch = { rms: -5, peak: -0.5, clipping: true, centroid: 3000, bands: {} } as LiveMeterChannel;
    const view = liveStatsRowView(ch, 111.4);
    expect(view.rms).toBe('106.4');
    expect(view.rmsUnit).toBe('dB SPL');
    expect(view.peak).toBe('110.9');
    expect(view.peakUnit).toBe('dB SPL');
  });

  it('leaves tone/headroom thresholds on raw dBFS regardless of calibration (#846 — clip proximity, not loudness)', () => {
    const ch = { rms: -5, peak: -0.5, clipping: true, centroid: 3000, bands: {} } as LiveMeterChannel;
    const uncalibrated = liveStatsRowView(ch);
    const calibrated = liveStatsRowView(ch, 111.4);
    expect(calibrated.rmsTone).toBe(uncalibrated.rmsTone);
    expect(calibrated.peakTone).toBe(uncalibrated.peakTone);
    expect(calibrated.headroom).toBe(uncalibrated.headroom);
    expect(calibrated.headroomTone).toBe(uncalibrated.headroomTone);
  });

  it('returns null level tiles for an idle or missing selected channel', () => {
    expect(eqPaneLevelTilesView(null)).toBeNull();
    expect(eqPaneLevelTilesView({ rms: Number.NEGATIVE_INFINITY, peak: Number.NEGATIVE_INFINITY, clipping: false, bands: {}, idle: true } as LiveMeterChannel)).toBeNull();
  });

  it('returns unavailable level tiles for an out-of-range selected channel', () => {
    const channel = { rms: -20, peak: -10, clipping: false, bands: {} } as LiveMeterChannel;
    expect(selectedEqPaneLevelTilesView([channel], 1)).toBeNull();
    expect(selectedEqPaneLevelTilesView([channel], -1)).toBeNull();
    expect(selectedEqPaneLevelTilesView([channel], 1.5)).toBeNull();
  });
});

describe('createTrackNodeCache (#1413)', () => {
  function fakeRoot(nodes: Record<string, { id: string } | null>): { root: QuerySelectorLike<{ id: string }>; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      root: {
        querySelector: (selector: string) => {
          calls.push(selector);
          return nodes[selector] ?? null;
        },
      },
    };
  }

  it('reuses a node across ticks that share the same root and boardShapeVersion', () => {
    const node = { id: 'a' };
    const { root, calls } = fakeRoot({ '.a': node });
    const cache = createTrackNodeCache<{ id: string }>();
    const first = cache.scope(root, 1).querySelector('.a');
    const second = cache.scope(root, 1).querySelector('.a');
    expect(first).toBe(node);
    expect(second).toBe(node);
    expect(calls).toEqual(['.a']);
  });

  it('re-queries once boardShapeVersion changes, even with the same root', () => {
    const { root, calls } = fakeRoot({ '.a': { id: 'a' } });
    const cache = createTrackNodeCache<{ id: string }>();
    cache.scope(root, 1).querySelector('.a');
    cache.scope(root, 2).querySelector('.a');
    expect(calls).toEqual(['.a', '.a']);
  });

  it('re-queries once the root identity changes, even with an unchanged boardShapeVersion (a discrete-change board rebuild)', () => {
    const first = fakeRoot({ '.a': { id: 'a' } });
    const second = fakeRoot({ '.a': { id: 'b' } });
    const cache = createTrackNodeCache<{ id: string }>();
    const firstResult = cache.scope(first.root, 1).querySelector('.a');
    const secondResult = cache.scope(second.root, 1).querySelector('.a');
    expect(firstResult).toEqual({ id: 'a' });
    expect(secondResult).toEqual({ id: 'b' });
    expect(first.calls).toEqual(['.a']);
    expect(second.calls).toEqual(['.a']);
  });

  it('caches a null lookup instead of re-querying every call within the same scope', () => {
    const { root, calls } = fakeRoot({});
    const cache = createTrackNodeCache<{ id: string }>();
    const scoped = cache.scope(root, 1);
    expect(scoped.querySelector('.missing')).toBeNull();
    expect(scoped.querySelector('.missing')).toBeNull();
    expect(calls).toEqual(['.missing']);
  });
});

describe('eqPaneTickPatchEnabled (#1413)', () => {
  it('is false when the pane is unavailable', () => {
    expect(eqPaneTickPatchEnabled(null)).toBe(false);
  });

  it('is false when the pane\'s inline display is none', () => {
    expect(eqPaneTickPatchEnabled({ style: { display: 'none' } })).toBe(false);
  });

  it('is true once the pane\'s inline display is set to flex again', () => {
    expect(eqPaneTickPatchEnabled({ style: { display: 'flex' } })).toBe(true);
  });
});
