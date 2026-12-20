// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab track list: one dense row per track (number, editable name,
// device, input, a Mono | Stereo flip, an armed / recording status dot, a
// live meter, Remove), the add bar (device + free mono input, Add track, Add
// all inputs), Hear, and the store's notice and monitor error. Every track
// in the list records; the status dot is an indicator, not a record enable
// toggle. Editing is locked while a take runs. Meter fills are patched on the
// DOM from a recordTakeStore subscription, never React state (ADR-0005).
// Rules live in record-panel-view.ts / record-tracks.ts.

import { useEffect, useRef, useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { iconSvg } from './report-card';
import { armedKey, recordSurfacePhase, RECORD_INPUTS_IDLE_STATUS } from './record-take';
import {
  addBarView,
  meterLevel,
  removeTrackLabel,
  trackListStatus,
  trackNameLabel,
  trackRows,
  ADD_ALL_INPUTS_LABEL,
  ADD_DEVICE_LABEL,
  ADD_INPUT_LABEL,
  ADD_TRACK_LABEL,
  COLUMN_DEVICE,
  COLUMN_INPUT,
  COLUMN_LEVEL,
  COLUMN_NUMBER,
  COLUMN_TRACK,
  DISMISS_LABEL,
  FLIP_GROUP_LABEL,
  HEAR_LABEL,
  HEAR_TITLE,
  MONO_LABEL,
  NO_DEVICES_HINT,
  REMOVE_LABEL,
  STEREO_LABEL,
  TRACK_LIST_LABEL,
  TRACK_STATUS_TITLE,
  type TrackRowView,
} from './record-panel-view';
import type { TrackWidth } from './record-tracks';

const ICON_SIZE = 14;

export default function RecordTrackList(): JSX.Element {
  const devices = useStoreShallow(useLiveCaptureStore, (s) => s.devices);
  const take = useStoreShallow(useRecordTakeStore, (s) => ({
    phase: s.phase,
    armed: s.armed,
    hear: s.hear,
    notice: s.notice,
    monitorError: s.monitorError,
    playback: s.playback,
  }));
  const [deviceChoice, setDeviceChoice] = useState('');
  const [channelChoice, setChannelChoice] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  /* c8 ignore start -- meter rate DOM patch from a store subscription (ADR-0005:
     never re-render at meter rate); no jsdom here. The level math is
     meterLevel (record-panel-view.test.ts) and the level bookkeeping is
     recordTakeStore.onMonitorEvent (recordTakeStore.test.ts). The cleanup
     only unsubscribes; it never stops the monitor. */
  useEffect(() => {
    let frame = 0;
    const unsubscribe = useRecordTakeStore.subscribe((state, prev) => {
      if (state.levels === prev.levels || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const levels = useRecordTakeStore.getState().levels;
        listRef.current?.querySelectorAll<HTMLElement>('.record-track-row[data-key]').forEach((rowEl) => {
          const level = meterLevel(levels[rowEl.dataset.key ?? '']);
          const bar = rowEl.querySelector<HTMLElement>('.record-track-meter-fill');
          if (bar) bar.style.width = `${level.percent}%`;
          rowEl.dataset.level = level.state;
        });
      });
    });
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  /* c8 ignore stop */

  const add = addBarView({ devices, tracks: take.armed, deviceChoice, channelChoice, takePhase: take.phase });
  const rows = trackRows({ tracks: take.armed, devices, takePhase: take.phase });
  const surface = recordSurfacePhase({ takePhase: take.phase, armedCount: take.armed.length, playback: take.playback });
  const status = trackListStatus(surface, take.armed.length, take.hear);
  const store = useRecordTakeStore.getState;

  return (
    <section className="record-tracks" aria-label={TRACK_LIST_LABEL} data-phase={surface}>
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
                  : <option value="">{COLUMN_INPUT}</option>}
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
      <div className="record-track-head" aria-hidden="true">
        <span />
        <span className="record-track-num">{COLUMN_NUMBER}</span>
        <span>{COLUMN_TRACK}</span>
        <span>{COLUMN_DEVICE}</span>
        <span>{COLUMN_INPUT}</span>
        <span />
        <span>{COLUMN_LEVEL}</span>
        <span />
      </div>
      <ul id="record-track-list" className="record-track-list" ref={listRef}>
        {rows.length === 0
          ? <li className="record-track-empty">{RECORD_INPUTS_IDLE_STATUS}</li>
          : rows.map((r) => <TrackRow key={r.key} row={r} />)}
      </ul>
    </section>
  );
}

function TrackRow({ row }: { row: TrackRowView }): JSX.Element {
  const store = useRecordTakeStore.getState;

  /* c8 ignore start -- click dispatch, no jsdom; flipWidth() is recordTakeStore.test.ts and the enable rules are trackRows */
  function onFlip(to: TrackWidth): void {
    if (to !== row.width) void store().flipWidth(row.key);
  }
  /* c8 ignore stop */

  return (
    <li className="record-track-row" data-key={row.key} data-width={row.width} data-status={row.status} data-level="off">
      <span
        className="record-track-status"
        data-status={row.status}
        role="img"
        aria-label={TRACK_STATUS_TITLE[row.status]}
        title={TRACK_STATUS_TITLE[row.status]}
      />
      <span className="record-track-num">{row.number}</span>
      <input
        // Remounts when the stored name changes (a recall), so defaultValue follows it.
        key={row.name}
        type="text"
        className="record-track-name"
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
      <span className="record-track-device" title={row.deviceName}>{row.deviceName}</span>
      <span className="record-track-input">{row.inputLabel}</span>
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
      <span className="record-track-meter" aria-hidden="true">
        <span className="record-track-meter-fill" style={{ width: '0%' }} />
      </span>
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
    </li>
  );
}
