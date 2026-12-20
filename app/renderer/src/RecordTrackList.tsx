// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab track list in Pixel's DAW layout (PR #1930): the input
// strip (device + free mono input, Add track, Add all inputs, the monitor
// status, Hear), the store's notice and monitor error, then a sticky scale row
// over the tracks. Each row is a fixed width Track Header (accent, armed /
// recording LED, number, editable name, input pill, short device badge, a
// Mono | Stereo flip) and a fluid meter lane on a calibrated dB ruler (fill,
// peak hold tick, clip flag, PEAK readout, Remove). Every track in the list
// records; the LED is an indicator, not a record enable toggle. Editing is
// locked while a take runs. Meter frames are patched on the DOM from a
// recordTakeStore subscription, never React state (ADR-0005). Rules live in
// record-panel-view.ts / record-tracks.ts / record-meter.ts.

import { useEffect, useRef, useState, type CSSProperties, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useConsoleStore } from './stores/consoleStore';
import { useConsoleCardMapStore } from './stores/consoleCardMapStore';
import { cardMapToLoad, consoleNameMarkTitle, consoleNamingView, type ConsoleNameResolution } from './console-card-names';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { consoleMarkFor, useRecordTakeStore, type RecordTakeState } from './stores/recordTakeStore';
import { iconSvg } from './report-card';
import { armedKey, recordSurfacePhase, RECORD_INPUTS_IDLE_STATUS } from './record-take';
import {
  addBarView,
  devicesMixed,
  removeTrackLabel,
  trackInputCount,
  trackListStatus,
  trackNameLabel,
  trackRows,
  ADD_ALL_INPUTS_LABEL,
  ADD_DEVICE_LABEL,
  ADD_INPUT_LABEL,
  ADD_INPUT_PLACEHOLDER,
  ADD_TRACK_LABEL,
  COLUMN_DEV,
  COLUMN_IN,
  COLUMN_MODE,
  COLUMN_NUMBER,
  COLUMN_PEAK,
  COLUMN_TRACK,
  DISMISS_LABEL,
  FLIP_GROUP_LABEL,
  HEAR_LABEL,
  HEAR_TITLE,
  MONO_LABEL,
  NO_DEVICES_HINT,
  PEAK_READOUT_TITLE,
  REMOVE_LABEL,
  STEREO_LABEL,
  TRACK_LIST_LABEL,
  TRACK_STATUS_TITLE,
  type TrackRowView,
} from './record-panel-view';
import type { TrackWidth } from './record-tracks';
import { setData, setHidden, setStyle, setText } from './record-meter-dom';
import { cssPercent, meterFillStyle, meterFrame, meterGradientStops, peakReadout, scaleTicks, type PeakHold, type ScaleTick } from './record-meter';

const ICON_SIZE = 14;
const TICKS: readonly ScaleTick[] = scaleTicks();
const STOPS = meterGradientStops();
// The gradient stops reach CSS from the same dB helper as the ruler.
const LIST_STYLE = { '--record-meter-amber-at': STOPS.amber, '--record-meter-red-at': STOPS.red } as CSSProperties;
const SILENT = peakReadout(null, false);

export default function RecordTrackList(): JSX.Element {
  const devices = useStoreShallow(useLiveCaptureStore, (s) => s.devices);
  const take = useStoreShallow(useRecordTakeStore, (s) => ({
    phase: s.phase,
    armed: s.armed,
    hear: s.hear,
    notice: s.notice,
    monitorError: s.monitorError,
    playback: s.playback,
    armedConsoleNamed: s.armedConsoleNamed,
  }));
  // #1942: the connected console's card map names tracks.
  const consoleConn = useStoreShallow(useConsoleStore, (s) => ({ selectedIp: s.selectedIp, identityStatus: s.identityStatus }));
  const cardMap = useStoreShallow(useConsoleCardMapStore, (s) => ({ ip: s.ip, status: s.status, error: s.error, channels: s.channels }));
  const naming = consoleNamingView(consoleConn, cardMap);
  const [deviceChoice, setDeviceChoice] = useState('');
  const [channelChoice, setChannelChoice] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  /* c8 ignore start -- meter rate DOM patch from a store subscription (ADR-0005:
     never re-render at meter rate); no jsdom here. The frame math (fill,
     peak hold, clip latch, PEAK readout) is meterFrame / meterFillStyle
     (record-meter.test.ts) and the level bookkeeping is
     recordTakeStore.onMonitorEvent (recordTakeStore.test.ts). A stereo
     track's L and R tracks both draw its one strip level (stream.py meters a
     stereo strip as one entry). Each property is written only when its value
     changes (record-meter-dom.ts), so a steady meter costs no style
     or layout work, and holds for removed tracks are dropped. The cleanup
     only unsubscribes; it never stops the monitor. */
  useEffect(() => {
    let frame = 0;
    const holds = new Map<string, PeakHold | null>();
    const unsubscribe = useRecordTakeStore.subscribe((state, prev) => {
      if (state.levels === prev.levels || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const levels = useRecordTakeStore.getState().levels;
        const now = performance.now();
        const seen = new Set<string>();
        listRef.current?.querySelectorAll<HTMLElement>('.record-track-row[data-key]').forEach((rowEl) => {
          const key = rowEl.dataset.key ?? '';
          seen.add(key);
          const meter = meterFrame(levels[key], holds.get(key) ?? null, now);
          holds.set(key, meter.hold);
          const fill = meterFillStyle(meter.fill);
          rowEl.querySelectorAll<HTMLElement>('.record-track-meter-fill').forEach((bar) => {
            setStyle(bar, 'width', fill.width);
            setStyle(bar, 'backgroundSize', fill.backgroundSize);
          });
          rowEl.querySelectorAll<HTMLElement>('.record-track-meter-peak').forEach((tick) => {
            setHidden(tick, meter.peak === null);
            if (meter.peak !== null) setStyle(tick, 'left', cssPercent(meter.peak));
          });
          const readout = rowEl.querySelector<HTMLElement>('.record-track-peak');
          if (readout) {
            setText(readout, meter.readout.text);
            setData(readout, 'readout', meter.readout.state);
          }
          setData(rowEl, 'clip', String(meter.clip));
        });
        for (const key of holds.keys()) if (!seen.has(key)) holds.delete(key);
      });
    });
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  /* c8 ignore stop */

  /* c8 ignore start -- effect wiring onto the real stores, no jsdom; the read
     is consoleCardMapStore.test.ts, the fill rules are recordTakeStore.test.ts
     (applyConsoleNames) and consoleNameForDevice (console-card-names.test.ts). */
  useEffect(() => {
    const ip = cardMapToLoad(consoleConn, cardMap);
    if (ip) void useConsoleCardMapStore.getState().load(ip);
  }, [consoleConn.selectedIp, consoleConn.identityStatus, cardMap.ip]);

  useEffect(() => {
    if (cardMap.status !== 'ready' || cardMap.ip !== consoleConn.selectedIp) return;
    useRecordTakeStore.getState().applyConsoleNames({ onlyBlank: true });
  }, [cardMap.status, cardMap.channels, cardMap.ip, consoleConn.selectedIp, take.armed]);
  /* c8 ignore stop */

  const add = addBarView({ devices, tracks: take.armed, deviceChoice, channelChoice, takePhase: take.phase });
  const rows = trackRows({ tracks: take.armed, devices, takePhase: take.phase });
  const surface = recordSurfacePhase({ takePhase: take.phase, armedCount: take.armed.length, playback: take.playback });
  const status = trackListStatus(surface, trackInputCount(take.armed), take.hear);
  const mixed = devicesMixed(take.armed);
  const store = useRecordTakeStore.getState;

  return (
    <section className="record-tracks" aria-label={TRACK_LIST_LABEL} data-phase={surface} data-devices={mixed ? 'mixed' : 'single'} style={LIST_STYLE}>
      <div className="record-tracks-toolbar">
        {add.hasDevices ? (
          <div className="record-add-bar">
            <div className="select-wrap record-add-device-wrap">
              <select
                id="record-add-device"
                aria-label={ADD_DEVICE_LABEL}
                value={add.picker.device}
                disabled={add.locked}
                /* c8 ignore next -- change dispatch, no jsdom */
                onChange={(e) => { setDeviceChoice(e.target.value); setChannelChoice(null); }}
              >
                {add.picker.deviceOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <span className="select-caret" dangerouslySetInnerHTML={{ __html: iconSvg('chevron-down', ICON_SIZE) }} />
            </div>
            <div className="select-wrap record-add-input-wrap">
              <select
                id="record-add-input"
                aria-label={ADD_INPUT_LABEL}
                value={add.picker.channels}
                disabled={add.addDisabled}
                /* c8 ignore next -- change dispatch, no jsdom */
                onChange={(e) => setChannelChoice(e.target.value)}
              >
                {add.picker.channelOptions.length > 0
                  ? add.picker.channelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)
                  : <option value="">{ADD_INPUT_PLACEHOLDER}</option>}
              </select>
              <span className="select-caret" dangerouslySetInnerHTML={{ __html: iconSvg('chevron-down', ICON_SIZE) }} />
            </div>
            <button
              type="button"
              id="record-add-track"
              className="btn btn-secondary sm"
              disabled={add.addDisabled}
              /* c8 ignore next -- click dispatch, no jsdom; arm() is recordTakeStore.test.ts */
              onClick={() => { void store().arm(add.picker.device, add.picker.channels); }}
            >
              <span dangerouslySetInnerHTML={{ __html: iconSvg('plus', ICON_SIZE) }} aria-hidden="true" />
              {ADD_TRACK_LABEL}
            </button>
            <button
              type="button"
              id="record-add-all"
              className="btn btn-secondary sm"
              disabled={add.addAllDisabled}
              /* c8 ignore next -- click dispatch, no jsdom; armAll() is recordTakeStore.test.ts */
              onClick={() => { void store().armAll(add.picker.device); }}
            >
              {ADD_ALL_INPUTS_LABEL}
            </button>
          </div>
        ) : (
          <span className="record-tracks-hint">{NO_DEVICES_HINT}</span>
        )}
        <span className="record-tracks-spacer" />
        {status !== null && <span id="record-tracks-status" className="record-tracks-status" role="status">{status}</span>}
        {naming && (
          <button
            type="button"
            id="record-name-from-console"
            className="btn btn-secondary sm"
            disabled={take.phase !== 'idle' || naming.status === 'loading' || take.armed.length === 0}
            title={naming.status === 'error' && naming.error ? naming.error : NAME_FROM_CONSOLE_TITLE}
            /* c8 ignore next -- click dispatch, no jsdom; the read is consoleCardMapStore.test.ts, the rename applyConsoleNames() */
            onClick={() => { void nameTracksFromConsole(consoleConn.selectedIp); }}
          >
            Name from console
          </button>
        )}
        <button
          type="button"
          id="record-hear"
          className={`btn btn-secondary sm record-hear${take.hear ? ' active' : ''}`}
          aria-pressed={take.hear}
          title={HEAR_TITLE}
          /* c8 ignore next -- click dispatch, no jsdom; setHear() is recordTakeStore.test.ts */
          onClick={() => { void store().setHear(!take.hear); }}
        >
          {HEAR_LABEL}
        </button>
      </div>
      {take.notice !== null && (
        <div id="record-notice" className="record-notice" role="status">
          <span className="record-notice-text">{take.notice}</span>
          <button
            type="button"
            className="record-notice-dismiss"
            aria-label={DISMISS_LABEL}
            title={DISMISS_LABEL}
            /* c8 ignore next -- click dispatch, no jsdom; dismissNotice() is recordTakeStore.test.ts */
            onClick={() => store().dismissNotice()}
            dangerouslySetInnerHTML={{ __html: iconSvg('x', ICON_SIZE) }}
          />
        </div>
      )}
      {take.monitorError !== null && <div className="record-error record-monitor-error" role="alert">{take.monitorError}</div>}
      <div className="record-track-scroll">
        <div className="record-track-scale" aria-hidden="true">
          <div className="record-track-header record-scale-header">
            <span />
            <span />
            <span className="record-scale-num">{COLUMN_NUMBER}</span>
            <span>{COLUMN_TRACK}</span>
            <span>{COLUMN_IN}</span>
            <span className="record-scale-dev">{COLUMN_DEV}</span>
            <span className="record-scale-mode">{COLUMN_MODE}</span>
          </div>
          <div className="record-track-lane">
            <div className="record-meterbox">
              {TICKS.map((t) => (
                <span
                  key={t.db}
                  className="record-scale-tick"
                  data-align={t.align}
                  data-compact-hidden={t.compactHidden ? 'true' : undefined}
                  style={{ left: `${t.percent}%` }}
                >
                  {t.label}
                </span>
              ))}
            </div>
            <span className="record-scale-peak">{COLUMN_PEAK}</span>
          </div>
        </div>
        <ul id="record-track-list" className="record-track-list" ref={listRef}>
          {rows.length === 0
            ? <li className="record-track-empty">{RECORD_INPUTS_IDLE_STATUS}</li>
            : rows.map((r) => <TrackRow key={r.key} row={r} consoleMark={trackConsoleMark(take, r.key)} />)}
        </ul>
      </div>
    </section>
  );
}

function trackConsoleMark(take: Pick<RecordTakeState, 'armed' | 'armedConsoleNamed'>, key: string): ConsoleNameResolution | null {
  const track = take.armed.find((t) => armedKey(t) === key);
  return track ? consoleMarkFor(take, track) : null;
}

const NAME_FROM_CONSOLE_TITLE = "Name the tracks from the console's channel strips, following its routing to the recorder channels";

/* c8 ignore start -- click handler onto the real stores; the read is
   consoleCardMapStore.test.ts and the rename is recordTakeStore.test.ts. */
async function nameTracksFromConsole(ip: string | null): Promise<void> {
  if (!ip) return;
  await useConsoleCardMapStore.getState().load(ip);
  useRecordTakeStore.getState().applyConsoleNames({ onlyBlank: false });
}
/* c8 ignore stop */

function TrackRow({ row, consoleMark }: { row: TrackRowView; consoleMark: ConsoleNameResolution | null }): JSX.Element {
  const store = useRecordTakeStore.getState;

  /* c8 ignore start -- click dispatch, no jsdom; flipWidth() is recordTakeStore.test.ts and the enable rules are trackRows */
  function onFlip(to: TrackWidth): void {
    if (to !== row.width) void store().flipWidth(row.key);
  }
  /* c8 ignore stop */

  return (
    <li className="record-track-row" data-key={row.key} data-width={row.width} data-status={row.status} data-clip="false">
      <div className="record-track-header">
        <span className="record-track-accent" aria-hidden="true" />
        <span
          className="record-track-status"
          data-status={row.status}
          role="img"
          aria-label={TRACK_STATUS_TITLE[row.status]}
          title={TRACK_STATUS_TITLE[row.status]}
        />
        <span className="record-track-num">
          {row.number}
          {consoleMark && (
            <span
              className={`record-track-console-mark${consoleMark === 'assumed' ? ' assumed' : ''}`}
              title={consoleNameMarkTitle(consoleMark)}
              aria-label={consoleNameMarkTitle(consoleMark)}
            >
              {consoleMark === 'assumed' ? '◦' : '•'}
            </span>
          )}
        </span>
        <input
          // Remounts when the stored name changes (a recall), so defaultValue follows it.
          key={row.name}
          type="text"
          className="record-track-name"
          data-default={row.defaultName ? 'true' : 'false'}
          title={row.name}
          aria-label={trackNameLabel(row)}
          defaultValue={row.name}
          disabled={row.locked}
          spellCheck={false}
          autoComplete="off"
          /* c8 ignore start -- commit on blur / Enter, revert on Escape, no jsdom; renameTrack() is recordTakeStore.test.ts */
          onBlur={(e) => {
            store().renameTrack(row.key, e.target.value);
            e.target.value = store().armed.find((t) => armedKey(t) === row.key)?.label ?? row.name;
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') { e.currentTarget.value = row.name; e.currentTarget.blur(); }
          }}
          /* c8 ignore stop */
        />
        <span className="record-track-input">{row.inputLabel}</span>
        <span className="record-track-device" title={row.deviceName}>{row.deviceBadge}</span>
        <div className="record-track-flip" role="group" aria-label={FLIP_GROUP_LABEL}>
          <button
            type="button"
            data-width="mono"
            aria-pressed={row.width === 'mono'}
            disabled={row.mono.disabled}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => onFlip('mono')}
          >
            {MONO_LABEL}
          </button>
          <button
            type="button"
            data-width="stereo"
            aria-pressed={row.width === 'stereo'}
            disabled={row.stereo.disabled}
            title={row.stereo.title}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => onFlip('stereo')}
          >
            {STEREO_LABEL}
          </button>
        </div>
      </div>
      <div className="record-track-lane">
        <div className="record-meterbox" aria-hidden="true">
          {TICKS.map((t) => (
            <span key={t.db} className={`record-gridline${t.major ? ' major' : ''}`} data-align={t.align} style={{ left: `${t.percent}%` }} />
          ))}
          {(row.width === 'stereo' ? (['l', 'r'] as const) : ([null] as const)).map((leg) => (
            <span key={leg ?? 'mono'} className="record-track-meter" data-leg={leg ?? undefined}>
              <span className="record-track-meter-fill" style={{ width: '0%' }} />
              <span className="record-track-meter-peak" hidden />
              <span className="record-track-meter-clip" />
            </span>
          ))}
        </div>
        <span className="record-track-peak" data-readout={SILENT.state} title={PEAK_READOUT_TITLE}>{SILENT.text}</span>
        <button
          type="button"
          className="record-track-remove"
          aria-label={removeTrackLabel(row)}
          title={REMOVE_LABEL}
          disabled={row.locked}
          /* c8 ignore next -- click dispatch, no jsdom; disarm() is recordTakeStore.test.ts */
          onClick={() => { void store().disarm(row.key); }}
          dangerouslySetInnerHTML={{ __html: iconSvg('x', ICON_SIZE) }}
        />
      </div>
    </li>
  );
}
