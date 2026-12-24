// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import type { JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useConsoleStore, type ConsoleIdentityStatus } from './stores/consoleStore';
import { useMixerStore } from './stores/mixerStore';
import { useSettingsStore } from './stores/settingsStore';
import { useMixerAssistStore } from './stores/mixerAssistStore';
import { railAssistView } from './mixer/assist-view';
import { isSmartMixingEnabled } from './simple-mode';
import { isSupportedConsoleModel, supportedConsolesLabel } from './mixer/console-support';
import type { ProposedMoves } from './mixer/proposed-moves';
import { selectAttention, attentionForLink } from './mixer/attention';
import {
  boardTiles,
  calmChecks,
  cardView,
  dockView,
  queuedPill,
  railView,
  sermonBanner,
  channelLabel,
  linkNotice,
  toolbarView,
  type CardContext,
  type DockContext,
} from './mixer/view-model';
import { busRoutes } from './mixer/routing';
import { MixerBoard, MixerBuses, MixerCalm, MixerRouting, MixerSermonBanner, MixerToolbar, SermonQuietPill } from './mixer/MixerViews';
import { formatFreq, ringCandidates } from './mixer/room-ring';
import { MixerCard } from './mixer/MixerCard';
import { MixerDock } from './mixer/MixerDock';
import { MixerRail } from './mixer/MixerRail';
import { MixerInspector } from './mixer/MixerInspector';
import { MixerConsole } from './mixer/MixerConsole';
import { consoleSurfaceView, onceLogger } from './mixer/console-surface';
import { inspectorView } from './mixer/inspector';
import { peakAvgFact, peakToAverageDb } from './mixer/peak-average';
import { DEFAULT_MIXER_ATTENTION_CAP, MIXER_ATTENTION_CAPS, type ConsoleIdentityDto } from '../../electron/ipc/api';

// #1843: the Mixer is a digital-mixer channel view with its own connect path.
// The Console tab stays behind the `console` flag, so nothing here may send
// the user there. Copy names a digital mixer / console, never one model; the
// detected model is named once a console answers.
export const MIXER_NO_CONSOLE_TITLE = 'No console selected';
export const MIXER_NO_CONSOLE_BODY =
  'Scan the network for your digital mixer, or enter its IP address. The Mixer reads the console and never changes it.';
export const MIXER_SCAN_LABEL = 'Scan for console';
export const MIXER_SCANNING_LABEL = 'Scanning…';
export const MIXER_SCAN_EMPTY =
  'No console answered the scan. Check it is powered on and on this network, or enter its IP address below.';
export const MIXER_MANUAL_IP_LABEL = 'Console IP address';
export const MIXER_MANUAL_IP_SUBMIT = 'Connect';
export const MIXER_IDENTITY_LOADING = 'Reading the console…';
export const MIXER_NOT_SUPPORTED_TAG = 'not supported yet';
export const MIXER_UNSUPPORTED_TITLE = 'This console is not supported yet';
export const MIXER_CHOOSE_ANOTHER = 'Choose another console';
export const MIXER_CHANGE_CONSOLE = 'Change console';
export const MIXER_RANKED_COPY = 'ranked by severity';

/** Honest unsupported-model copy: leads with the model the console reported,
 *  then lists the families the Mixer can read today. */
export function mixerUnsupportedBody(model: string): string {
  return `Sound Buddy found a ${model}, but the Mixer cannot read that model yet. Consoles it reads today: ${supportedConsolesLabel()}.`;
}

export type MixerScreen = 'connect' | 'unsupported' | 'board';

/** Which Mixer screen the console store's selection calls for. A selection
 *  whose identity was never read (idle) still shows the board, as before. */
export function mixerScreen(con: {
  selectedIp: string | null;
  identityStatus: ConsoleIdentityStatus;
  identity: Pick<ConsoleIdentityDto, 'model'> | null;
}): MixerScreen {
  if (!con.selectedIp || con.identityStatus === 'loading' || con.identityStatus === 'error') return 'connect';
  if (con.identity && !isSupportedConsoleModel(con.identity.model)) return 'unsupported';
  return 'board';
}

const NO_MOVES: ProposedMoves = {};

/** One warn line per unreadable console EQ band for the session. */
const warnConsoleSurface = onceLogger((line) => console.warn(line));

function MixerConnect(): JSX.Element {
  const s = useStoreShallow(useConsoleStore, (st) => ({
    scanStatus: st.scanStatus,
    found: st.found,
    scanError: st.scanError,
    selectedIp: st.selectedIp,
    identityStatus: st.identityStatus,
    identityError: st.identityError,
    manualIp: st.manualIp,
    manualIpError: st.manualIpError,
  }));
  return (
    <div className="mixer-empty" id="mixer-empty">
      <h2>{MIXER_NO_CONSOLE_TITLE}</h2>
      <p>{MIXER_NO_CONSOLE_BODY}</p>
      <button
        type="button"
        id="mixer-scan"
        className="btn btn-secondary"
        disabled={s.scanStatus === 'scanning'}
        /* c8 ignore next -- click dispatch, no jsdom */
        onClick={() => void useConsoleStore.getState().scan()}
      >
        {s.scanStatus === 'scanning' ? MIXER_SCANNING_LABEL : MIXER_SCAN_LABEL}
      </button>
      {s.scanError && (
        <p id="mixer-scan-error" role="alert">
          {s.scanError}
        </p>
      )}
      {s.scanStatus === 'done' && s.found.length === 0 && <p id="mixer-scan-empty">{MIXER_SCAN_EMPTY}</p>}
      {s.found.length > 0 && (
        <ul id="mixer-found" className="mixer-found">
          {s.found.map((c) => (
            <li key={c.ip}>
              <button
                type="button"
                className="btn btn-secondary"
                data-console-ip={c.ip}
                aria-current={c.ip === s.selectedIp ? true : undefined}
                /* c8 ignore next -- click dispatch, no jsdom */
                onClick={() => void useConsoleStore.getState().selectConsole(c.ip)}
              >
                {`${c.model} · ${c.ip}${isSupportedConsoleModel(c.model) ? '' : ` · ${MIXER_NOT_SUPPORTED_TAG}`}`}
              </button>
            </li>
          ))}
        </ul>
      )}
      {s.identityStatus === 'loading' && <p id="mixer-identity-loading">{MIXER_IDENTITY_LOADING}</p>}
      {s.identityStatus === 'error' && (
        <p id="mixer-identity-error" role="alert">
          {s.identityError}
        </p>
      )}
      <form
        id="mixer-manual-form"
        className="mixer-manual"
        /* c8 ignore next 4 -- submit dispatch, no jsdom */
        onSubmit={(e) => {
          e.preventDefault();
          void useConsoleStore.getState().submitManualIp();
        }}
      >
        <label htmlFor="mixer-manual-ip">{MIXER_MANUAL_IP_LABEL}</label>
        <input
          id="mixer-manual-ip"
          type="text"
          value={s.manualIp}
          aria-invalid={s.manualIpError !== null}
          aria-describedby={s.manualIpError ? 'mixer-manual-error' : undefined}
          /* c8 ignore next -- change dispatch, no jsdom */
          onChange={(e) => useConsoleStore.getState().setManualIp(e.target.value)}
        />
        {s.manualIpError && (
          <p id="mixer-manual-error" role="alert">
            {s.manualIpError}
          </p>
        )}
        <button type="submit" id="mixer-manual-submit" className="btn btn-secondary" disabled={s.manualIp.trim() === ''}>
          {MIXER_MANUAL_IP_SUBMIT}
        </button>
      </form>
    </div>
  );
}

function MixerUnsupported({ model }: { model: string }): JSX.Element {
  return (
    <div className="mixer-empty" id="mixer-unsupported">
      <h2>{MIXER_UNSUPPORTED_TITLE}</h2>
      <p>{mixerUnsupportedBody(model)}</p>
      <button
        type="button"
        id="mixer-choose-another"
        className="btn btn-secondary"
        /* c8 ignore next -- click dispatch, no jsdom */
        onClick={() => void useConsoleStore.getState().disconnect()}
      >
        {MIXER_CHOOSE_ANOTHER}
      </button>
    </div>
  );
}

export default function MixerPanel({ now: nowProp }: { now?: number }): JSX.Element | null {
  const appMode = useStoreShallow(useLiveCaptureStore, (s) => s.appMode);
  const con = useStoreShallow(useConsoleStore, (s) => ({
    selectedIp: s.selectedIp,
    identity: s.identity,
    identityStatus: s.identityStatus,
    liveStateStatus: s.liveStateStatus,
    liveStateError: s.liveStateError,
    liveChannels: s.liveChannels,
    liveMeters: s.liveMeters,
    liveChannelsReadAt: s.liveChannelsReadAt,
    liveStripDetail: s.liveStripDetail,
    liveSurfaces: s.liveSurfaces,
    link: s.link,
  }));
  const mx = useStoreShallow(useMixerStore, (s) => ({
    view: s.view,
    issues: s.issues,
    frozenIssues: s.frozenIssues,
    frozenAt: s.frozenAt,
    dismissals: s.dismissals,
    sermonQuiet: s.sermonQuiet,
    watched: s.watched,
    inspected: s.inspected,
    faderHistory: s.faderHistory,
    clipPeaks: s.history.clipPeak,
    moves: s.moves,
    roomCurve: s.roomCurve,
    ring: s.ring,
    peakAvg: s.peakAvg,
    consoleBank: s.consoleBank,
    consoleBand: s.consoleBand,
  }));
  const cap = useStoreShallow(useSettingsStore, (s) => s.settings?.mixerAttentionCap ?? DEFAULT_MIXER_ATTENTION_CAP);
  const dynamics = useStoreShallow(useSettingsStore, (s) => s.featureFlags.mixerDynamics);
  const smartMixingOn = useStoreShallow(useSettingsStore, (s) => isSmartMixingEnabled(s.featureFlags));
  const localModel = useStoreShallow(useSettingsStore, (s) => s.settings?.mixerLocalAssistModel ?? '');
  const assistState = useStoreShallow(useMixerAssistStore, (s) => ({ status: s.status, pending: s.pending, answers: s.answers, lastFailure: s.lastFailure }));

  if (appMode !== 'mixer') return null;
  const screen = mixerScreen(con);
  if (screen === 'connect') return <MixerConnect />;
  if (screen === 'unsupported') return <MixerUnsupported model={con.identity?.model ?? ''} />;
  // #1843: proposed moves belong to the Suggest & Approve smart mixing, which stays
  // behind console+mixer — without them the inspector shows no proposed rows.
  const moves = smartMixingOn ? mx.moves : NO_MOVES;

  const now = nowProp ?? Date.now();
  const roomListening = mx.roomCurve !== null;
  const ring =
    mx.ring.freq === null
      ? null
      : { freq: mx.ring.freq, freqLabel: formatFreq(mx.ring.freq), prominenceDb: mx.ring.prominence, candidates: ringCandidates(con.liveChannels, mx.watched) };
  const offline = con.link.status === 'offline';
  const metersAvailable = !con.link.metersDegraded;
  const live = selectAttention({ issues: mx.issues, now, cap, dismissals: mx.dismissals, sermonQuiet: mx.sermonQuiet });
  const frozen = mx.frozenIssues
    ? selectAttention({ issues: mx.frozenIssues, now, cap, dismissals: mx.dismissals, sermonQuiet: mx.sermonQuiet })
    : null;
  const attention = attentionForLink(offline, live, frozen);
  const inspected =
    mx.inspected ?? attention.visible.find((i) => i.channel !== null)?.channel ?? con.liveChannels[0]?.index ?? null;
  const ctx: CardContext = {
    channels: con.liveChannels,
    meters: con.liveMeters,
    metersAvailable,
    stripDetail: con.liveStripDetail,
    surfaces: con.liveSurfaces,
    faderHistory: mx.faderHistory,
    clipPeaks: mx.clipPeaks,
    ring,
    inspected,
    now,
  };
  const cards = attention.visible.map((i) => cardView(i, ctx));
  const pill = queuedPill(attention, con.liveChannels);
  const dockCtx: DockContext = {
    channels: con.liveChannels,
    meters: con.liveMeters,
    metersAvailable,
    surfaces: con.liveSurfaces,
    watched: mx.watched,
    sermonQuiet: mx.sermonQuiet,
    now,
  };
  const dock = dockView(attention, dockCtx);
  const routing = busRoutes(con.liveSurfaces, con.liveStripDetail, con.liveChannels, now);
  const toolbar = toolbarView({
    model: con.identity?.model ?? null,
    liveStateStatus: con.liveStateStatus,
    link: con.link,
    channelCount: con.liveChannels.length,
    attention,
    busesRead: routing.buses.filter((b) => b.read).length,
  });
  const calm = attention.visible.length === 0;
  // One notice at a time: offline outranks a failed walk, and a failed walk
  // outranks "meters unavailable", which says channel state is still being read.
  const liveError = offline ? null : con.liveStateError;
  const notice = liveError ? null : linkNotice({ link: con.link, frozenAt: mx.frozenAt, now });
  const inspector =
    inspected === null
      ? null
      : inspectorView({
          index: inspected,
          channels: con.liveChannels,
          stripDetail: con.liveStripDetail,
          surfaces: con.liveSurfaces,
          moves,
          room: mx.roomCurve,
          ring: ring ? { freq: ring.freq, label: `Ring near ${ring.freqLabel}` } : null,
          now,
          live: { offline, channelsReadAt: con.liveChannelsReadAt },
          peakAvg: dynamics ? peakAvgFact(peakToAverageDb(mx.peakAvg, inspected, now), metersAvailable) : null,
        });
  const rail = railView(attention, moves, con.liveChannels, {
    sources: {
      model: con.identity?.model ?? null,
      offline,
      channelsRead: con.liveChannels.length > 0,
      metersAvailable,
      roomListening,
    },
    sermonQuiet: mx.sermonQuiet,
    ringFreq: ring?.freqLabel ?? null,
  });
  const banner = sermonBanner({
    watchLive: roomListening,
    watchedLabel: mx.watched === null ? null : channelLabel(con.liveChannels, mx.watched),
    heldCount: attention.held.length,
  });

  return (
    <div className="mixer" id="mixer-root">
      <div className="mx-main">
        <MixerToolbar toolbar={toolbar} view={mx.view}>
          <>
            <button
              type="button"
              id="mixer-change-console"
              className="btn btn-ghost"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => void useConsoleStore.getState().disconnect()}
            >
              {MIXER_CHANGE_CONSOLE}
            </button>
            <SermonQuietPill on={mx.sermonQuiet} />
          </>
        </MixerToolbar>
        {notice && (
          <p className={`mx-notice mx-sev-${notice.tone}`} id="mixer-link-notice" role="status">
            {notice.text}
          </p>
        )}
        {liveError && (
          <p className="mx-notice mx-sev-issue" id="mixer-live-error" role="alert">
            {liveError}
          </p>
        )}
        {mx.view === 'attention' && mx.sermonQuiet && (
          <>
            <MixerSermonBanner banner={banner} />
            {cards.length > 0 && (
              <div className={`mx-cards mx-cards-${cap}`} id="mixer-cards">
                {cards.map((c) => (
                  <MixerCard key={c.key} card={c} frozen={attention.frozen} />
                ))}
              </div>
            )}
            <MixerBoard tiles={boardTiles(attention, dockCtx)} sermonQuiet title={`Board · ${con.liveChannels.length} channels`} />
            <MixerRouting routing={routing} />
          </>
        )}
        {mx.view === 'attention' && !mx.sermonQuiet && calm && (
          <>
            <MixerCalm checks={calmChecks({ channelCount: con.liveChannels.length, metersAvailable, roomListening, dynamics })} />
            <MixerBoard tiles={boardTiles(attention, dockCtx)} sermonQuiet={mx.sermonQuiet} title={`Board · ${con.liveChannels.length} channels`} />
            <MixerRouting routing={routing} />
          </>
        )}
        {mx.view === 'attention' && !mx.sermonQuiet && !calm && (
          <>
            <div className="mx-sec-h">
              <span className="panel-title">Needs attention</span>
              <span className="mx-sec-sub">{`top ${cap} strips · ${MIXER_RANKED_COPY}`}</span>
              {pill && (
                <span className={`mx-queued mx-sev-${pill.severity}`} id="mixer-queued">
                  {pill.label}
                </span>
              )}
              <span className="mx-cap" role="group" aria-label="Cards shown at once">
                {MIXER_ATTENTION_CAPS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={c === cap ? 'mx-seg-on' : ''}
                    aria-pressed={c === cap}
                    /* c8 ignore next -- click dispatch, no jsdom */
                    onClick={() => void useSettingsStore.getState().updateSettings({ mixerAttentionCap: c })}
                  >
                    {c}
                  </button>
                ))}
              </span>
            </div>
            <div className={`mx-cards mx-cards-${cap}`} id="mixer-cards">
              {cards.map((c) => (
                <MixerCard key={c.key} card={c} frozen={attention.frozen} />
              ))}
            </div>
            <MixerInspector view={inspector} />
            <MixerDock dock={dock} sermonQuiet={mx.sermonQuiet} />
          </>
        )}
        {mx.view === 'all' && (
          <>
            <MixerBoard tiles={boardTiles(attention, dockCtx)} sermonQuiet={mx.sermonQuiet} title={`All channels · ${con.liveChannels.length}`} />
            <MixerInspector view={inspector} />
          </>
        )}
        {mx.view === 'buses' && <MixerBuses routing={routing} />}
        {mx.view === 'console' && (
          <MixerConsole
            selected={inspected}
            view={consoleSurfaceView({
              channels: con.liveChannels,
              meters: con.liveMeters,
              metersAvailable,
              stripDetail: con.liveStripDetail,
              surfaces: con.liveSurfaces,
              selected: inspected,
              warn: warnConsoleSurface,
              bankId: mx.consoleBank,
              band: mx.consoleBand,
              now,
            })}
          />
        )}
      </div>
      {smartMixingOn && <MixerRail rail={rail} assist={railAssistView({ ...assistState, localModel })} />}
    </div>
  );
}
