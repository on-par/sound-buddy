// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Vocal EQ coach panel (#1938, #1939) — shown under Analyze's live arc while
// Settings ▸ Labs ▸ Vocal EQ coach is on. Learn listens to the channel the arc
// draws for LEARN_DURATION_MS, then lists suggested console moves. A result can
// be saved as a singer profile, and recalling a profile makes the next Learn
// target that singer's approved sound. Suggest-only unless Settings ▸ Labs ▸
// Vocal EQ coach: apply to console is on (#1940, ADR-0171): then an explicit
// Apply to console / Undo on console row appears. There is no automatic or
// continuous mode — the console changes only when that button is pressed.

import { useEffect, useState, type JSX } from 'react';
import { useStoreShallow } from '../stores/useStoreShallow';
import { useSettingsStore } from '../stores/settingsStore';
import { useLiveCaptureStore } from '../stores/liveCaptureStore';
import { useConsoleStore } from '../stores/consoleStore';
import { useAnalyzeEntryStore } from '../stores/analyzeEntryStore';
import { bindVocalCoach, useVocalCoachStore } from '../stores/vocalCoachStore';
import { useVocalEqConsoleStore } from '../stores/vocalEqConsoleStore';
import { analyzeBoardOverride } from '../analyze-live-eq';
import { MAX_FINGERPRINT_NAME_LENGTH } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import { coachConsoleEq, LEARN_DURATION_MS } from './coach';
import { coachCurve, coachView, type CoachView } from './coach-view';
import { connectedConsoleIp, consoleWriteView, type ConsoleWriteView } from './console-write-view';

const MS_PER_SECOND = 1000;
/** Same cap the fingerprint builder and main apply to a singer or mic label. */
const MAX_LABEL_LENGTH = MAX_FINGERPRINT_NAME_LENGTH;
/** How often the Learn progress bar repaints. */
const PROGRESS_REPAINT_MS = 250;
export const VOCAL_COACH_TITLE = 'Vocal EQ coach';
export const VOCAL_COACH_SUBTITLE = 'Statistics and EQ curves on this computer. Nothing is changed on your console.';
export const VOCAL_COACH_WRITE_SUBTITLE =
  'Statistics and EQ curves on this computer. Your console changes only when you press Apply to console.';
export const LEARN_BUTTON_COPY = `Learn vocal (${LEARN_DURATION_MS / MS_PER_SECOND} s)`;

export interface VocalEqCoachViewProps {
  view: CoachView;
  name: string;
  mic: string;
  onLearn(): void;
  onFinish(): void;
  onCancel(): void;
  onSelectProfile(id: string): void;
  onTogglePostEq(on: boolean): void;
  onName(v: string): void;
  onMic(v: string): void;
  onSave(): void;
  onDelete(): void;
  /** null while Settings ▸ Labs ▸ Vocal EQ coach: apply to console is off. */
  consoleWrite: ConsoleWriteView | null;
  onPickConsoleChannel(channel: number | null): void;
  onApplyToConsole(): void;
  onUndoOnConsole(): void;
}

function ConsoleWriteRow(p: Pick<VocalEqCoachViewProps, 'onPickConsoleChannel' | 'onApplyToConsole' | 'onUndoOnConsole'> & { cw: ConsoleWriteView }): JSX.Element {
  const cw = p.cw;
  return (
    <div className="vocal-coach-console">
      {cw.relativeNote && <p className="vocal-coach-note">{cw.relativeNote}</p>}
      {cw.showApply && <>
        <select
          id="vocal-coach-console-channel"
          aria-label="Console channel to apply to"
          value={cw.selectedChannel}
          /* c8 ignore next -- change dispatch, no jsdom */
          onChange={(e) => p.onPickConsoleChannel(e.target.value === '' ? null : Number(e.target.value))}
        >
          {cw.channelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <button
          type="button"
          id="vocal-coach-apply"
          className="btn btn-primary sm"
          disabled={cw.applyDisabledReason !== null}
          title={cw.applyDisabledReason ?? undefined}
          onClick={p.onApplyToConsole}
        >{cw.applyLabel}</button>
      </>}
      {cw.showUndo && (
        <button
          type="button"
          id="vocal-coach-undo"
          className="btn btn-secondary sm"
          disabled={cw.undoDisabledReason !== null}
          title={cw.undoDisabledReason ?? undefined}
          onClick={p.onUndoOnConsole}
        >{cw.undoLabel}</button>
      )}
      {cw.showApply && cw.applyDisabledReason && <p className="vocal-coach-console-reason">{cw.applyDisabledReason}</p>}
      {cw.message && <p className="vocal-coach-console-message">{cw.message}</p>}
      {cw.error && <p className="vocal-coach-error" role="alert">{cw.error}</p>}
    </div>
  );
}

export function VocalEqCoachView(p: VocalEqCoachViewProps): JSX.Element {
  const v = p.view;
  return (
    <section className="vocal-coach" aria-label={VOCAL_COACH_TITLE}>
      <header className="vocal-coach-head">
        <span className="vocal-coach-title">{VOCAL_COACH_TITLE}</span>
        <span className="vocal-coach-sub">{p.consoleWrite ? VOCAL_COACH_WRITE_SUBTITLE : VOCAL_COACH_SUBTITLE}</span>
      </header>
      <div className="vocal-coach-controls">
        <label className="vocal-coach-field">
          Target
          <select
            id="vocal-coach-profile"
            value={v.selectedProfileId}
            /* c8 ignore next -- change dispatch, no jsdom */
            onChange={(e) => p.onSelectProfile(e.target.value)}
          >
            {v.profileOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        <label className="vocal-coach-check">
          <input
            type="checkbox"
            id="vocal-coach-post-eq"
            checked={v.captureIsPostEq}
            /* c8 ignore next -- change dispatch, no jsdom */
            onChange={(e) => p.onTogglePostEq(e.target.checked)}
          />
          Capture is after the channel EQ{v.hasConsoleEq ? ' (console EQ read)' : ''}
        </label>
        {v.status === 'learning'
          ? <>
            <button type="button" id="vocal-coach-finish" className="btn btn-secondary sm" onClick={p.onFinish}>Finish now</button>
            <button type="button" id="vocal-coach-cancel" className="btn btn-secondary sm" onClick={p.onCancel}>Cancel</button>
          </>
          : <button type="button" id="vocal-coach-learn" className="btn btn-primary sm" onClick={p.onLearn}>{LEARN_BUTTON_COPY}</button>}
      </div>
      {v.status === 'learning' && (
        <div className="vocal-coach-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v.progressPct}>
          <div className="vocal-coach-progress-fill" style={{ width: `${v.progressPct}%` }} />
        </div>
      )}
      {v.notice && <p className="vocal-coach-notice">{v.notice}</p>}
      {v.status === 'result' && (
        <>
          {v.driftNote && <p className="vocal-coach-drift">{v.driftNote}</p>}
          {v.summary && <p className="vocal-coach-summary">{v.summary}</p>}
          {v.modeNote && <p className="vocal-coach-note">{v.modeNote}</p>}
          <ol className="vocal-coach-moves">
            {v.lines.map((l) => (
              <li key={l.label}>
                <span className="vocal-coach-move-label">{l.label}</span>
                <span className="vocal-coach-move-value">{l.value}</span>
                <span className="vocal-coach-move-why">{l.why}</span>
              </li>
            ))}
          </ol>
        </>
      )}
      {(v.canSave || v.canDelete) && (
        <div className="vocal-coach-save">
          {v.canSave && <>
            <input
              id="vocal-coach-name"
              placeholder="Singer"
              maxLength={MAX_LABEL_LENGTH}
              value={p.name}
              /* c8 ignore next -- change dispatch, no jsdom */
              onChange={(e) => p.onName(e.target.value)}
            />
            <input
              id="vocal-coach-mic"
              placeholder="Mic"
              maxLength={MAX_LABEL_LENGTH}
              value={p.mic}
              /* c8 ignore next -- change dispatch, no jsdom */
              onChange={(e) => p.onMic(e.target.value)}
            />
            <button type="button" id="vocal-coach-save" className="btn btn-secondary sm" onClick={p.onSave}>Save singer profile</button>
          </>}
          {v.canDelete && (
            <button type="button" id="vocal-coach-delete" className="btn btn-secondary sm" onClick={p.onDelete}>Delete profile</button>
          )}
        </div>
      )}
      {v.saveError && <p className="vocal-coach-error" role="alert">{v.saveError}</p>}
      {p.consoleWrite?.visible && (
        <ConsoleWriteRow
          cw={p.consoleWrite}
          onPickConsoleChannel={p.onPickConsoleChannel}
          onApplyToConsole={p.onApplyToConsole}
          onUndoOnConsole={p.onUndoOnConsole}
        />
      )}
    </section>
  );
}

const NO_PROFILES: never[] = [];

export default function VocalEqCoach({ source }: { source: 'room' | 'board' }): JSX.Element | null {
  const settings = useStoreShallow(useSettingsStore, (s) => ({
    enabled: s.settings?.vocalAutoEqEnabled === true,
    profiles: s.settings?.vocalProfiles ?? NO_PROFILES,
    writeEnabled: s.settings?.vocalAutoEqConsoleWriteEnabled === true,
    consentGranted: s.settings?.consoleNetworkConsentGranted === true,
  }));
  const write = useStoreShallow(useVocalEqConsoleStore, (s) => ({
    channel: s.channel,
    status: s.status,
    undoTarget: s.undoTarget,
    message: s.message,
    error: s.error,
  }));
  const deskIp = useStoreShallow(useConsoleStore, (s) => connectedConsoleIp(s));
  const channelNames = useStoreShallow(useConsoleStore, (s) => s.liveChannels);
  const coach = useStoreShallow(useVocalCoachStore, (s) => ({
    phase: s.phase,
    startedAt: s.startedAt,
    outcome: s.outcome,
    selectedProfileId: s.selectedProfileId,
    captureIsPostEq: s.captureIsPostEq,
    saveError: s.saveError,
  }));
  const listenChannel = useStoreShallow(useAnalyzeEntryStore, (s) => s.listenChannel);
  const hasConsoleEq = useStoreShallow(useConsoleStore, (s) => coachConsoleEq(s.liveStripDetail, listenChannel) !== null);
  const [now, setNow] = useState(() => Date.now());
  const [name, setName] = useState('');
  const [mic, setMic] = useState('');

  /* c8 ignore start -- store subscription + repaint timer wiring; effects do
     not run under renderToString. bindVocalCoach and coachCurve, which hold
     the logic, are unit-tested. */
  useEffect(() => {
    if (!settings.enabled) return undefined;
    return bindVocalCoach(useVocalCoachStore, {
      subscribe: (l) => useLiveCaptureStore.subscribe(l),
      readCurve: () => {
        const live = useLiveCaptureStore.getState();
        return coachCurve({
          source,
          roomChannels: live.lastMeasurementChannels,
          boardChannel: analyzeBoardOverride(live.lastLiveChannels, live.channelConfig, live.measurementSource)?.ch ?? null,
        });
      },
      now: () => Date.now(),
    });
  }, [settings.enabled, source]);

  useEffect(() => {
    if (coach.phase !== 'learning') return undefined;
    const t = setInterval(() => setNow(Date.now()), PROGRESS_REPAINT_MS);
    return () => clearInterval(t);
  }, [coach.phase]);
  /* c8 ignore stop */

  if (!settings.enabled) return null;
  const view = coachView({ ...coach, profiles: settings.profiles, now, hasConsoleEq });
  const suggestion = coach.outcome?.kind === 'ok' ? coach.outcome.suggestion : null;
  const consoleWrite = settings.writeEnabled
    ? consoleWriteView({
      ...write,
      writeEnabled: true,
      consentGranted: settings.consentGranted,
      connectedIp: deskIp,
      suggestionMode: suggestion?.mode ?? null,
      channelNames,
    })
    : null;
  const st = () => useVocalCoachStore.getState();
  /* c8 ignore start -- handler closures, dispatched only by clicks (no jsdom). */
  const wst = () => useVocalEqConsoleStore.getState();
  return (
    <VocalEqCoachView
      view={view}
      name={name}
      mic={mic}
      onLearn={() => { const t = Date.now(); setNow(t); st().start(t); }}
      onFinish={() => st().finish()}
      onCancel={() => st().cancel()}
      onSelectProfile={(id) => st().selectProfile(id === '' ? null : id)}
      onTogglePostEq={(on) => st().setCaptureIsPostEq(on)}
      onName={setName}
      onMic={setMic}
      onSave={() => { void st().saveProfile(name, mic); }}
      onDelete={() => { const id = st().selectedProfileId; if (id) void st().deleteProfile(id); }}
      consoleWrite={consoleWrite}
      onPickConsoleChannel={(ch) => wst().setChannel(ch)}
      onApplyToConsole={() => { if (deskIp && suggestion) void wst().apply(deskIp, suggestion); }}
      onUndoOnConsole={() => { void wst().undo(); }}
    />
  );
  /* c8 ignore stop */
}
