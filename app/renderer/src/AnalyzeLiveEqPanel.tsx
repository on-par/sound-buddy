// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Analyze's room-mic EQ (#1469, lc-06) — the primary, central element of
// Analyze's live-listening state (#1468, lc-05), never a re-parented copy of
// the Session tab's docked LiveEqPane (which this component never imports or
// touches — AC2 holds by construction). Portaled by App.tsx onto the new
// #analyze-live-island root-markup node, a sibling of #spectrum-imperative/
// #spectrum-island/#live-island inside #spectrum-body; app.css's
// body.analyze-listening block hides those three and gives this island
// flex:1, mirroring body.live-active's existing precedent for #live-island.
//
// secondaryWindows (window-rate, appended once per analysis window) is the
// only tick-ish field in the useStoreShallow selector below — it re-renders
// this leaf on a cadence slow enough to safely rebuild its small markup
// (coaching still rides that window). lastMeasurementChannels (true
// meter-rate, default 100 ms) is NOT on the selector (ADR-0005/ADR-0135/
// ADR-0141). #1652: waiting for the next window re-render left the room
// curve frozen for the whole analysis window (default 3 s). A mount-once
// effect below subscribes to the store and patches the existing arc in
// place, one animation frame per burst of meter ticks — the same
// patchEqPaneSection path the Session pane uses. The selector's
// `hasRoomReading` boolean (#1637) still flips at most twice per stream
// (null -> first tick, array -> null on stop/start/disconnect) so the
// section exists for that patch to land on the first meter tick.

import { useEffect, useState, type JSX } from 'react';
import { useElectron } from './useElectron';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useAnalyzeEntryStore } from './stores/analyzeEntryStore';
import { useAnalysisStore } from './stores/analysisStore';
import { useSpectrumStore } from './stores/spectrumStore';
import { roomPaneOverride, deviceInputCount } from './measurement-device-state';
import { eqPaneRoomSectionHTML, eqPaneRoomSectionPatch, patchEqPaneSection } from './live-capture-panel';
import { spectrumLegendHTML } from './spectrum-display';
import { analyzeBoardOverride, analyzeLiveEqView, analyzeInputLevelVisible } from './analyze-live-eq';
import { analyzeModeOf, droppedAudioPath } from './analyze-entry';
import { iconSvg } from './report-card';
import AnalyzeResultsPanel from './AnalyzeResultsPanel';
import FileNotice from './FileNotice';
import AnalysisWorking from './AnalysisWorking';
import InputLevelControl from './InputLevelControl';
import VocalEqCoach from './vocal-eq/VocalEqCoach';
import { ACCEPTED_TYPES_SUMMARY } from '../../electron/audio-types';

export default function AnalyzeLiveEqPanel(): JSX.Element | null {
  const sb = useElectron();
  const [dragOver, setDragOver] = useState(false);
  const { listening, analyzeStage, listenChannel, listenSource } = useStoreShallow(useAnalyzeEntryStore, (s) => ({
    listening: s.listening,
    analyzeStage: s.analyzeStage,
    listenChannel: s.listenChannel,
    listenSource: s.listenSource,
  }));
  const s = useStoreShallow(useLiveCaptureStore, (st) => ({
    appMode: st.appMode,
    secondaryMeasurement: st.secondaryMeasurement,
    secondaryWindows: st.secondaryWindows,
    devices: st.devices,
    // #1637: flips once per stream (null -> first meter tick, and back on
    // stop/start/disconnect) so the room RTA paints on the first meter tick
    // instead of waiting for the first window tick — a boolean, never the
    // meter-rate array itself, so this leaf still never re-renders at meter
    // rate (ADR-0005/ADR-0135).
    hasRoomReading: st.lastMeasurementChannels !== null,
    // The board channel source (Measurement Input "None (use board
    // channel)"): the board's window buffer plus the same once-per-stream
    // boolean for its meter ticks.
    liveWindows: st.liveWindows,
    channelConfig: st.channelConfig,
    measurementSource: st.measurementSource,
    hasBoardReading: st.lastLiveChannels !== null,
  }));
  // #1524: option count for the single-select channel picker below.
  const inputCount = deviceInputCount(s.devices, s.secondaryMeasurement.deviceName);
  // idealProfilesStore.syncActiveProfile() already pushes the resolved
  // profile into spectrumStore on hydrate and on every select() — the same
  // seam IdealProfileSelect drives, read here to feed the room arc's overlay
  // (#1497) without touching grading-profile resolution.
  const profile = useStoreShallow(useSpectrumStore, (st) => ({
    idealProfile: st.idealProfile,
    isAutoProfile: st.isAutoProfile,
  }));
  const override = listenSource === 'board'
    ? analyzeBoardOverride(
      useLiveCaptureStore.getState().lastLiveChannels ?? s.liveWindows[s.liveWindows.length - 1]?.channels ?? null,
      s.channelConfig,
      s.measurementSource,
    )
    : roomPaneOverride(
      s.secondaryMeasurement.status === 'active',
      s.secondaryWindows,
      useLiveCaptureStore.getState().lastMeasurementChannels,
      s.secondaryMeasurement.deviceName,
      s.secondaryMeasurement.openedDeviceName,
    );
  const view = analyzeLiveEqView({ listening, analyzeStage, appMode: s.appMode, source: listenSource, secondary: s.secondaryMeasurement, override });

  /* c8 ignore start -- document.body class toggle, no jsdom in this harness
     (renderToString doesn't run effects) — exercised by an e2e spec driving
     the Analyze "Listen live" flow end to end. */
  useEffect(() => {
    document.body.classList.toggle('analyze-listening', view.kind !== 'hidden');
    return () => document.body.classList.remove('analyze-listening');
  }, [view.kind]);

  // #1652: move the room curve on meter ticks. Coalesced to one frame so a
  // burst of store writes (meter + the following window tick) paints once.
  // Does not read lastMeasurementChannels into React state. Skips the patch
  // until .veq-chart exists, so a tick that arrives before the first paint
  // is retried on the next one instead of being latched and dropped.
  useEffect(() => {
    let scheduled = false;
    let handle = 0;
    let seen: unknown = null;
    const frame = () => {
      scheduled = false;
      const live = useLiveCaptureStore.getState();
      const entry = useAnalyzeEntryStore.getState();
      if (!entry.listening || live.appMode !== 'analyze') return;
      const board = entry.listenSource === 'board';
      if (!board && live.secondaryMeasurement.status !== 'active') return;
      const channels = board ? live.lastLiveChannels : live.lastMeasurementChannels;
      if (!channels || channels.length === 0 || channels === seen) return;
      const section = document.getElementById('analyze-live-island')?.querySelector('.eq-pane-primary') ?? null;
      if (!section?.querySelector('.veq-chart')) return;
      seen = channels;
      const ch = board ? analyzeBoardOverride(channels, live.channelConfig, live.measurementSource)?.ch : channels[0];
      if (ch) patchEqPaneSection(section, eqPaneRoomSectionPatch(ch));
    };
    const arm = () => {
      if (scheduled) return;
      scheduled = true;
      handle = requestAnimationFrame(frame);
    };
    const unsubscribe = useLiveCaptureStore.subscribe(arm);
    return () => {
      unsubscribe();
      cancelAnimationFrame(handle);
    };
  }, []);
  /* c8 ignore stop */

  if (view.kind === 'hidden') return null;

  const mode = analyzeModeOf(listening);

  return (
    // #1487: the Analyze stage is two columns — the room EQ (unchanged) plus
    // the results rail folding in the grade/pills/note/recommendations once a
    // result exists. AnalyzeResultsPanel is a plain nested leaf, not a second
    // portal — ReportCard.tsx nests inside ReportCardIsland.tsx the same way.
    <div className="analyze-stage">
      <div className="analyze-live-eq" aria-label="Room-mic EQ">
        {/* #1522: Live and File are equal-footing modes of one Analyze tab.
            The Live button calls activateLive() (#1637), a no-op while
            already listening; otherwise it starts the listen in place — on
            the configured room mic, or the system default input when none is
            configured (#1646). It never opens Settings. Live is the default
            mode; the File button never opens the native picker, it only
            switches mode, matching the dropzone/Load-file… buttons below. */}
        <div className="il-row">
          <div className="analyze-mode-toggle" role="group" aria-label="Analyze mode">
            <button
              type="button"
              id="analyze-mode-live"
              className={`btn btn-secondary sm${mode === 'live' ? ' active' : ''}`}
              aria-pressed={mode === 'live'}
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => { void useAnalyzeEntryStore.getState().activateLive(); }}
            >
              Live
            </button>
            <button
              type="button"
              id="analyze-mode-file"
              className={`btn btn-secondary sm${mode === 'file' ? ' active' : ''}`}
              aria-pressed={mode === 'file'}
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => { void useAnalyzeEntryStore.getState().switchToFile(); }}
            >
              File
            </button>
          </div>
          {/* Input level for the room input this stream listens to, inline
              to the right of the toggle. Mounted as soon as the room stream
              is active (before its first reading), so a remembered trim
              reaches that stream when Live listening starts. Keyed by the
              device so a new input starts from a fresh, disabled read and the
              slider never sets the previous device. */}
          {analyzeInputLevelVisible(view, s.secondaryMeasurement.status, listenSource) && (
            <InputLevelControl key={s.secondaryMeasurement.deviceName} deviceName={s.secondaryMeasurement.deviceName} />
          )}
        </div>
        {/* #1524: a Pro user with a multi-input room-mic device picks which
            input Analyze listens to. Single-select only (no `multiple`) — see
            the #1524 ADR for why a multichannel stream is out of scope. */}
        {listening && inputCount > 1 && (
          <label className="analyze-listen-channel">
            Channel
            {/* The app's dark select (app.css .select-wrap, appearance:none)
                with its caret, as in RecordSourceSettings.tsx. */}
            <div className="select-wrap">
              <select
                id="analyze-listen-channel"
                value={listenChannel}
                /* c8 ignore next -- change dispatch, no jsdom */
                onChange={(e) => { void useAnalyzeEntryStore.getState().selectListenChannel(Number(e.target.value)); }}
              >
                {Array.from({ length: inputCount }, (_, i) => (
                  <option key={i} value={i}>{`Ch ${i + 1}`}</option>
                ))}
              </select>
              <span className="select-caret" dangerouslySetInnerHTML={{ __html: iconSvg('chevron-down', 16) }} />
            </div>
          </label>
        )}
        {view.kind === 'room'
          ? <>
            <div
              className="eq-pane-section eq-pane-primary"
              dangerouslySetInnerHTML={{ __html: eqPaneRoomSectionHTML(view.override, profile.idealProfile) }}
            />
            {/* Names the overlay ("Target · <label>") beneath the room arc so
                "Measured" vs "Target" is readable without hovering. cmp is null
                — a rolling live window has no whole-file match score. The
                wrapper is the column's flex item, so its class carries the
                flex-shrink:0 that keeps the legend off the band labels. */}
            {profile.idealProfile && (
              <div className="analyze-live-legend" dangerouslySetInnerHTML={{ __html: spectrumLegendHTML(profile.idealProfile, null, profile.isAutoProfile) }} />
            )}
            {/* #1938: the Labs vocal EQ coach learns from the same channel
                this arc draws; it renders nothing while its setting is off. */}
            <VocalEqCoach source={listenSource} />
          </>
          : view.kind === 'file'
          ? <div className="eq-pane-section eq-pane-primary">
            <div
              className={`dropzone${dragOver ? ' dragover' : ''}`}
              id="analyze-file-dropzone"
              /* c8 ignore start -- click/drag dispatch, no jsdom. The real
                 logic is in droppedAudioPath and analyzeDroppedFile, both
                 unit-tested. */
              onClick={() => { void useAnalyzeEntryStore.getState().chooseFile(); }}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const fp = droppedAudioPath(e.dataTransfer?.files, sb.getPathForFile);
                if (useAnalysisStore.getState().acceptFile(fp)) void useAnalyzeEntryStore.getState().analyzeDroppedFile(fp);
              }}
              /* c8 ignore stop */
            >
              <div className="dz-icon" dangerouslySetInnerHTML={{ __html: iconSvg('file-audio', 16) }} />
              <div className="dz-body">
                <span className="dz-title">Drop audio file here</span>
                <span className="dz-hint">or click to browse</span>
              </div>
            </div>
            <p className="dz-hint" style={{ textAlign: 'center' }}>Drop {ACCEPTED_TYPES_SUMMARY}.</p>
            <AnalysisWorking />
            <FileNotice includeAnalysisError />
          </div>
          : <div className="eq-pane-section eq-pane-primary eq-pane-empty">
            <div className="eq-pane-header">Room</div>
            <div className="eq-pane-empty-hint">{view.text}</div>
          </div>}
        <div className="analyze-live-eq-actions">
          {/* #1487: listening is what Stop listening tears down — once the
              stage stays open via analyzeStage alone (listening already
              stopped), a Stop button would have nothing left to stop. */}
          {listening && (
            <button
              type="button"
              id="analyze-live-eq-stop"
              className="btn btn-secondary sm"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => { void useAnalyzeEntryStore.getState().stopListening(); }}
            >
              Stop listening
            </button>
          )}
          <button
            type="button"
            id="analyze-live-eq-choose-file"
            className="btn btn-secondary sm"
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => { void useAnalyzeEntryStore.getState().chooseFile(); }}
          >
            Load file…
          </button>
        </div>
      </div>
      <AnalyzeResultsPanel />
    </div>
  );
}
