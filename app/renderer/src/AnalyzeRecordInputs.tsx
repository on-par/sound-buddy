// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Analyze's record inputs (#1844), rendered in AnalyzeLiveEqPanel under the
// room EQ. Arm extra inputs (a device the Mac can see + a mono channel or
// stereo pair) beyond Main + Measurement; each armed input shows a live meter,
// and Hear plays the armed inputs on the speakers. The header Record button
// records them with Main + Measurement. After Stop, Play / Stop plays the
// whole take as one (Play always starts from the top). No timeline, no clips,
// no Session tab. Backed by recordTakeStore; the Analyze Listen / RTA stream
// is never touched. State diagram: docs/analyze-record-monitor-states.md.
// Behind the `record` flag (default off; feature-flags.ts resolveAppFeatureFlags).

import { useEffect, useRef, useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useSettingsStore } from './stores/settingsStore';
import {
  armPicker,
  armedDeviceName,
  armedKey,
  defaultTrackName,
  meterPercent,
  recordSurfacePhase,
  recordSurfaceStatus,
  showRecordInputs,
  takeName,
  takePlaybackView,
} from './record-take';

export default function AnalyzeRecordInputs({ live }: { live: boolean }): JSX.Element | null {
  const devices = useStoreShallow(useLiveCaptureStore, (s) => s.devices);
  const recordEnabled = useStoreShallow(useSettingsStore, (s) => s.featureFlags.record);
  const take = useStoreShallow(useRecordTakeStore, (s) => ({
    phase: s.phase,
    armed: s.armed,
    hear: s.hear,
    lastTake: s.lastTake,
    error: s.error,
    monitorError: s.monitorError,
    playback: s.playback,
    playbackError: s.playbackError,
  }));
  const [deviceChoice, setDeviceChoice] = useState('');
  const [channelChoice, setChannelChoice] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  /* c8 ignore start -- meter-rate DOM patch from a store subscription (ADR-0005:
     never re-render at meter rate); no jsdom here. The level math is
     meterPercent (record-take.test.ts) and the level bookkeeping is
     recordTakeStore.onMonitorEvent (recordTakeStore.test.ts). */
  useEffect(() => {
    let frame = 0;
    const unsubscribe = useRecordTakeStore.subscribe((state, prev) => {
      if (state.levels === prev.levels || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const levels = useRecordTakeStore.getState().levels;
        listRef.current?.querySelectorAll<HTMLElement>('[data-armed-key]').forEach((row) => {
          const level = levels[row.dataset.armedKey ?? ''];
          const bar = row.querySelector<HTMLElement>('.analyze-armed-meter-fill');
          if (bar) bar.style.width = `${level ? meterPercent(level.rms) : 0}%`;
          row.classList.toggle('clipping', level?.clipping === true);
        });
      });
    });
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  /* c8 ignore stop */

  if (!showRecordInputs({ enabled: recordEnabled, live, armedCount: take.armed.length, hasTake: take.lastTake !== null })) return null;

  const picker = armPicker(devices, deviceChoice, channelChoice);
  const locked = take.phase !== 'idle';
  const phase = recordSurfacePhase({ takePhase: take.phase, armedCount: take.armed.length, playback: take.playback });
  const playback = takePlaybackView({ takePhase: take.phase, playback: take.playback, lastTake: take.lastTake });
  const store = useRecordTakeStore.getState;

  return (
    <section className="analyze-record-inputs" aria-label="Record inputs" data-phase={phase}>
      <div className="analyze-record-inputs-header">
        <span className="eq-pane-header">Record inputs</span>
        <span id="analyze-record-inputs-status" role="status" className="analyze-record-saved">
          {recordSurfaceStatus(phase, take.armed.length, take.hear)}
        </span>
      </div>
      {picker.deviceOptions.length > 0 && (
        <div className="analyze-record">
          <select
            id="analyze-arm-device"
            aria-label="Input device to arm"
            value={picker.device}
            disabled={locked}
            /* c8 ignore next -- change dispatch, no jsdom */
            onChange={(e) => { setDeviceChoice(e.target.value); setChannelChoice(null); }}
          >
            {picker.deviceOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select
            id="analyze-arm-channels"
            aria-label="Channel to arm"
            value={picker.channels}
            disabled={locked}
            /* c8 ignore next -- change dispatch, no jsdom */
            onChange={(e) => setChannelChoice(e.target.value)}
          >
            {picker.channelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <button
            type="button"
            id="analyze-arm-add"
            className="btn btn-secondary sm"
            disabled={locked}
            /* c8 ignore next -- click dispatch, no jsdom; arm() is recordTakeStore.test.ts */
            onClick={() => { void store().arm(picker.device, picker.channels); }}
          >
            Add track
          </button>
          <button
            type="button"
            id="analyze-arm-all"
            className="btn btn-secondary sm"
            disabled={locked}
            /* c8 ignore next -- click dispatch, no jsdom; armAll() is recordTakeStore.test.ts */
            onClick={() => { void store().armAll(picker.device); }}
          >
            Add all inputs
          </button>
          <button
            type="button"
            id="analyze-record-hear"
            className={`btn btn-secondary sm${take.hear ? ' active' : ''}`}
            aria-pressed={take.hear}
            title="Play the armed inputs on the speakers. Use headphones near live mics to avoid feedback."
            /* c8 ignore next -- click dispatch, no jsdom; setHear() is recordTakeStore.test.ts */
            onClick={() => { void store().setHear(!take.hear); }}
          >
            Hear
          </button>
        </div>
      )}
      {take.armed.length > 0 && (
        <ul className="analyze-armed-list" ref={listRef}>
          {take.armed.map((input) => {
            const key = armedKey(input);
            return (
              <li key={key} className="analyze-armed-row" data-armed-key={key}>
                <input
                  type="text"
                  className="analyze-armed-name"
                  aria-label={`Track name, ${armedDeviceName(devices, input.device)} ${defaultTrackName(input.channels)}`}
                  defaultValue={input.label}
                  disabled={locked}
                  /* c8 ignore start -- commit on blur / Enter, no jsdom; renameTrack() is recordTakeStore.test.ts */
                  onBlur={(e) => {
                    store().renameTrack(key, e.target.value);
                    e.target.value = store().armed.find((a) => armedKey(a) === key)?.label ?? e.target.value;
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  /* c8 ignore stop */
                />
                <span className="analyze-armed-label">{`${defaultTrackName(input.channels)} · ${armedDeviceName(devices, input.device)}`}</span>
                <span className="analyze-armed-meter" aria-hidden="true">
                  <span className="analyze-armed-meter-fill" style={{ width: '0%' }} />
                </span>
                <button
                  type="button"
                  className="btn btn-secondary sm analyze-armed-remove"
                  aria-label={`Remove ${input.label}`}
                  disabled={locked}
                  /* c8 ignore next -- click dispatch, no jsdom; disarm() is recordTakeStore.test.ts */
                  onClick={() => { void store().disarm(key); }}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {playback.visible && take.lastTake && (
        <div className="analyze-record analyze-take-playback">
          <span className="analyze-record-saved" title={take.lastTake.dir}>{takeName(take.lastTake.dir)}</span>
          <button
            type="button"
            id="analyze-take-play"
            className="btn btn-secondary sm"
            disabled={!playback.canPlay}
            /* c8 ignore next -- click dispatch, no jsdom; playTake() is recordTakeStore.test.ts */
            onClick={() => { void store().playTake(); }}
          >
            {playback.playLabel}
          </button>
          <button
            type="button"
            id="analyze-take-stop"
            className="btn btn-secondary sm"
            disabled={!playback.canStop}
            /* c8 ignore next -- click dispatch, no jsdom; stopPlayback() is recordTakeStore.test.ts */
            onClick={() => { void store().stopPlayback(); }}
          >
            Stop
          </button>
          {playback.note && <span className="analyze-record-saved">{playback.note}</span>}
        </div>
      )}
      {[take.monitorError, take.error, take.playbackError].filter((e): e is string => e !== null).map((e) => (
        <span key={e} className="analyze-record-error" role="alert">{e}</span>
      ))}
    </section>
  );
}
