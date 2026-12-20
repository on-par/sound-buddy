// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Mixer's Console view (console-surface.ts): bank bar, fader deck with the
// pinned Main strip, and the selected channel's trim, low cut and 4-band EQ
// deck. Markup only; every value comes from the pure view model. The only
// interactions are picking a bank, a strip and an EQ band, because the Mixer
// reads the console and never changes it.

import type { CSSProperties, JSX, KeyboardEvent } from 'react';
import { useMixerStore } from '../stores/mixerStore';
import {
  CONSOLE_BANKS_LABEL,
  CONSOLE_NO_CHANNELS,
  CONSOLE_PICK_STRIP,
  CONSOLE_VIEW_LABEL,
  CONSOLE_VIEW_ONLY,
  CURVE_HEIGHT,
  CURVE_WIDTH,
  EQ_GRID,
  EQ_LABEL,
  EQ_NOT_READ,
  BAND_IDS,
  FADER_TICKS,
  KNOB_BOX,
  LOW_CUT_LABEL,
  MASTER_TAG,
  MUTED_TAG,
  MUTE_KEY,
  PERCENT,
  THUMB_HEIGHT,
  THUMB_WIDTH,
  bandTitle,
  stepSelection,
  type BandCardView,
  type ConsoleDetailView,
  type ConsoleStripView,
  type ConsoleSurfaceView,
  type KnobView,
} from './console-surface';

export const FADER_ARIA = 'Fader';
export const EQ_CURVE_ARIA = 'EQ curve';
export const STRIPS_ARIA = 'Channel strips';
export const BANDS_ARIA = 'EQ bands';
export const STATE_ON = 'On';
export const STATE_OFF = 'Off';
export const MUTE_STATE: Readonly<Record<'muted' | 'open' | 'unread', string>> = {
  muted: 'Muted',
  open: 'Not muted',
  unread: 'Mute not read yet',
};

const TRAVEL_DECIMALS = 4;
const ANGLE_DECIMALS = 1;
const POSITION_DECIMALS = 2;

/** Roving tab order: one member of each arrow-key group sits in the Tab order. */
function rovingTabIndex(isStop: boolean): 0 | -1 {
  return isStop ? 0 : -1;
}

function percentPos(v: number): string {
  return `${v.toFixed(POSITION_DECIMALS)}%`;
}

/** Fader travel position (0..1) as a CSS custom property, so the stylesheet
 *  can place the cap and the ticks inside the slot minus the cap height. */
export function travelStyle(percent: number): CSSProperties {
  return { '--mxc-p': (percent / PERCENT).toFixed(TRAVEL_DECIMALS) } as CSSProperties;
}

function muteState(muted: boolean | null): string {
  return muted === null ? MUTE_STATE.unread : muted ? MUTE_STATE.muted : MUTE_STATE.open;
}

export function Knob({ knob, size = 'md' }: { knob: KnobView; size?: 'sm' | 'md' | 'lg' }): JSX.Element {
  return (
    <span className={`mxc-knob mxc-knob-${size}${knob.active ? '' : ' mxc-knob-off'}`} role="img" aria-label={`${knob.label} ${knob.valueText}`}>
      <span className="mxc-knob-l">{knob.label}</span>
      <span className="mxc-dial">
        <svg viewBox={`0 0 ${KNOB_BOX} ${KNOB_BOX}`} aria-hidden="true">
          <path className="mxc-dial-track" d={knob.track} />
          {knob.arc && <path className="mxc-dial-arc" d={knob.arc} />}
        </svg>
        <span className="mxc-dial-cap" />
        <span className="mxc-dial-ptr" style={{ transform: `rotate(${knob.angle.toFixed(ANGLE_DECIMALS)}deg)` }} />
      </span>
      <span className="mxc-knob-v">{knob.valueText}</span>
    </span>
  );
}

export function Lamp({ label, on }: { label: string; on: boolean }): JSX.Element {
  return (
    <span className={`mxc-lamp${on ? ' mxc-lamp-on' : ''}`} role="img" aria-label={`${label} ${on ? STATE_ON : STATE_OFF}`}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

function StripTop({ strip }: { strip: ConsoleStripView }): JSX.Element {
  return (
    <>
      <span className="mxc-scrib">
        <span className="mxc-scrib-h">{strip.header}</span>
        <span className="mxc-scrib-n" title={strip.name}>
          {strip.name}
        </span>
      </span>
      {strip.processing ? (
        <span className={`mxc-proc${strip.processing.read ? '' : ' mxc-proc-unread'}`}>
          <svg className="mxc-thumb" viewBox={`0 0 ${THUMB_WIDTH} ${THUMB_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
            <line className="mxc-thumb-zero" x1="0" y1={THUMB_HEIGHT / 2} x2={THUMB_WIDTH} y2={THUMB_HEIGHT / 2} />
            <path className="mxc-thumb-fill" d={strip.processing.thumb.fill} />
            <path className="mxc-thumb-line" d={strip.processing.thumb.line} />
          </svg>
          <span className="mxc-trim">{strip.processing.trim}</span>
        </span>
      ) : (
        <span className="mxc-proc mxc-proc-none">{strip.kind === 'main' ? MASTER_TAG : ''}</span>
      )}
    </>
  );
}

export function ConsoleStrip({ strip, tabbable = true }: { strip: ConsoleStripView; tabbable?: boolean }): JSX.Element {
  const cls = [
    'mxc-strip',
    `mxc-k-${strip.kind}`,
    strip.tintClass,
    strip.selected ? 'mxc-sel' : '',
    strip.muted ? 'mxc-muted' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div
      className={cls}
      data-strip={strip.key}
      data-channel={strip.kind === 'input' ? strip.index ?? undefined : undefined}
      /* c8 ignore next -- click dispatch, no jsdom */
      onClick={strip.selectable ? () => useMixerStore.getState().inspectChannel(strip.index) : undefined}
    >
      {strip.selectable ? (
        <button type="button" className="mxc-top" aria-pressed={strip.selected} data-channel={strip.index ?? undefined} tabIndex={rovingTabIndex(tabbable)}>
          <StripTop strip={strip} />
        </button>
      ) : (
        <div className="mxc-top">
          <StripTop strip={strip} />
        </div>
      )}
      <div className="mxc-fader-row">
        <div className="mxc-fader" role="img" aria-label={`${FADER_ARIA} ${strip.fader.readout}`}>
          <div className="mxc-scale" aria-hidden="true">
            {FADER_TICKS.map((t) => (
              <span key={t.label} className={`mxc-tick${t.unity ? ' mxc-tick-0' : ''}`} style={travelStyle(t.percent)}>
                <span>{t.label}</span>
                <i />
              </span>
            ))}
          </div>
          <div className="mxc-slot" aria-hidden="true">
            <span className="mxc-track" />
            <span className={`mxc-cap${strip.fader.read ? '' : ' mxc-cap-unread'}`} style={travelStyle(strip.fader.percent)}>
              <i />
            </span>
          </div>
        </div>
        {strip.meter && (
          <div className="mxc-meter" aria-hidden="true">
            {strip.meter.map((s, i) => (
              <i key={i} className={`mxc-seg mxc-seg-${s.tone}${s.lit ? ' mxc-lit' : ''}`} />
            ))}
          </div>
        )}
      </div>
      <span className={`mxc-lcd${strip.fader.read && !strip.muted ? '' : ' mxc-lcd-dim'}`}>{strip.fader.readout}</span>
      <span className={`mxc-key${strip.muted ? ' mxc-key-lit' : ''}${strip.muted === null ? ' mxc-key-unread' : ''}`} role="img" aria-label={muteState(strip.muted)}>
        {MUTE_KEY}
      </span>
    </div>
  );
}

/* c8 ignore start -- keyboard dispatch and focus move, no jsdom */
function onStripsKey(e: KeyboardEvent<HTMLDivElement>, selectable: readonly number[], current: number | null): void {
  const next = stepSelection(selectable, current, e.key);
  if (next === null) return;
  e.preventDefault();
  useMixerStore.getState().inspectChannel(next);
  e.currentTarget.querySelector<HTMLButtonElement>(`button[data-channel="${next}"]`)?.focus();
}

function onBandKey(e: KeyboardEvent<HTMLDivElement>, bands: readonly number[], current: number): void {
  const next = stepSelection(bands, current, e.key);
  if (next === null) return;
  e.preventDefault();
  useMixerStore.getState().selectBand(next);
  e.currentTarget.querySelector<HTMLButtonElement>(`button[data-band="${next}"]`)?.focus();
}
/* c8 ignore stop */

function BandCard({ band }: { band: BandCardView }): JSX.Element {
  // Exactly one card is selected (bands 1 to 4 always render), so it is the tab stop.
  return (
    <button
      type="button"
      className={`mxc-band mxc-b${band.band}${band.selected ? ' mxc-band-sel' : ''}${band.read ? '' : ' mxc-band-unread'}`}
      aria-pressed={band.selected}
      data-band={band.band}
      tabIndex={rovingTabIndex(band.selected)}
      /* c8 ignore next -- click dispatch, no jsdom */
      onClick={() => useMixerStore.getState().selectBand(band.band)}
    >
      <span className="mxc-band-h">
        <span className="mxc-band-t">{bandTitle(band.band)}</span>
        <span className="mxc-type">{band.short}</span>
      </span>
      <span className="mxc-knobs">
        <Knob knob={band.freq} size="sm" />
        <Knob knob={band.gain} size="sm" />
        <Knob knob={band.q} size="sm" />
      </span>
    </button>
  );
}

export function ConsoleDetail({ detail }: { detail: ConsoleDetailView }): JSX.Element {
  const nodeBands = detail.nodes.map((n) => n.band);
  return (
    <section className="mxc-detail" id="mixer-console-detail" aria-label={`${detail.header} ${detail.name}`} data-channel={detail.index}>
      <div className="mxc-detail-h">
        <span className={`mxc-detail-ch ${detail.tintClass}`}>{detail.header}</span>
        <span className="mxc-detail-name">{detail.name}</span>
        {detail.muted && <span className="mxc-tag-muted">{MUTED_TAG}</span>}
        <span className="mxc-spacer" />
        <span className="mxc-view-only">{CONSOLE_VIEW_ONLY}</span>
        {detail.readAge && <span className="mxc-age">{detail.readAge}</span>}
        <Lamp label={EQ_LABEL} on={detail.eqOn} />
        <span className="mxc-lcd mxc-lcd-lg">{detail.readout}</span>
      </div>
      <div className="mxc-detail-body">
        <div className="mxc-input-col">
          <Knob knob={detail.trim} size="lg" />
          {detail.lowCut && (
            <span className="mxc-lowcut">
              <Lamp label={LOW_CUT_LABEL} on={detail.lowCut.on} />
              <Knob knob={detail.lowCut.freq} />
            </span>
          )}
        </div>
        <div className="mxc-eq-col">
          <div
            className={`mxc-curve${detail.eqOn ? '' : ' mxc-curve-off'}`}
            role="group"
            aria-label={EQ_CURVE_ARIA}
            /* c8 ignore next -- keyboard dispatch, no jsdom */
            onKeyDown={(e) => onBandKey(e, nodeBands, detail.selectedBand)}
          >
            <svg viewBox={`0 0 ${CURVE_WIDTH} ${CURVE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
              {EQ_GRID.freqLines.map((l) => (
                <line key={`f${l.x}`} className={l.major ? 'mxc-grid-major' : 'mxc-grid'} x1={(l.x / PERCENT) * CURVE_WIDTH} y1="0" x2={(l.x / PERCENT) * CURVE_WIDTH} y2={CURVE_HEIGHT} />
              ))}
              {EQ_GRID.dbLines.map((l) => (
                <line key={`d${l.y}`} className={l.zero ? 'mxc-grid-zero' : 'mxc-grid'} x1="0" y1={(l.y / PERCENT) * CURVE_HEIGHT} x2={CURVE_WIDTH} y2={(l.y / PERCENT) * CURVE_HEIGHT} />
              ))}
              <path className="mxc-curve-fill" d={detail.curve.fill} />
              <path className="mxc-curve-line" d={detail.curve.line} />
            </svg>
            {EQ_GRID.freqLabels.map((l) => (
              <span key={l.label} className="mxc-curve-fl" style={{ left: percentPos(l.x) }} aria-hidden="true">
                {l.label}
              </span>
            ))}
            {EQ_GRID.dbLabels.map((l) => (
              <span key={l.label} className="mxc-curve-dl" style={{ top: percentPos(l.y) }} aria-hidden="true">
                {l.label}
              </span>
            ))}
            {detail.nodes.map((n) => (
              <button
                key={n.band}
                type="button"
                className={`mxc-node mxc-b${n.band}${n.selected ? ' mxc-node-sel' : ''}`}
                style={{ left: percentPos(n.x), top: percentPos(n.y) }}
                aria-pressed={n.selected}
                aria-label={bandTitle(n.band)}
                data-band={n.band}
                tabIndex={rovingTabIndex(n.band === detail.nodeTabStop)}
                /* c8 ignore next -- click dispatch, no jsdom */
                onClick={() => useMixerStore.getState().selectBand(n.band)}
              >
                {n.band}
              </button>
            ))}
            {!detail.eqRead && <span className="mxc-curve-note">{EQ_NOT_READ}</span>}
          </div>
          <div
            className="mxc-bands"
            role="group"
            aria-label={BANDS_ARIA}
            /* c8 ignore next -- keyboard dispatch, no jsdom */
            onKeyDown={(e) => onBandKey(e, BAND_IDS, detail.selectedBand)}
          >
            {detail.bands.map((b) => (
              <BandCard key={b.band} band={b} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function MixerConsole({ view, selected }: { view: ConsoleSurfaceView; selected: number | null }): JSX.Element {
  return (
    <section className="mxc" id="mixer-console" aria-label={CONSOLE_VIEW_LABEL}>
      <div className="mxc-banks" role="group" aria-label={CONSOLE_BANKS_LABEL}>
        {view.banks.map((b) => (
          <button
            key={b.id}
            type="button"
            className={`mxc-bank${b.id === view.bank?.id ? ' mxc-bank-on' : ''}`}
            aria-pressed={b.id === view.bank?.id}
            data-bank={b.id}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => useMixerStore.getState().showBank(b.id)}
          >
            {b.label}
          </button>
        ))}
      </div>
      <div className="mxc-surface">
        <div
          className="mxc-strips"
          role="group"
          aria-label={STRIPS_ARIA}
          /* c8 ignore next -- keyboard dispatch, no jsdom */
          onKeyDown={(e) => onStripsKey(e, view.selectable, selected)}
        >
          {view.strips.length === 0 ? (
            <p className="mxc-empty">{CONSOLE_NO_CHANNELS}</p>
          ) : (
            view.strips.map((s) => <ConsoleStrip key={s.key} strip={s} tabbable={s.index === view.stripTabStop} />)
          )}
        </div>
        <span className="mxc-divider" aria-hidden="true" />
        <ConsoleStrip strip={view.main} />
      </div>
      {view.bank?.kind === 'input' &&
        (view.detail ? <ConsoleDetail detail={view.detail} /> : <p className="mxc-pick">{CONSOLE_PICK_STRIP}</p>)}
    </section>
  );
}
