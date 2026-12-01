// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Single source of truth for the Live-capture center pane (TD-001 slice 5,
// #423): devices, capture state, channel config/groups, the selected-channel
// and measurement-source EQ-pane slots (#668), and the rolling live-window
// buffer that feeds the report card. Follows the factory pattern used
// throughout these stores — an injected API so side effects stay testable —
// and reads the pure helper modules (arm-state.js, group-state.js,
// rig-kind.js) off `window` via typed accessors (ReportCardIsland.tsx's
// pattern) rather than importing them: they're classic scripts loaded once by
// App.tsx's boot sequence, and a second ES import would risk a second,
// divergent copy of their (stateless, but singleton-loaded) module.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import { useSettingsStore } from './settingsStore';
import type { LiveApi, DialogApi, StartLiveOpts, UsageSignalsApi } from '../../../electron/ipc/api';
import { coachingAdvanceSignals, coachingTriedSignal, type UsageSignal } from '../coaching-usage-signals';
import {
  deviceListView,
  deviceChannelCount,
  deviceNameFor,
  measurementSourceAfterRemove,
  channelFlagsAfterRemove,
  type ChannelFlagMap,
  type LiveDevice,
  type DeviceHint,
  type StripConfig,
  type ChannelGroup,
  type LiveEvent,
  type WindowData,
  type ChannelWindowData,
  type LiveMeterChannel,
  type ListDevicesResult,
} from '../live-capture-panel';
import {
  measurementDeviceArg,
  applyStartResult,
  applyStreamEnded,
  reconnectDecision,
  captureOptsFromCadence,
  DEFAULT_METER_INTERVAL_MS,
  DEFAULT_WINDOW_SECS,
  type SecondaryMeasurementState,
  type StartCaptureOpts,
} from '../measurement-device-state';
import {
  lapFocusView,
  lapObservationContext,
  liveWorkspaceViewState,
  monitorRestartAllowed,
  type LiveWorkspaceViewState,
} from '../live-workspace-view';
import type { AppSettings } from '../../../electron/ipc/api';
import { createMainsHumTracker, advanceMainsHumTracker, type MainsHumTracker } from '../mains-hum-warnings';

export type { StartCaptureOpts };
// deviceNameFor lives in live-capture-panel.ts (TD-001 slice 6h, #711) so the
// still-classic inline-app.js reaches it through window.liveCapturePanel, but
// it stays exported here for the store/React consumers that imported it from
// this module before the move (rigStore.ts, PreflightSettings.tsx).
export { deviceNameFor };

// The engineer's disposition over the live-adjustments coaching card (#613,
// #614) — routed through window.liveAdjustmentsState's reducers by
// lapDispose (TD-001 slice 6g, #710).
export type LapAction = 'acknowledge' | 'tried' | 'snooze' | 'dismiss' | 'resume' | 'outcome-ack';

export type LiveCaptureApi = Pick<
  LiveApi,
  | 'listDevices'
  | 'startLive'
  | 'stopLive'
  | 'onLiveEvent'
  | 'startMeasurement'
  | 'stopMeasurement'
  | 'onMeasurementEvent'
> &
  Pick<DialogApi, 'openDirDialog'> &
  Pick<UsageSignalsApi, 'recordUsageSignal'>;

// Rolling live-window buffer cap — mirrors the inline `if (liveWindows.length
// > 10) liveWindows.shift()` (#208's report-card source).
export const LIVE_WINDOWS_CAP = 10;
// Shared label-entry cap (config row + inline live header), same as the
// inline MAX_LABEL_LEN.
export const MAX_LABEL_LEN = 40;

export interface RingoutCut {
  freq: number;
  gainDb: number;
  q: number;
}

export interface RingoutState {
  stepIndex: number;
  cut: RingoutCut | null;
}

export interface StartCaptureResult {
  success: boolean;
  error?: string;
}

export interface StopCaptureResult {
  success: boolean;
  sessionDir: string | null;
}

// The post-stop session offer rows (TD-001 slice 6i, #712) — discrete
// lifecycle state the 6i capture-lifecycle module writes and the
// LiveSessionOffers.tsx island renders: sessionDir shows #rec-offer,
// reportCard shows #rc-offer, notEnoughData shows #rc-not-enough.
export interface SessionOffers {
  sessionDir: string | null;
  reportCard: boolean;
  notEnoughData: boolean;
}

/* ── Typed `window.*` accessors for the pure helper classic-scripts ──
 * Mirrors ReportCardIsland.tsx's getGrading()/getPhaseDoublingState() style:
 * these modules are boot-injected once (App.tsx's BOOT_SCRIPTS) and read off
 * `window` rather than imported, so the store shares the exact same instance
 * inline-app.js reads. */
interface ArmStateApi {
  isArmed(strip: StripConfig | null | undefined): boolean;
  allTokens(cfg: StripConfig[]): string[];
  armedTokens(cfg: StripConfig[]): string[];
  setAllArmed(cfg: StripConfig[], armed: boolean): StripConfig[];
  stripToken(strip: StripConfig): string;
}
interface ChannelLabelsApi {
  applyLabels(
    cfg: StripConfig[] | null | undefined,
    tokens: string[] | null | undefined,
    savedForDevice: Record<string, string> | null | undefined,
  ): StripConfig[];
  recordLabel(
    all: Record<string, Record<string, string>> | null | undefined,
    deviceName: string,
    token: string,
    label: string,
  ): Record<string, Record<string, string>>;
}
interface GroupStateApi {
  groupOf(groups: ChannelGroup[], idx: number): number;
  assign(groups: ChannelGroup[], idx: number, g: number): ChannelGroup[];
  pruneStrip(groups: ChannelGroup[], idx: number): ChannelGroup[];
  addGroup(groups: ChannelGroup[], name: string): ChannelGroup[];
  removeGroup(groups: ChannelGroup[], g: number): ChannelGroup[];
  renameGroup(groups: ChannelGroup[], g: number, name: string): ChannelGroup[];
  moveGroup(groups: ChannelGroup[], from: number, to: number): ChannelGroup[];
  moveMember(groups: ChannelGroup[], g: number, from: number, to: number): ChannelGroup[];
  setGroupCollapsed(groups: ChannelGroup[], g: number, collapsed: boolean): ChannelGroup[];
  isGroupCollapsed(groups: ChannelGroup[], g: number): boolean;
}
interface RigKindApi {
  switchKind(strip: StripConfig, kind: string, maxChannels: number): StripConfig;
}
// #1403: addStrip's landing-channel pick — read via the same typed-accessor
// pattern as armState/groupState/rigKind above.
interface TrackWorkspaceApi {
  nextUnusedChannel(cfg: StripConfig[], total: number): number;
}
function getArmState(): ArmStateApi {
  return (window as unknown as { armState: ArmStateApi }).armState;
}
function getChannelLabels(): ChannelLabelsApi {
  return (window as unknown as { channelLabels: ChannelLabelsApi }).channelLabels;
}
function getGroupState(): GroupStateApi {
  return (window as unknown as { groupState: GroupStateApi }).groupState;
}
function getRigKind(): RigKindApi {
  return (window as unknown as { rigKind: RigKindApi }).rigKind;
}
function getTrackWorkspace(): TrackWorkspaceApi {
  return (window as unknown as { trackWorkspace: TrackWorkspaceApi }).trackWorkspace;
}

// The live-adjustments classic script (#522) — the coaching state machine and
// the panel/observation-context builders, read via a typed accessor the same
// way as the other pure helper scripts. lapDispose/advanceLapCoaching route
// every coaching write through this so the store stays the single owner of
// lapCoaching (TD-001 slice 6g, #710).
interface LiveAdjustmentsApi {
  createCoachingState(): unknown;
  acknowledgeCoaching(state: unknown): unknown;
  markTriedCoaching(state: unknown, now: number, context: unknown): unknown;
  snoozeCoaching(state: unknown, now: number): unknown;
  dismissCoaching(state: unknown, now: number): unknown;
  resumeCoaching(state: unknown): unknown;
  acknowledgeOutcome(state: unknown, now: number): unknown;
  advanceCoaching(prev: unknown, candidates: unknown[], now: number, context: unknown): unknown;
  allCoachingCandidates(windows: LiveEvent[], measurementSource: number | null, focusView: unknown): unknown[];
  /** The before/after step an "I tried this" outcome must clear to count as a move (dB). */
  MEANINGFUL_CHANGE_DB: number;
  /** Whether live coaching is surfaced at all (the Labs live-adjustments toggle). */
  isEnabled(settings: unknown): boolean;
}
function getLiveAdjustmentsState(): LiveAdjustmentsApi {
  return (window as unknown as { liveAdjustmentsState: LiveAdjustmentsApi }).liveAdjustmentsState;
}

// First <= 2 device channels as mono strips — the device-default seed used by
// both loadDevices() (devices just arrived) and selectDevice() (device
// switched), mirroring inline-app.js's resetChannelConfig().
function defaultChannelConfig(deviceChannels: number): StripConfig[] {
  const cfg: StripConfig[] = [];
  for (let i = 0; i < Math.min(2, deviceChannels); i++) {
    cfg.push({ kind: 'mono', a: i, b: (i + 1) % Math.max(deviceChannels, 1), armed: true });
  }
  return cfg;
}

// Overlay persisted channel labels (#482) for `deviceName` onto a freshly
// seeded channel config — shared by loadDevices()/selectDevice().
function withSavedLabels(cfg: StripConfig[], deviceName: string): StripConfig[] {
  const channelLabels = (useSettingsStore.getState().settings || {}).channelLabels || {};
  const tokens = getArmState().allTokens(cfg);
  return getChannelLabels().applyLabels(cfg, tokens, channelLabels[deviceName] || {});
}

// The persisted channel groups (#483) saved for `deviceName`, mapped to fresh
// group objects — shared by loadDevices()/selectDevice(), mirroring
// withSavedLabels above (#482).
function savedGroupsFor(deviceName: string): ChannelGroup[] {
  const channelGroups = (useSettingsStore.getState().settings || {}).channelGroups || {};
  return (channelGroups[deviceName] || []).map((g) => ({ name: g.name, members: (g.members || []).slice(), collapsed: g.collapsed }));
}

export interface LiveCaptureState {
  devices: LiveDevice[];
  deviceHint: DeviceHint | null;
  // The notice rig-panel.ts's applyRigPatch returns when hydrating the active
  // rig (device not found, or channels clamped) — null when the rig applied
  // cleanly. Historically this only ever reached setLiveStatusText's DOM
  // text; stored here too so anything (like the #728 auto-start gate) can
  // check "did the rig I just landed on need a fallback" without re-deriving
  // the reconciliation. Set by rigStore.applyRigById every time it runs.
  rigApplyNotice: string | null;
  selectedDevice: string;

  channelConfig: StripConfig[];
  channelGroups: ChannelGroup[];

  liveMode: 'monitor' | 'record';
  recordDir: string;

  // Capture-cadence sliders (#725), ported off inline-app.js's static
  // #meter-interval/#window-secs DOM-owned inputs — same home as the other
  // capture-config fields above (liveMode, recordDir).
  meterIntervalMs: number;
  windowSecs: number;

  isCapturing: boolean;
  // Transient: true only while a running monitor session is being promoted to
  // a recording (#458) — mirrors inline-app.js's old capturePromoting module
  // var, now store-owned (TD-001 slice 6c, #701) so LiveControls can render
  // the transport's "Starting…" state without prematurely flipping liveMode.
  promoting: boolean;
  // Transient: true only for the duration of stopLiveCapture's stopCapture()
  // await (#729) — mirrors `promoting` for the same reason, giving the
  // top-bar RecordButton (and #live-stop-btn) a genuine "Stopping…" state
  // instead of jumping straight from recording to idle. Cleared in a
  // `finally` by runStopCeremony (#1383) so a rejected stop-live IPC or a
  // throwing bridge hook can never wedge the transport in this phase.
  stopping: boolean;
  // Transient: true for the whole record→monitor demote (#847) — from just
  // before stopLiveCapture's stopCapture() until the resumed monitor session
  // has started. isCapturing is false for the stop IPC's duration, but the
  // Live tab is still monitoring by ADR-0015's contract, so the board must
  // keep rendering live — see boardRunning() in live-workspace-view.ts.
  demoting: boolean;

  liveWindows: WindowData[];
  lastTick: LiveEvent | null;
  lastLiveChannels: LiveMeterChannel[] | null;
  // Per-strip mains-hum persistence + published warnings (#1392), advanced
  // once per window tick, never per meter tick — see bindIpcEvents' window
  // branch and mains-hum-warnings.ts.
  mainsHum: MainsHumTracker;
  // Bumped whenever a tick's channel count differs from the previous tick's
  // — the island's cue to re-render the board shape instead of patch it.
  boardShapeVersion: number;
  lastError: string | null;

  // The active mode-tab, dual-written by the still-inline tab handler; read
  // by LiveCaptureIsland instead of importing currentMode.
  appMode: string;

  ringout: RingoutState;

  // Strip index into channelConfig used to judge the room (#456); null = first
  // track (default), today's channels[0] behavior.
  measurementSource: number | null;

  // Strip index an engineer last clicked to inspect in the "Selected" EQ pane
  // slot (#668); null = nothing selected yet (the pane shows its empty-state
  // hint). Independent of measurementSource — a strip can be selected without
  // becoming the room's measurement source.
  selectedChannel: number | null;

  // Monitor mute/solo, keyed by channelConfig strip index (#1054). Ephemeral,
  // per-session, never persisted — like focusedInputIndex. A key is present only
  // while the flag is set (toggling off deletes it), so an active solo is simply
  // a non-empty soloedChannels. Mute and solo are independent maps; nothing here
  // sends anything to console hardware.
  mutedChannels: ChannelFlagMap;
  soloedChannels: ChannelFlagMap;

  // The inline "arm at least one strip" hint near the Start button (#43) —
  // store-owned since TD-001 slice 6h (#711): the 6i capture-lifecycle
  // callbacks write showArmHint/hideArmHint here and LiveArmHint.tsx renders
  // #arm-hint reactively, replacing the deleted DOM-writing showArmHint/
  // hideArmHint in inline-app.js.
  armHint: { visible: boolean; text: string };

  // Post-stop session chrome (TD-001 slice 6i, #712): sessionOffers drives
  // LiveSessionOffers.tsx's three offer rows, liveCueVisible drives the
  // #live-rc-cue cue (idle-visible, hidden while a capture runs — the #776
  // resume keeps it visible across the auto monitor-restart), and
  // liveStatusText drives LiveStatusLine.tsx's shared #live-status line
  // (written by both the capture-lifecycle module for capture status and by
  // rigStore for rig-apply notices — single-owned now, replacing rig-panel.ts's
  // deleted DOM helper).
  sessionOffers: SessionOffers;
  liveCueVisible: boolean;
  liveStatusText: string | null;

  // Focused input for the per-input instrument-aware adjustment candidates
  // (#525) — ephemeral, per-session only, never persisted. Store-owned so the
  // React live-adjustments panel renders reactively from it (TD-001 slice 6g,
  // #710).
  focusedInputIndex: number | null;
  // Coaching stability state (#612) — advanced once per analysis window, never
  // per render. Store-owned so the React adjustments panel re-renders on
  // disposition clicks and window-tick advances instead of a bridged
  // syncLiveAdjustmentsPanel() call. Seeded as null; the boot script
  // (inline-app.js) calls resetLapCoaching() to establish the canonical fresh
  // state, mirroring the old module-var seed.
  lapCoaching: unknown;

  // Experimental secondary measurement-device source (#460, ADR 0003). Fully
  // independent of the board capture above: its own status machine and its own
  // rolling window buffer (channel 0 = the room mic). All transitions go
  // through the pure helpers in measurement-device-state.ts.
  secondaryMeasurement: SecondaryMeasurementState;
  secondaryWindows: LiveEvent[];
  // The most recent measurement tick's channels (meter cadence — mirrors
  // lastLiveChannels for the board), so the EQ pane's Room slot (#460 visual
  // swap) moves at tick rate instead of the slower window cadence. Cleared on
  // start/stop so a stale reading can't leak across device switches.
  lastMeasurementChannels: ChannelWindowData[] | null;

  loadDevices(): Promise<void>;
  selectDevice(value: string): void;
  setLiveMode(mode: 'monitor' | 'record'): void;
  setRecordDir(dir: string): void;
  setAppMode(mode: string): void;
  setMeterIntervalMs(ms: number): void;
  setWindowSecs(secs: number): void;

  addStrip(): void;
  removeStrip(idx: number): void;
  setStripKind(idx: number, kind: string): void;
  setStripSource(idx: number, field: 'a' | 'b', channel: number): void;
  setStripLabel(idx: number, label: string): void;
  assignGroup(idx: number, group: number): void;
  addGroup(name: string): void;
  renameGroup(group: number, name: string): void;
  removeGroup(group: number): void;
  setGroupCollapsed(group: number, collapsed: boolean): void;
  toggleGroupCollapse(group: number): void;
  moveGroup(from: number, to: number): void;
  moveChannelInGroup(group: number, fromPos: number, toPos: number): void;
  toggleArm(idx: number): void;
  setAllArmed(armed: boolean): void;

  startCapture(opts: StartCaptureOpts): Promise<StartCaptureResult | undefined>;
  stopCapture(): Promise<StopCaptureResult | undefined>;
  // #1403: apply a channel-set edit (Mode/Source/Add track) to a RUNNING
  // monitor session by bouncing stream.py with the current tokens. Never runs
  // the LiveControls stop/start ceremony or the capture-lifecycle hooks —
  // this is a routing edit, not a session boundary. No-op unless
  // monitorRestartAllowed(); overlapping calls coalesce to one follow-up.
  restartMonitorCapture(): Promise<StartCaptureResult | undefined>;
  // Direct setter for isCapturing (TD-001 slice 6c, #701) — used by the
  // still-inline capture orchestration (playhead/waveform/rig side effects
  // that can't yet route through the async startCapture/stopCapture actions)
  // so isCapturing flips synchronously at the same point inline-app.js's old
  // `liveRunning = true/false` did.
  setRunning(running: boolean): void;
  setPromoting(promoting: boolean): void;
  setStopping(stopping: boolean): void;
  setDemoting(demoting: boolean): void;
  clearLiveWindows(): void;
  // A device switch (selectDevice/loadDevices) re-seeds channelConfig for the
  // new device, but the previous device's most-recent tick snapshot isn't
  // cleared by those actions (it's tick-ingestion state, owned by
  // bindIpcEvents) — call this alongside them so a stale reading can't leak
  // into the EQ pane / #39 label fallback for the new device (TD-001 slice
  // 6c, #701).
  clearLastLiveChannels(): void;
  bindIpcEvents(): void;

  setRingout(patch: Partial<RingoutState>): void;

  setMeasurementSource(source: number | null): void;
  setSelectedChannel(source: number | null): void;

  /** Flips channel `idx`'s monitor mute (#1054) — sets the key when muting,
   *  deletes it when unmuting. Stored as given, like setSelectedChannel: index
   *  validation happens at call boundaries, not here. */
  toggleChannelMute(idx: number): void;
  /** Flips channel `idx`'s monitor solo (#1054) — same set/delete contract as
   *  toggleChannelMute; solo does not imply mute at this layer. */
  toggleChannelSolo(idx: number): void;
  /** Clears every solo, leaving mute untouched (#1054). */
  clearChannelSolo(): void;

  setFocusedInputIndex(idx: number | null): void;
  /** Shows the inline arm hint (beforeStartCapture/promoteToRecording's
   *  blocking reasons surface through it, #43) — replaces the deleted
   *  DOM-writing showArmHint in inline-app.js (TD-001 slice 6h, #711). */
  showArmHint(text: string): void;
  /** Hides the inline arm hint — replaces the deleted hideArmHint. */
  hideArmHint(): void;
  /** Patches the post-stop session offer rows (TD-001 slice 6i, #712) —
   *  sessionDir/#rec-offer, reportCard/#rc-offer, notEnoughData/#rc-not-enough.
   *  setSessionOffers merges a partial patch so the three offers are written
   *  independently. */
  setSessionOffers(patch: Partial<SessionOffers>): void;
  /** Shows/hides the #live-rc-cue "listening builds a live Report Card" cue. */
  setLiveCueVisible(visible: boolean): void;
  /** Sets the shared #live-status line text (capture status + rig notices);
   *  null/'' hides the line. */
  setLiveStatusText(text: string | null): void;
  /** Applies one coaching disposition (acknowledge/tried/snooze/dismiss/
   *  resume/outcome-ack) through window.liveAdjustmentsState's reducers and
   *  writes the result to lapCoaching (#613, #614). markTriedCoaching receives
   *  lapObservationContext computed from current store state. */
  lapDispose(action: LapAction, now?: number): void;
  /** A fresh coaching state — the capture-start and report-card Clear reset
   *  (replaces window.liveCoaching.reset). */
  resetLapCoaching(): void;
  /** Advance the coaching state machine once for the current window tick —
   *  the window-tick branch of inline-app.js's onLiveEvent calls this instead
   *  of computing the advance itself (the candidate/context derivations now
   *  live in the pure live-workspace-view module). */
  advanceLapCoaching(): void;

  setSecondaryDeviceName(name: string): void;
  startSecondaryMeasurement(opts: StartCaptureOpts): Promise<void>;
  stopSecondaryMeasurement(): Promise<void>;
  pollSecondaryReconnect(opts: StartCaptureOpts): Promise<boolean>;
  bindMeasurementEvents(): void;
}

// Persist channelGroups (#483) as a full-map replace keyed by device —
// mirrors setStripLabel's write path (#482) exactly. Called from every group
// mutator (create/rename/delete/assign/reorder/collapse) so the stored map
// always reflects the current in-memory group state. Exported (TD-001 slice
// 6d, #702) so rigStore.ts can reuse this exact settings-write shape when
// applying a rig's groups, instead of duplicating it.
export function persistGroups(state: LiveCaptureState) {
  const all = (useSettingsStore.getState().settings || {}).channelGroups || {};
  const deviceName = deviceNameFor(state.selectedDevice, state.devices);
  const next = {
    ...all,
    [deviceName]: state.channelGroups.map((g) => ({ name: g.name, members: g.members.slice(), collapsed: !!g.collapsed })),
  };
  void useSettingsStore.getState().updateSettings({ channelGroups: next });
}

// Builds the LiveWorkspaceViewState snapshot the pure live-workspace-view
// derivations take — routed through the one shared builder (#710
// shotgun-surgery fix) so this store's field list can't drift from
// LiveWorkspace.tsx/LiveCapturePanel.tsx/LiveEqPane.tsx's.
function liveCaptureViewSnapshot(state: LiveCaptureState): LiveWorkspaceViewState {
  return liveWorkspaceViewState(state, (useSettingsStore.getState().settings as AppSettings | null) ?? null);
}

// Maps a LapAction onto window.liveAdjustmentsState's reducers, feeding
// markTriedCoaching the observation context derived from the snapshot. Pure
// switch over the action — extracted so lapDispose itself stays a thin write.
function lapDisposeReducer(
  lap: LiveAdjustmentsApi,
  action: LapAction,
  lapCoaching: unknown,
  now: number,
  snapshot: LiveWorkspaceViewState,
): unknown {
  if (action === 'acknowledge') return lap.acknowledgeCoaching(lapCoaching);
  if (action === 'tried') return lap.markTriedCoaching(lapCoaching, now, lapObservationContext(snapshot));
  if (action === 'snooze') return lap.snoozeCoaching(lapCoaching, now);
  if (action === 'dismiss') return lap.dismissCoaching(lapCoaching, now);
  if (action === 'resume') return lap.resumeCoaching(lapCoaching);
  return lap.acknowledgeOutcome(lapCoaching, now);
}

// Fire-and-forget usage signals (v0.9.18). Main revalidates each one and
// applies the usageSignalEnabled opt-out; a bridge failure must never break
// live coaching, so rejections are swallowed here.
function recordUsageSignals(api: LiveCaptureApi, signals: UsageSignal[]): void {
  for (const signal of signals) {
    void api.recordUsageSignal(signal.name, signal.props).catch(() => {});
  }
}

// Sets `idx` when absent, deletes it when present — the ChannelFlagMap
// "present iff set" invariant, shared by the mute and solo toggles (#1054).
function toggledFlags(flags: ChannelFlagMap, idx: number): ChannelFlagMap {
  const next = { ...flags };
  if (next[idx]) delete next[idx];
  else next[idx] = true;
  return next;
}

export function createLiveCaptureStore(getApi: () => LiveCaptureApi) {
  // #1403: restartMonitorCapture's in-flight promise + a "one more please" flag
  // — closure state (not store state) so overlapping restart requests coalesce
  // to at most one follow-up run instead of racing stopLive/startLive pairs.
  let monitorRestart: Promise<StartCaptureResult | undefined> | null = null;
  let monitorRestartQueued = false;
  // The coaching card the last coaching_shown usage signal named (v0.9.18) —
  // closure state so a card is reported once per appearance, not per window.
  let lastCoachingShownId: string | null = null;
  const RESTART_STOP_FAILED = 'Could not apply the routing change: the live stream did not stop. Press Record then Stop, or quit and reopen Sound Buddy.';
  const RESTART_START_FAILED = 'Could not restart live monitoring after the routing change. Press the Record button to start again.';
  return create<LiveCaptureState>()((set, get) => ({
    devices: [],
    deviceHint: null,
    rigApplyNotice: null,
    selectedDevice: '',

    channelConfig: [],
    channelGroups: [],

    liveMode: 'monitor',
    recordDir: '',

    meterIntervalMs: DEFAULT_METER_INTERVAL_MS,
    windowSecs: DEFAULT_WINDOW_SECS,

    isCapturing: false,
    promoting: false,
    stopping: false,
    demoting: false,

    liveWindows: [],
    lastTick: null,
    lastLiveChannels: null,
    mainsHum: createMainsHumTracker(),
    boardShapeVersion: 0,
    lastError: null,

    // #1510: the Analyze stage is the default landing screen — mode-switch.ts's
    // applyInitialMode() is what actually paints it on App.tsx's boot call.
    appMode: 'analyze',

    ringout: { stepIndex: 0, cut: null },

    measurementSource: null,
    selectedChannel: null,
    mutedChannels: {},
    soloedChannels: {},
    focusedInputIndex: null,
    lapCoaching: null,
    armHint: { visible: false, text: '' },

    // Idle post-stop chrome defaults (TD-001 slice 6i, #712): no offers, the
    // live-report-card cue visible, no status text.
    sessionOffers: { sessionDir: null, reportCard: false, notEnoughData: false },
    liveCueVisible: true,
    liveStatusText: null,

    secondaryMeasurement: { status: 'off', deviceName: '' },
    secondaryWindows: [],
    lastMeasurementChannels: null,

    async loadDevices() {
      const result = (await getApi().listDevices()) as ListDevicesResult;
      const view = deviceListView(result);
      set({ devices: view.devices, deviceHint: view.hint });
      if (view.devices.length) {
        const selected = get().selectedDevice;
        const n = deviceChannelCount(selected, view.devices);
        const deviceName = deviceNameFor(selected, view.devices);
        set({
          channelConfig: withSavedLabels(defaultChannelConfig(n), deviceName),
          channelGroups: savedGroupsFor(deviceName),
          measurementSource: null,
          selectedChannel: null,
          // The re-seeded config invalidates index-keyed monitor flags (#1054).
          mutedChannels: {},
          soloedChannels: {},
          // TD-001 slice 6h (#711): the deleted inline resetChannelConfig()
          // wrapper cleared the focused input + last tick snapshot alongside
          // loadDevices' re-seed — absorbed here so the wrappers are fully
          // replaced.
          focusedInputIndex: null,
          lastLiveChannels: null,
        });
      }
    },

    selectDevice(value) {
      set({ selectedDevice: value });
      const devices = get().devices;
      const n = deviceChannelCount(value, devices);
      const deviceName = deviceNameFor(value, devices);
      set({
        channelConfig: withSavedLabels(defaultChannelConfig(n), deviceName),
        channelGroups: savedGroupsFor(deviceName),
        measurementSource: null,
        selectedChannel: null,
        // The re-seeded config invalidates index-keyed monitor flags (#1054).
        mutedChannels: {},
        soloedChannels: {},
        // TD-001 slice 6h (#711): the deleted resetChannelConfig() /
        // window.liveCaptureRuntime.selectDevice wrappers cleared these — see
        // loadDevices above.
        focusedInputIndex: null,
        lastLiveChannels: null,
      });
    },

    setLiveMode(mode) {
      set({ liveMode: mode === 'record' ? 'record' : 'monitor' });
    },

    setRecordDir(dir) {
      set({ recordDir: dir });
    },

    setAppMode(mode) {
      set({ appMode: mode });
    },

    // No settings-persistence call here — this preserves "no persistence for
    // the raw slider value" exactly as today; only the rig Save/Save As path
    // persists these (rigStore.ts's currentLiveSnapshotInput/applyRigById).
    setMeterIntervalMs(ms) {
      set({ meterIntervalMs: ms });
    },

    setWindowSecs(secs) {
      set({ windowSecs: secs });
    },

    addStrip() {
      const state = get();
      const n = deviceChannelCount(state.selectedDevice, state.devices);
      const next = getTrackWorkspace().nextUnusedChannel(state.channelConfig, n);
      set({
        channelConfig: [
          ...state.channelConfig,
          { kind: 'mono', a: next, b: Math.min(next + 1, n - 1), armed: true },
        ],
      });
      void get().restartMonitorCapture();
    },

    removeStrip(idx) {
      const state = get();
      set({
        channelConfig: state.channelConfig.filter((_, i) => i !== idx),
        channelGroups: getGroupState().pruneStrip(state.channelGroups, idx),
        measurementSource: measurementSourceAfterRemove(state.measurementSource, idx),
        // Same reindex contract as measurementSource (#668): the removed
        // strip's own selection resets to null, strips above it shift down.
        selectedChannel: measurementSourceAfterRemove(state.selectedChannel, idx),
        // Same reindex contract for the focused input (#525) — it never dangles
        // across a strip removal (mirrors the old inline-app.js handling).
        focusedInputIndex: measurementSourceAfterRemove(state.focusedInputIndex, idx),
        // Same reindex contract for the monitor flags (#1054) — a mute or solo
        // never dangles onto the strip that shifted into the removed index.
        mutedChannels: channelFlagsAfterRemove(state.mutedChannels, idx),
        soloedChannels: channelFlagsAfterRemove(state.soloedChannels, idx),
      });
      persistGroups(get());
    },

    setStripKind(idx, kind) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const n = deviceChannelCount(state.selectedDevice, state.devices);
      const updated = getRigKind().switchKind(strip, kind, n);
      set({ channelConfig: state.channelConfig.map((s, i) => (i === idx ? updated : s)) });
      void get().restartMonitorCapture();
    },

    setStripSource(idx, field, channel) {
      const state = get();
      if (!state.channelConfig[idx]) return;
      set({
        channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, [field]: channel } : s)),
      });
      void get().restartMonitorCapture();
    },

    setStripLabel(idx, label) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const trimmed = label.trim().slice(0, MAX_LABEL_LEN);
      set({
        channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, label: trimmed } : s)),
      });
      // Persist the label (#482) so it survives across monitor/live sessions,
      // keyed by device + strip token (mono "0" / stereo "2-3").
      const all = (useSettingsStore.getState().settings || {}).channelLabels || {};
      const deviceName = deviceNameFor(state.selectedDevice, state.devices);
      const token = getArmState().stripToken(strip);
      const next = getChannelLabels().recordLabel(all, deviceName, token, trimmed);
      void useSettingsStore.getState().updateSettings({ channelLabels: next });
    },

    assignGroup(idx, group) {
      set((state) => ({ channelGroups: getGroupState().assign(state.channelGroups, idx, group) }));
      persistGroups(get());
    },

    addGroup(name) {
      set((state) => ({ channelGroups: getGroupState().addGroup(state.channelGroups, name) }));
      persistGroups(get());
    },

    renameGroup(group, name) {
      set((state) => ({ channelGroups: getGroupState().renameGroup(state.channelGroups, group, name) }));
      persistGroups(get());
    },

    removeGroup(group) {
      set((state) => ({ channelGroups: getGroupState().removeGroup(state.channelGroups, group) }));
      persistGroups(get());
    },

    // Group-level collapse (#483): writes the group's own `collapsed` flag
    // through group-state.js — it no longer folds every member's per-strip
    // `collapsed` set (that was #41's original behavior, replaced here).
    setGroupCollapsed(group, collapsedFlag) {
      set((state) => ({ channelGroups: getGroupState().setGroupCollapsed(state.channelGroups, group, collapsedFlag) }));
      persistGroups(get());
    },

    toggleGroupCollapse(group) {
      const state = get();
      const collapsed = getGroupState().isGroupCollapsed(state.channelGroups, group);
      set({ channelGroups: getGroupState().setGroupCollapsed(state.channelGroups, group, !collapsed) });
      persistGroups(get());
    },

    moveGroup(from, to) {
      set((state) => ({ channelGroups: getGroupState().moveGroup(state.channelGroups, from, to) }));
      persistGroups(get());
    },

    moveChannelInGroup(group, fromPos, toPos) {
      set((state) => ({ channelGroups: getGroupState().moveMember(state.channelGroups, group, fromPos, toPos) }));
      persistGroups(get());
    },

    toggleArm(idx) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const armed = !getArmState().isArmed(strip);
      set({ channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, armed } : s)) });
    },

    setAllArmed(armed) {
      set((state) => ({ channelConfig: getArmState().setAllArmed(state.channelConfig, armed) }));
    },

    async startCapture(opts) {
      if (get().isCapturing) return undefined;
      set({ isCapturing: true, liveWindows: [], mainsHum: createMainsHumTracker() });
      const state = get();
      const arm = getArmState();
      const payload: StartLiveOpts = {
        device: state.selectedDevice || undefined,
        channels: arm.allTokens(state.channelConfig),
        windowSecs: opts.windowSecs,
        intervalSecs: opts.intervalSecs,
        mode: state.liveMode,
        recordDir: state.recordDir || undefined,
        arm: state.liveMode === 'record' ? arm.armedTokens(state.channelConfig) : undefined,
        // Record mode: carry display labels into stem filenames + session.json (#482).
        labels:
          state.liveMode === 'record'
            ? state.channelConfig.map((s) => (s.label ?? '').trim())
            : undefined,
      };
      const result = (await getApi().startLive(payload)) as StartCaptureResult;
      if (!result.success) {
        set({ isCapturing: false });
        return result;
      }
      return result;
    },

    async stopCapture() {
      // #1383: isCapturing flips false synchronously (the bridged
      // onCaptureStopping side effects are ordered against that flip), but a
      // stop that never reached the child must not leave the renderer
      // claiming an idle board over a live stream.py process — restore the
      // flag and report it instead.
      const wasCapturing = get().isCapturing;
      set({ isCapturing: false });
      try {
        const result = (await getApi().stopLive()) as StopCaptureResult;
        if (!result?.success) {
          set({
            isCapturing: wasCapturing,
            lastError: 'Could not stop live capture. Press Stop again; if the meters keep running, quit and reopen Sound Buddy.',
          });
          return { success: false, sessionDir: null };
        }
        return result;
      } catch (err) {
        set({
          isCapturing: wasCapturing,
          lastError: `Could not stop live capture: ${String(err)}. Press Stop again; if the meters keep running, quit and reopen Sound Buddy.`,
        });
        return { success: false, sessionDir: null };
      }
    },

    async restartMonitorCapture() {
      if (monitorRestart) { monitorRestartQueued = true; return monitorRestart; }
      const run = async (): Promise<StartCaptureResult | undefined> => {
        let result: StartCaptureResult | undefined;
        do {
          monitorRestartQueued = false;
          const state = get();
          if (!monitorRestartAllowed(state)) return undefined;
          const stop = (await getApi().stopLive()) as StopCaptureResult | undefined;
          if (stop && !stop.success) {
            set({ lastError: RESTART_STOP_FAILED });
            return { success: false, error: RESTART_STOP_FAILED };
          }
          const next = get();
          const opts = captureOptsFromCadence(next.windowSecs, next.meterIntervalMs);
          set({ liveWindows: [], lastLiveChannels: null });
          result = (await getApi().startLive({
            device: next.selectedDevice || undefined,
            channels: getArmState().allTokens(next.channelConfig),
            windowSecs: opts.windowSecs,
            intervalSecs: opts.intervalSecs,
            mode: 'monitor',
            recordDir: next.recordDir || undefined,
            arm: undefined,
            labels: undefined,
          })) as StartCaptureResult;
          if (!result.success) {
            set({ isCapturing: false, lastError: result.error || RESTART_START_FAILED });
            return result;
          }
        } while (monitorRestartQueued);
        return result;
      };
      monitorRestart = run().finally(() => { monitorRestart = null; monitorRestartQueued = false; });
      return monitorRestart;
    },

    setRunning(running) {
      set({ isCapturing: running });
    },

    setPromoting(promoting) {
      set({ promoting });
    },

    setStopping(stopping) {
      set({ stopping });
    },

    setDemoting(demoting) {
      set({ demoting });
    },

    clearLiveWindows() {
      set({ liveWindows: [] });
    },

    clearLastLiveChannels() {
      set({ lastLiveChannels: null, mainsHum: createMainsHumTracker() });
    },

    bindIpcEvents() {
      getApi().onLiveEvent((data) => {
        const evt = data as
          | (LiveEvent & { error?: string })
          | { error: string }
          | null;
        if (!evt || (evt as { error?: string }).error) {
          set({ lastError: (evt as { error?: string })?.error ?? null });
          return;
        }
        // 'peaks' frames (#520, ADR 0004) carry no channels — they're the DAW
        // waveform lane's data, consumed separately by the daw-shell-runtime
        // module's own onLiveEvent listener (TD-001 slice 6j, #713). Letting
        // one become lastTick blanks the live meter/EQ panel to "Waiting for
        // live audio…" every time one arrives, flickering the board at the
        // tick rate (#720).
        if ((evt as { type?: string }).type === 'peaks') return;
        const tick = evt as LiveEvent;
        const channels = tick.channels;
        set((state) => {
          const patch: Partial<LiveCaptureState> = { lastTick: tick };
          if (channels) {
            patch.lastLiveChannels = channels;
            if (!state.lastLiveChannels || state.lastLiveChannels.length !== channels.length) {
              patch.boardShapeVersion = state.boardShapeVersion + 1;
            }
          }
          return patch;
        });
        if (tick.type === 'window' || typeof (tick as { window?: number }).window === 'number') {
          const windowTick = tick as WindowData;
          set((state) => {
            const next = [...state.liveWindows, windowTick];
            if (next.length > LIVE_WINDOWS_CAP) next.shift();
            return {
              liveWindows: next,
              mainsHum: advanceMainsHumTracker(state.mainsHum, windowTick.channels ?? []),
            };
          });
        }
      });
    },

    setRingout(patch) {
      set((state) => ({ ringout: { ...state.ringout, ...patch } }));
    },

    // Stores the value as given — normalization happens at call boundaries
    // with an explicit strip count, because during the TD-001 migration the
    // runtime's real strip list is inline-app.js's own channelConfig, not this
    // store's (normalizing against the store's possibly-empty config would
    // wrongly clamp runtime selections to null).
    setMeasurementSource(source) {
      set({ measurementSource: source });
    },

    // Stores the value as given — normalization happens at call boundaries
    // with an explicit strip count, same rationale as setMeasurementSource
    // above (the runtime's real strip list is inline-app.js's own
    // channelConfig during the TD-001 migration, not necessarily this store's).
    setSelectedChannel(source) {
      set({ selectedChannel: source });
    },

    toggleChannelMute(idx) {
      set((state) => ({ mutedChannels: toggledFlags(state.mutedChannels, idx) }));
    },

    toggleChannelSolo(idx) {
      set((state) => ({ soloedChannels: toggledFlags(state.soloedChannels, idx) }));
    },

    clearChannelSolo() {
      set({ soloedChannels: {} });
    },

    // Focused-input selection (#525) — runtime, ephemeral; stored as given
    // like setMeasurementSource/setSelectedChannel (reindexing happens in
    // removeStrip).
    setFocusedInputIndex(idx) {
      set({ focusedInputIndex: idx });
    },

    // The inline arm hint (#43) — ported from inline-app.js's showArmHint/
    // hideArmHint (TD-001 slice 6h, #711): the 6i capture-lifecycle callbacks
    // write these and LiveArmHint.tsx renders #arm-hint reactively. hideArmHint
    // keeps the last text (only toggles visibility), mirroring the old DOM
    // write which only flipped display.
    showArmHint(text) {
      set({ armHint: { visible: true, text } });
    },

    hideArmHint() {
      set((state) => ({ armHint: { ...state.armHint, visible: false } }));
    },

    setSessionOffers(patch) {
      set((state) => ({ sessionOffers: { ...state.sessionOffers, ...patch } }));
    },

    setLiveCueVisible(visible) {
      set({ liveCueVisible: visible });
    },

    setLiveStatusText(text) {
      set({ liveStatusText: text });
    },

    lapDispose(action, now = Date.now()) {
      const s = get();
      const lap = getLiveAdjustmentsState();
      const next = lapDisposeReducer(lap, action, s.lapCoaching, now, liveCaptureViewSnapshot(s));
      set({ lapCoaching: next });
      const tried = action === 'tried' ? coachingTriedSignal(s.lapCoaching) : null;
      if (tried) recordUsageSignals(getApi(), [tried]);
    },

    resetLapCoaching() {
      lastCoachingShownId = null;
      set({ lapCoaching: getLiveAdjustmentsState().createCoachingState() });
    },

    advanceLapCoaching() {
      const s = get();
      const lap = getLiveAdjustmentsState();
      const snapshot = liveCaptureViewSnapshot(s);
      const now = Date.now();
      const next = lap.advanceCoaching(
        s.lapCoaching,
        lap.allCoachingCandidates(s.liveWindows, s.measurementSource, lapFocusView(snapshot)),
        now,
        lapObservationContext(snapshot),
      );
      set({ lapCoaching: next });
      const { signals, shownId } = coachingAdvanceSignals(s.lapCoaching, next, now, lap.MEANINGFUL_CHANGE_DB, {
        visible: lap.isEnabled(useSettingsStore.getState().settings),
        lastShownId: lastCoachingShownId,
      });
      lastCoachingShownId = shownId;
      recordUsageSignals(getApi(), signals);
    },

    // ── Secondary measurement source (#460) ──────────────────────────────────

    // Set (or clear with '') the preferred device and persist it by NAME so it
    // survives restart and disconnect/reconnect cycles — mirrors setStripLabel's
    // write path (#482). The running stream, if any, is left untouched here;
    // callers drive start/stop separately.
    setSecondaryDeviceName(name) {
      set((state) => ({ secondaryMeasurement: { ...state.secondaryMeasurement, deviceName: name } }));
      void useSettingsStore.getState().updateSettings({ measurementDeviceName: name });
    },

    // Start the secondary stream for the currently-remembered device. Resolving
    // the persisted NAME to a live index can fail (device absent) — that is a
    // surfaced 'disconnected' state with NO API call and NO fallback to the
    // board source, per ADR 0003. #1646: an empty name (no device ever chosen)
    // starts the system default input instead — Analyze's Live default.
    async startSecondaryMeasurement(opts) {
      const { deviceName } = get().secondaryMeasurement;
      const device = measurementDeviceArg(get().devices, deviceName);
      if (device === null) {
        set({
          secondaryMeasurement: { status: 'disconnected', deviceName },
          secondaryWindows: [],
          lastMeasurementChannels: null,
        });
        return;
      }
      set({
        secondaryMeasurement: { status: 'starting', deviceName },
        secondaryWindows: [],
        lastMeasurementChannels: null,
      });
      const result = (await getApi().startMeasurement({
        device,
        windowSecs: opts.windowSecs,
        intervalSecs: opts.intervalSecs,
        ...(opts.channel !== undefined ? { channel: opts.channel } : {}),
      })) as { success: boolean; micAccess?: string; error?: string };
      set((state) => ({ secondaryMeasurement: applyStartResult(state.secondaryMeasurement, result) }));
    },

    // Explicit stop — clears only the running stream and its window buffer, not
    // the persisted device preference (so re-selecting resumes the same device).
    async stopSecondaryMeasurement() {
      await getApi().stopMeasurement();
      set((state) => ({
        secondaryMeasurement: { status: 'off', deviceName: state.secondaryMeasurement.deviceName },
        secondaryWindows: [],
        lastMeasurementChannels: null,
      }));
    },

    // One reconnect-poll tick (#460, #724): re-enumerate devices, and if the
    // remembered device has reappeared, restart the stream via the existing
    // startSecondaryMeasurement action. Mirrors inline-app.js's old
    // startSecondaryReconnectPoll interval body; the setInterval scheduling
    // itself now lives in SecondaryMeasurementPanel.tsx.
    async pollSecondaryReconnect(opts) {
      const result = (await getApi().listDevices()) as ListDevicesResult;
      const view = deviceListView(result);
      set({ devices: view.devices });
      const decision = reconnectDecision(get().secondaryMeasurement, view.devices);
      if (decision.shouldRestart) {
        await get().startSecondaryMeasurement(opts);
      }
      return decision.shouldRestart;
    },

    // Bind the separate measurement-event channel (ADR 0003 namespacing). An
    // unexpected end flags 'disconnected'; error payloads store the error; every
    // channel-carrying tick refreshes lastMeasurementChannels (the EQ pane's
    // meter-cadence Room reading, #460 visual swap); window ticks buffer into
    // secondaryWindows with the same cap as the board buffer.
    bindMeasurementEvents() {
      getApi().onMeasurementEvent((data) => {
        const evt = data as
          | (LiveEvent & { error?: string; measurementEnded?: boolean })
          | { error: string }
          | { measurementEnded: boolean }
          | null;
        if (!evt) return;
        if ((evt as { measurementEnded?: boolean }).measurementEnded) {
          set((state) => ({ secondaryMeasurement: applyStreamEnded(state.secondaryMeasurement, false) }));
          return;
        }
        if ((evt as { error?: string }).error) {
          set({ lastError: (evt as { error: string }).error });
          return;
        }
        const tick = evt as LiveEvent;
        if (tick.channels && tick.channels.length > 0) {
          set({ lastMeasurementChannels: tick.channels });
        }
        if (tick.type === 'window' || typeof (tick as { window?: number }).window === 'number') {
          set((state) => {
            const next = [...state.secondaryWindows, tick];
            if (next.length > LIVE_WINDOWS_CAP) next.shift();
            return { secondaryWindows: next };
          });
        }
      });
    },
  }));
}

export const useLiveCaptureStore = createLiveCaptureStore(getSoundBuddy);
