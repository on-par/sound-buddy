// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Soundcheck panel (ADR-0176): setup, per channel progress, recommendation
// cards, the arm control, and revert. view.ts decides what shows and why a
// control is disabled; main rechecks everything. Every console change is
// requested by id. The recording, output device and loop come from the Session
// tab's store, so both tabs play the same recording.

import { useEffect, useState, type JSX } from 'react';
import type { SoundcheckMode } from '../../../electron/ipc/virtual-soundcheck-contract';
import type { RecordedSessionSummary } from '../../../electron/ipc/api';
import type { SoundcheckOutputDevice } from '../soundcheck-panel';
import { errorCode } from '../input-level';
import { useStoreShallow } from '../stores/useStoreShallow';
import { useConsoleStore } from '../stores/consoleStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSoundcheckStore } from '../stores/soundcheckStore';
import { useVirtualSoundcheckStore, type VirtualSoundcheckStore } from '../stores/virtualSoundcheckStore';
import * as copy from './copy';
import {
  confirmAllPicks,
  soundcheckView,
  startRequest,
  type MappingPicks,
  type RecommendationView,
  type SoundcheckView,
  type SoundcheckViewInput,
  type StripView,
} from './view';
import './virtual-soundcheck.css';

const COUNTDOWN_REPAINT_MS = 1000;
const NO_TRACKS: never[] = [];
const NO_PICKS: MappingPicks = {};
const MODES: readonly SoundcheckMode[] = ['suggest', 'apply'];

export interface SetupState {
  sessionDir: string | null;
  recordings: readonly RecordedSessionSummary[];
  devices: readonly SoundcheckOutputDevice[];
  selectedDevice: string;
  looping: boolean;
}

export interface PanelActions {
  loadRecording(sessionDir: string): void;
  browse(): void;
  selectDevice(value: string): void;
  toggleLoop(): void;
  pickChannel(trackIndex: number, channel: number | null): void;
  confirmAll(): void;
  setMode(mode: SoundcheckMode): void;
  start(): void;
  stop(): void;
  requestArm(): void;
  confirmArm(): void;
  cancelArm(): void;
  lock(): void;
  measure(target: StripView['target']): void;
  stopStrip(target: StripView['target']): void;
  revertStrip(target: StripView['target']): void;
  revertSession(): void;
  apply(stepId: string): void;
}

/** A button that carries its own reason while it waits. */
function ReasonButton(p: {
  className: string;
  label: string;
  accessibleLabel?: string;
  reason: string | null;
  onClick(): void;
}): JSX.Element {
  return (
    <button
      type="button"
      className={`btn sm ${p.className}`}
      aria-label={p.accessibleLabel}
      disabled={p.reason !== null}
      title={p.reason ?? undefined}
      onClick={p.onClick}
    >{p.label}</button>
  );
}

function SetupSection({ view, setup, actions }: { view: SoundcheckView; setup: SetupState; actions: PanelActions }): JSX.Element {
  const locked = view.setupLockedReason !== null;
  const lockedTitle = view.setupLockedReason ?? undefined;
  const { sessionDir } = setup;
  const listed = setup.recordings.some((r) => r.sessionDir === sessionDir);
  return (
    <section className="vsc-setup" aria-label={copy.SETUP_TITLE}>
      <h3 className="vsc-heading">{copy.SETUP_TITLE}</h3>
      <div className="vsc-field">
        <label htmlFor="vsc-recording">{copy.SESSION_LABEL}</label>
        <div className="vsc-field-row">
          <select
            id="vsc-recording"
            value={sessionDir ?? ''}
            disabled={locked}
            title={lockedTitle}
            onChange={(e) => actions.loadRecording(e.target.value)}
          >
            <option value="" disabled>{copy.SESSION_PLACEHOLDER}</option>
            {sessionDir !== null && !listed && <option value={sessionDir}>{sessionDir.split('/').pop()}</option>}
            {setup.recordings.map((r) => <option key={r.sessionDir} value={r.sessionDir}>{r.name}</option>)}
          </select>
          <ReasonButton className="btn-secondary" label={copy.BROWSE_BUTTON} reason={view.setupLockedReason} onClick={actions.browse} />
        </div>
      </div>
      <div className="vsc-field">
        <label htmlFor="vsc-output">{copy.OUTPUT_LABEL}</label>
        <select
          id="vsc-output"
          value={setup.selectedDevice}
          disabled={locked}
          title={lockedTitle}
          onChange={(e) => actions.selectDevice(e.target.value)}
        >
          <option value="">{copy.DEFAULT_OUTPUT}</option>
          {setup.devices.map((d) => <option key={d.index} value={String(d.index)}>{d.name}</option>)}
        </select>
      </div>
      <label className="vsc-check">
        <input
          type="checkbox"
          id="vsc-loop"
          checked={setup.looping}
          disabled={locked || sessionDir === null}
          title={lockedTitle ?? (sessionDir === null ? copy.NEEDS_RECORDING : undefined)}
          onChange={actions.toggleLoop}
        />
        {copy.LOOP_LABEL}
      </label>
      <dl className="vsc-status">
        <dt>{copy.MEASUREMENT_LABEL}</dt>
        <dd>{view.measurementStatus}</dd>
        <dt>{copy.CONSOLE_LABEL}</dt>
        <dd className={view.consoleOnline ? 'vsc-online' : undefined}>{view.consoleStatus}</dd>
      </dl>
      {view.mapping.length > 0 && (
        <div className="vsc-mapping">
          <div className="vsc-mapping-head">
            <h4 className="vsc-subheading">{copy.MAPPING_TITLE}</h4>
            {view.canConfirmAll && (
              <button type="button" className="btn btn-ghost sm" onClick={actions.confirmAll}>{copy.CONFIRM_ALL_BUTTON}</button>
            )}
          </div>
          {view.assumedNote && <p className="vsc-assumed-note">{view.assumedNote}</p>}
          <table>
            <colgroup><col /><col className="vsc-col-channel" /><col /><col className="vsc-col-match" /></colgroup>
            <thead>
              <tr>
                <th scope="col">{copy.TRACK_HEADING}</th>
                <th scope="col">{copy.CHANNEL_HEADING}</th>
                <th scope="col">{copy.ROLE_HEADING}</th>
                <th scope="col">{copy.MATCH_HEADING}</th>
              </tr>
            </thead>
            <tbody>
              {view.mapping.map((m) => (
                <tr key={m.trackIndex} data-assumed={m.assumed}>
                  <td>{m.trackLabel}</td>
                  <td>
                    <select
                      aria-label={copy.channelSelectLabel(m.trackLabel)}
                      value={m.channel === null ? '' : String(m.channel)}
                      disabled={locked}
                      title={lockedTitle}
                      onChange={(e) => actions.pickChannel(m.trackIndex, e.target.value === '' ? null : Number(e.target.value))}
                    >
                      {view.channelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </td>
                  <td>{m.roleLabel}</td>
                  <td>
                    <span className="vsc-match">{m.matchLabel}</span>
                    {m.assumed && !locked && (
                      <button
                        type="button"
                        className="btn btn-secondary sm"
                        aria-label={copy.confirmLabel(m.trackLabel)}
                        onClick={() => actions.pickChannel(m.trackIndex, m.channel)}
                      >{copy.CONFIRM_BUTTON}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!view.sessionActive && (
        <>
          <ReasonButton className="btn-primary" label={view.startLabel} reason={view.startDisabledReason} onClick={actions.start} />
          {view.startDisabledReason && <p className="vsc-reason">{view.startDisabledReason}</p>}
        </>
      )}
    </section>
  );
}

function ControlBar({ view, actions }: { view: SoundcheckView; actions: PanelActions }): JSX.Element {
  const { arm } = view;
  return (
    <div className="vsc-bar" data-armed={arm.armed}>
      <fieldset className="vsc-modes" title={view.modeLockedReason ?? undefined}>
        <legend>{copy.MODE_TITLE}</legend>
        {MODES.map((mode) => {
          const reason = mode === 'apply' ? view.applyModeDisabledReason : view.modeLockedReason;
          return (
            <label key={mode} title={reason ?? undefined}>
              <input
                type="radio"
                name="vsc-mode"
                value={mode}
                checked={view.mode === mode}
                disabled={reason !== null}
                onChange={() => actions.setMode(mode)}
              />
              {copy.MODE_LABELS[mode]}
            </label>
          );
        })}
      </fieldset>
      {arm.visible && (
        <div className="vsc-arm">
          {arm.armed && (
            <span className="vsc-armed">
              <strong role="status">{copy.ARMED_COPY}</strong>
              {arm.countdown && <span className="vsc-countdown">{arm.countdown}</span>}
            </span>
          )}
          {arm.snapshotRunning && (
            <span className="vsc-snapshot">
              <span role="status">{copy.ARMING_COPY}</span>
              <progress aria-label={copy.SNAPSHOT_PROGRESS_LABEL} />
            </span>
          )}
          {arm.showLock
            ? <button type="button" className="btn btn-secondary sm" onClick={actions.lock}>{arm.snapshotRunning ? copy.CANCEL_ARMING_BUTTON : copy.LOCK_BUTTON}</button>
            : <ReasonButton className="btn-primary" label={copy.ARM_BUTTON} reason={arm.disabledReason} onClick={actions.requestArm} />}
        </div>
      )}
      <div className="vsc-bar-end">
        <ReasonButton className="btn-secondary" label={copy.REVERT_SESSION_BUTTON} reason={view.revertSessionDisabledReason} onClick={actions.revertSession} />
        <ReasonButton className="btn-danger" label={copy.STOP_SESSION_BUTTON} reason={view.stopDisabledReason} onClick={actions.stop} />
      </div>
      {arm.visible && !arm.showLock && arm.disabledReason && <p className="vsc-reason">{arm.disabledReason}</p>}
      {view.modeLockedReason === null && view.applyModeDisabledReason && <p className="vsc-reason">{view.applyModeDisabledReason}</p>}
    </div>
  );
}

function RecommendationCard({ rec, strip, actions }: { rec: RecommendationView; strip: string; actions: PanelActions }): JSX.Element {
  return (
    <li className="vsc-rec">
      <div className="vsc-rec-head">
        <span className="vsc-rec-title">{rec.title}</span>
        <span className="vsc-rec-basis">{rec.basis}</span>
        <span className="vsc-badge">{rec.status}</span>
      </div>
      <dl className="vsc-rec-body">
        <dt>{copy.PREDICTED_LABEL}</dt>
        <dd>
          <ul className="vsc-changes">
            {rec.changes.map((c) => (
              <li key={c.label}><span>{c.label}</span><span className="vsc-value">{c.value}</span></li>
            ))}
          </ul>
        </dd>
        <dt>{copy.MEASURED_LABEL}</dt>
        <dd>{rec.measured}</dd>
      </dl>
      {rec.showApply && (
        <div className="vsc-rec-foot">
          <ReasonButton
            className="btn-primary"
            label={rec.applyLabel}
            accessibleLabel={copy.actionLabel(rec.applyLabel, copy.cardName(strip, rec.title))}
            reason={rec.applyDisabledReason}
            onClick={() => actions.apply(rec.stepId)}
          />
          {rec.applyDisabledReason && <p className="vsc-reason">{rec.applyDisabledReason}</p>}
        </div>
      )}
    </li>
  );
}

function Strip({ strip, actions }: { strip: StripView; actions: PanelActions }): JSX.Element {
  const revertLabel = 'channel' in strip.target ? copy.REVERT_CHANNEL_BUTTON : copy.REVERT_FX_BUTTON;
  return (
    <li className="vsc-strip" data-active={strip.active}>
      <div className="vsc-strip-head">
        <h4 className="vsc-strip-title">{strip.title}</h4>
        {strip.role && <span className="vsc-role">{strip.role}</span>}
        <span className="vsc-activity">{strip.activity}</span>
        {strip.verdict && <span className="vsc-badge">{strip.verdict}</span>}
        <div className="vsc-strip-actions">
          {strip.showStop
            ? <button type="button" className="btn btn-danger sm" aria-label={copy.actionLabel(copy.STOP_BUTTON, strip.title)} onClick={() => actions.stopStrip(strip.target)}>{copy.STOP_BUTTON}</button>
            : strip.showMeasure && (
              <ReasonButton
                className="btn-secondary"
                label={copy.MEASURE_BUTTON}
                accessibleLabel={copy.actionLabel(copy.MEASURE_BUTTON, strip.title)}
                reason={strip.measureDisabledReason}
                onClick={() => actions.measure(strip.target)}
              />
            )}
          <ReasonButton
            className="btn-secondary"
            label={revertLabel}
            accessibleLabel={copy.actionLabel(revertLabel, strip.title)}
            reason={strip.revertDisabledReason}
            onClick={() => actions.revertStrip(strip.target)}
          />
        </div>
      </div>
      {strip.stages.length > 0 && (
        <ol className="vsc-stages" aria-label={copy.stageProgressLabel(strip.title)}>
          {strip.stages.map((s) => (
            <li key={s.stage} data-progress={s.progress} title={s.progressLabel}>
              {s.label}<span className="vsc-sr">{s.progressLabel}</span>
            </li>
          ))}
        </ol>
      )}
      {strip.error && <p className="vsc-error" role="alert">{strip.error}</p>}
      {strip.recommendations.length > 0
        ? (
          <ul className="vsc-recs">
            {strip.recommendations.map((r) => <RecommendationCard key={r.stepId} rec={r} strip={strip.title} actions={actions} />)}
          </ul>
        )
        : strip.showMeasure && <p className="vsc-empty">{copy.RECOMMENDATIONS_EMPTY}</p>}
      {strip.kept.length > 0 && (
        <div className="vsc-kept">
          <span>{copy.KEPT_TITLE}</span>
          <ul className="vsc-changes">
            {strip.kept.map((k) => <li key={k.label}><span>{k.label}</span><span className="vsc-value">{k.value}</span></li>)}
          </ul>
        </div>
      )}
    </li>
  );
}

function ArmDialog({ view, actions }: { view: SoundcheckView; actions: PanelActions }): JSX.Element {
  return (
    <div className="rig-dialog" role="dialog" aria-modal="true" aria-labelledby="vsc-arm-title">
      <div className="rig-dialog-card vsc-arm-card">
        <h2 id="vsc-arm-title" className="rig-dialog-title">{copy.ARM_DIALOG_TITLE}</h2>
        {copy.ARM_DIALOG_BODY.map((line) => <p key={line} className="rig-dialog-msg">{line}</p>)}
        {view.arm.disabledReason && <p className="vsc-reason">{view.arm.disabledReason}</p>}
        <div className="rig-dialog-actions">
          <button type="button" className="btn btn-secondary sm" autoFocus onClick={actions.cancelArm}>{copy.ARM_CANCEL_BUTTON}</button>
          <ReasonButton className="btn-primary" label={copy.ARM_CONFIRM_BUTTON} reason={view.arm.disabledReason} onClick={actions.confirmArm} />
        </div>
      </div>
    </div>
  );
}

export interface VirtualSoundcheckPanelViewProps {
  /** null while the API is absent: the panel then renders no controls at all. */
  view: SoundcheckView | null;
  setup: SetupState;
  errors: readonly string[];
  actions: PanelActions;
}

export function VirtualSoundcheckPanelView({ view, setup, errors, actions }: VirtualSoundcheckPanelViewProps): JSX.Element {
  return (
    <section className="vsc-panel" aria-label={copy.PANEL_TITLE}>
      <header className="vsc-head">
        <h2>{copy.PANEL_TITLE}</h2>
        <p>{copy.PANEL_SUBTITLE}</p>
      </header>
      {view === null
        ? <p className="vsc-empty">{copy.UNAVAILABLE_COPY}</p>
        : (
          <>
            <ControlBar view={view} actions={actions} />
            {errors.map((e) => <p key={e} className="vsc-error" role="alert">{e}</p>)}
            {view.autoMixRunning && <p className="vsc-note" role="status">{copy.AUTO_MIX_RUNNING}</p>}
            <div className="vsc-body">
              <SetupSection view={view} setup={setup} actions={actions} />
              <div className="vsc-main">
                <section aria-label={copy.CHANNELS_TITLE}>
                  <h3 className="vsc-heading">{copy.CHANNELS_TITLE}</h3>
                  {view.channels.length === 0
                    ? <p className="vsc-empty">{copy.CHANNELS_EMPTY}</p>
                    : <ul className="vsc-strips">{view.channels.map((s) => <Strip key={s.key} strip={s} actions={actions} />)}</ul>}
                </section>
                {view.fxReturns.length > 0 && (
                  <section aria-label={copy.FX_RETURNS_TITLE}>
                    <h3 className="vsc-heading">{copy.FX_RETURNS_TITLE}</h3>
                    <ul className="vsc-strips">{view.fxReturns.map((s) => <Strip key={s.key} strip={s} actions={actions} />)}</ul>
                  </section>
                )}
              </div>
            </div>
            {view.arm.dialogOpen && <ArmDialog view={view} actions={actions} />}
          </>
        )}
    </section>
  );
}

/** Everything the view model needs, read live so a click never acts on an old render. */
export function readViewInput(store: VirtualSoundcheckStore, now: number): SoundcheckViewInput {
  const s = store.getState();
  const recording = useSoundcheckStore.getState();
  const desk = useConsoleStore.getState();
  return {
    session: s.session,
    modeChoice: s.modeChoice,
    sessionDir: recording.sessionDir,
    tracks: recording.manifest?.tracks ?? NO_TRACKS,
    picks: s.picksDir === recording.sessionDir ? s.picks : NO_PICKS,
    consentGranted: useSettingsStore.getState().settings?.consoleNetworkConsentGranted === true,
    selectedIp: desk.selectedIp,
    consoleName: desk.identity?.name ?? null,
    liveStateStatus: desk.liveStateStatus,
    linkStatus: desk.link.status,
    consoleChannels: desk.liveChannels,
    pending: s.pending,
    armDialogOpen: s.armDialogSessionId !== null && s.armDialogSessionId === s.session?.sessionId,
    now,
  };
}

/** Identifiers and codes only, never a message or a path. */
function warn(action: string, code: string): void {
  console.warn('virtual-soundcheck-panel', { action, code });
}

export function createPanelActions(store: VirtualSoundcheckStore): PanelActions {
  const vsc = () => store.getState();
  const recording = () => useSoundcheckStore.getState();
  const setPicks = (change: (input: SoundcheckViewInput) => MappingPicks) => {
    const input = readViewInput(store, Date.now());
    if (input.sessionDir === null) warn('set-picks', 'no-recording');
    else vsc().setPicks(input.sessionDir, change(input));
  };
  const onChannel = (action: string, target: StripView['target'], send: (channel: number) => void) => {
    if ('channel' in target) send(target.channel);
    else warn(action, 'no-channel');
  };
  return {
    loadRecording: (dir) => void loadSetup(store, 'load-recording', () => recording().loadSession(dir)),
    browse: () => void loadSetup(store, 'choose-recording', () => recording().chooseSession()),
    selectDevice: (value) => recording().selectDevice(value),
    toggleLoop: () => recording().toggleLoop(),
    pickChannel: (trackIndex, channel) => setPicks((input) => ({ ...input.picks, [trackIndex]: channel })),
    confirmAll: () => setPicks((input) => confirmAllPicks(input.tracks, input.picks)),
    setMode: (mode) => vsc().setMode(mode),
    start: () => {
      const request = startRequest(readViewInput(store, Date.now()));
      if (request) void vsc().startSession(request);
      else warn('start-session', 'no-recording');
    },
    stop: () => void vsc().stopSession(),
    requestArm: () => void vsc().requestArm(),
    confirmArm: () => void vsc().confirmArm(),
    cancelArm: () => vsc().cancelArm(),
    lock: () => void vsc().disarm(),
    measure: (target) => onChannel('measure', target, (channel) => void vsc().measureChannel(channel)),
    stopStrip: (target) => onChannel('stop-channel', target, (channel) => void vsc().stopChannel(channel)),
    revertStrip: (target) => {
      if ('channel' in target) void vsc().revertChannel(target.channel);
      else void vsc().revertFxReturn(target.fxReturn);
    },
    revertSession: () => void vsc().revertSession(),
    apply: (stepId) => void vsc().applyStep(stepId),
  };
}

/** Runs a recording or device load whose store action can reject. */
export async function loadSetup(store: VirtualSoundcheckStore, action: string, load: () => Promise<unknown>): Promise<void> {
  try {
    await load();
  } catch (err) {
    warn(action, errorCode(err));
    store.setState({ requestError: copy.SETUP_FAILED_COPY });
  }
}

export default function VirtualSoundcheckPanel({
  store = useVirtualSoundcheckStore,
}: { store?: VirtualSoundcheckStore }): JSX.Element {
  const own = useStoreShallow(store, (s) => s);
  const loaded = useStoreShallow(useSoundcheckStore, (s) => ({
    sessionDir: s.sessionDir,
    recordings: s.recordedSessions,
    devices: s.devices,
    selectedDevice: s.selectedDevice,
    looping: s.looping,
  }));
  const recordingError = useStoreShallow(useSoundcheckStore, (s) => s.statusMessage);
  // Subscriptions for readViewInput, which reads these stores directly.
  useStoreShallow(useSoundcheckStore, (s) => s.manifest);
  useStoreShallow(useConsoleStore, (s) => [s.selectedIp, s.identity, s.liveStateStatus, s.link, s.liveChannels]);
  const settings = useStoreShallow(useSettingsStore, (s) => s.settings);
  // While a session runs, main's recording is the truth, even if the Session tab loads another.
  const sessionDir = own.session?.sessionId ? own.session.sessionDir : loaded.sessionDir;
  const [actions] = useState(() => createPanelActions(store));
  const [now, setNow] = useState(() => Date.now());
  const relockAt = own.session?.relockAt ?? null;

  /* c8 ignore start -- effects do not run under renderToString. The store and
     loadSetup hold the logic and are unit-tested; the rest is timer and
     listener wiring. */
  // Read again when a setting changes, because main reads the Labs setting.
  useEffect(() => { void store.getState().connect(); }, [store, settings]);
  useEffect(() => {
    if (!own.available) return;
    const recording = useSoundcheckStore.getState();
    void loadSetup(store, 'load-recordings', () => recording.loadRecordedSessions());
    if (!recording.devicesLoaded) void loadSetup(store, 'load-devices', () => recording.loadDevices());
  }, [store, own.available]);
  useEffect(() => {
    if (relockAt === null) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_REPAINT_MS);
    return () => clearInterval(timer);
  }, [relockAt]);
  useEffect(() => {
    if (own.armDialogSessionId === null) return undefined;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') store.getState().cancelArm(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [store, own.armDialogSessionId]);
  /* c8 ignore stop */

  const view = own.available ? soundcheckView(readViewInput(store, now)) : null;
  const errors = [...new Set([own.requestError, view?.error, recordingError])].filter((e): e is string => !!e);
  return <VirtualSoundcheckPanelView view={view} setup={{ ...loaded, sessionDir }} errors={errors} actions={actions} />;
}
