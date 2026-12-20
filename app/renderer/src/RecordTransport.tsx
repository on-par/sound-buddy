// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab transport: one big Start recording / Stop recording control,
// the elapsed readout (derived from the store's startedAt, re-rendered once a
// second; never React state at meter rate), what the take records, and the
// phase status. RecordTakeStrip is the finished take (files, Show in Finder,
// one overall playback) and RecordMessages the folder note and errors.
// Backed by recordTakeStore; nothing here starts or stops anything on mount
// or unmount (RecordPanel is mounted once and never unmounts on appMode).
// The control is disabled while a Session capture holds the recorder (one
// recorder at a time), read through window.liveTransitionState so this file
// never imports a Session component (analyze-layout-gate.test.ts).

import { useEffect, useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { RECORD_DEFAULT_DIR_NOTE, useRecordTakeStore } from './stores/recordTakeStore';
import { savedFileNames, savedFilePaths, takeName, takePlaybackView } from './record-take';
import { ELAPSED_LABEL, SHOW_IN_FINDER_LABEL, STOP_PLAYBACK_LABEL, transportView } from './record-panel-view';

// The elapsed readout shows whole seconds.
const ELAPSED_TICK_MS = 1000;

export default function RecordTransport(): JSX.Element {
  const take = useStoreShallow(useRecordTakeStore, (s) => ({
    phase: s.phase,
    startedAt: s.startedAt,
    lastTake: s.lastTake,
    error: s.error,
    armedCount: s.armed.length,
    sources: s.sources,
  }));
  const live = useStoreShallow(useLiveCaptureStore, (s) => ({
    liveMode: s.liveMode,
    isCapturing: s.isCapturing,
    promoting: s.promoting,
    stopping: s.stopping,
    demoting: s.demoting,
  }));
  const [, setTick] = useState(0);

  /* c8 ignore start -- a once a second re-render while recording; effects do
     not run under renderToString. The readout math is transportView /
     takeElapsedMs (record-panel-view.test.ts). The cleanup only clears the
     interval: it never stops the take. */
  useEffect(() => {
    if (take.phase !== 'recording') return undefined;
    const id = setInterval(() => setTick((n) => n + 1), ELAPSED_TICK_MS);
    return () => clearInterval(id);
  }, [take.phase]);
  /* c8 ignore stop */

  const sessionPhase = window.liveTransitionState.capturePhase({
    liveRunning: live.isCapturing,
    liveMode: live.liveMode,
    promoting: live.promoting,
    stopping: live.stopping,
    demoting: live.demoting,
  });
  const view = transportView({ ...take, sessionPhase }, Date.now());

  /* c8 ignore start -- click dispatch, no jsdom; start()/stop() are recordTakeStore.test.ts and the routing is transportView */
  function onToggle(): void {
    const store = useRecordTakeStore.getState();
    if (view.action === 'start') void store.start();
    else if (view.action === 'stop') void store.stop();
  }
  /* c8 ignore stop */

  return (
    <div className="record-transport" data-phase={take.phase}>
      <button
        type="button"
        id="record-transport-toggle"
        className="record-transport-toggle"
        data-glyph={view.glyph}
        aria-label={view.label}
        aria-pressed={view.pressed}
        disabled={view.disabled}
        title={view.title ?? undefined}
        onClick={onToggle}
      >
        <span className="record-transport-glyph" aria-hidden="true" />
        <span className="record-transport-label">{view.label}</span>
      </button>
      <div className="record-transport-readout">
        <span id="record-elapsed" className="record-elapsed" role="timer" aria-label={ELAPSED_LABEL}>{view.elapsed}</span>
        <span className="record-transport-subject" title={view.sourcesTitle ?? undefined}>{view.subject}</span>
      </div>
      {view.status !== null && (
        <span id="record-transport-status" className="record-transport-status" role="status">{view.status}</span>
      )}
    </div>
  );
}

/** The finished take: its files, Show in Finder, and one overall playback. */
export function RecordTakeStrip(): JSX.Element | null {
  const take = useStoreShallow(useRecordTakeStore, (s) => ({ phase: s.phase, lastTake: s.lastTake, playback: s.playback }));
  const playback = takePlaybackView({ takePhase: take.phase, playback: take.playback, lastTake: take.lastTake });
  if (!playback.visible || !take.lastTake) return null;
  const last = take.lastTake;
  const store = useRecordTakeStore.getState;

  return (
    <div className="record-take-strip" data-playback={take.playback}>
      <span className="record-take-name" title={last.dir}>{takeName(last.dir)}</span>
      <span id="record-take-files" className="record-take-files" title={savedFilePaths(last)}>{savedFileNames(last)}</span>
      <div className="record-take-actions">
        <button
          type="button"
          id="record-take-reveal"
          className="btn btn-secondary sm"
          /* c8 ignore next -- click dispatch, no jsdom; reveal() is recordTakeStore.test.ts */
          onClick={() => { void store().reveal(); }}
        >
          {SHOW_IN_FINDER_LABEL}
        </button>
        <button
          type="button"
          id="record-take-play"
          className="btn btn-secondary sm"
          disabled={!playback.canPlay}
          /* c8 ignore next -- click dispatch, no jsdom; playTake() is recordTakeStore.test.ts */
          onClick={() => { void store().playTake(); }}
        >
          {playback.playLabel}
        </button>
        <button
          type="button"
          id="record-take-stop"
          className="btn btn-secondary sm"
          disabled={!playback.canStop}
          /* c8 ignore next -- click dispatch, no jsdom; stopPlayback() is recordTakeStore.test.ts */
          onClick={() => { void store().stopPlayback(); }}
        >
          {STOP_PLAYBACK_LABEL}
        </button>
      </div>
      {playback.note !== null && <span className="record-take-note">{playback.note}</span>}
    </div>
  );
}

/** The default folder note (visible while recording too) and the take and playback errors. */
export function RecordMessages(): JSX.Element | null {
  const m = useStoreShallow(useRecordTakeStore, (s) => ({
    usedDefaultDir: s.usedDefaultDir,
    recordDir: s.recordDir,
    error: s.error,
    playbackError: s.playbackError,
  }));
  const errors = [m.error, m.playbackError].filter((e): e is string => e !== null);
  if (!m.usedDefaultDir && errors.length === 0) return null;
  return (
    <div className="record-messages">
      {m.usedDefaultDir && (
        <span id="record-default-dir-note" className="record-note" role="status" title={m.recordDir ?? undefined}>
          {RECORD_DEFAULT_DIR_NOTE}
        </span>
      )}
      {errors.map((e) => <span key={e} className="record-error" role="alert">{e}</span>)}
    </div>
  );
}
