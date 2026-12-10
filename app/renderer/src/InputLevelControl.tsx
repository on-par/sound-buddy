// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Input level control: a slider for the room input Analyze listens to in Live
// mode, plus a live peak meter to set it by eye. Rendered by
// AnalyzeLiveEqPanel inline to the right of the Live/File toggle (a compact
// cluster: ident, slider over a thin meter, readout, and in the trim state a
// badge plus an info popover holding the trim note), only while the room
// stream is active (start-measurement is Pro gated in main, so this is Pro
// only with no feature flag). All decisions live in input-level.ts; this file
// is the view plus the effect wiring (read on open, push the trim to the
// stream, poll for System Settings changes).

import { useEffect, useRef, useState, type CSSProperties, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useSettingsStore } from './stores/settingsStore';
import { getSoundBuddy } from './useElectron';
import {
  createInputLevelController,
  roomPeakDb,
  latestOnly,
  errorCode,
  shouldPoll,
  mergeReadView,
  needsTrimApply,
  meterPercent,
  isClipPeak,
  nextPeakHold,
  nextAnnouncement,
  sliderPercent,
  sliderKeyValue,
  sliderResetValue,
  stopEscapeAtPopover,
  nextPopoverOpen,
  popoverDelayMs,
  peakSettleMs,
  announceSettleMs,
  INPUT_LEVEL_POLL_MS,
  PEAK_HOLD_MS,
  TRIM_FINE_STEP_DB,
  METER_FLOOR_DB,
  type InfoPopoverEvent,
  type InfoPopoverState,
  type PeakHold,
  type Announcement,
  type InputLevelController,
  type InputLevelView,
} from './input-level';
import { TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';

const PERCENT = 100;
// The top of the peak meter's scale (digital full scale).
const FULL_SCALE_DB = 0;

let sharedController: InputLevelController | null = null;
/* c8 ignore start -- binds the controller to the real IPC bridge and settings
   store; the controller's behavior is tested in input-level.test.ts with
   stubbed deps. */
function controller(): InputLevelController {
  sharedController ??= createInputLevelController({
    api: {
      getInputLevel: (name) => getSoundBuddy().getInputLevel(name),
      setInputLevel: (name, volume) => getSoundBuddy().setInputLevel(name, volume),
      setInputTrim: (db) => getSoundBuddy().setInputTrim(db),
    },
    getRemembered: () => {
      const settings = useSettingsStore.getState().settings;
      return settings ? settings.inputLevels ?? {} : null;
    },
    remember: (next) => useSettingsStore.getState().updateSettings({ inputLevels: next }),
    logWarn: (msg) => console.warn(msg),
  });
  return sharedController;
}
/* c8 ignore stop */

export function formatTrimDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

// Shown for the device, value, and peak before a device read lands.
const EMPTY = '\u2014';

interface InputLevelPanelProps {
  /** Null before the first device read lands: the control holds its place,
   *  disabled. */
  view: InputLevelView | null;
  peakDb: number | null;
  /** The meter's peak-hold (dBFS), or null for no tick. */
  holdDb: number | null;
  /** The throttled dBFS text for the polite live region. */
  announce: string;
  onVolume(volume: number): void;
  onTrim(db: number): void;
}

export function InputLevelPanel({ view, peakDb, holdDb, announce, onVolume, onTrim }: InputLevelPanelProps): JSX.Element {
  const [popoverState, setPopoverState] = useState<InfoPopoverState>('closed');
  const open = popoverState !== 'closed';
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlRef = useRef<HTMLDivElement>(null);
  const disabled = view === null;
  const mode = view?.mode ?? 'hardware';
  const hardware = mode === 'hardware';
  const trim = !disabled && !hardware;
  const value = !view ? 0 : hardware ? Math.round((view.volume ?? 0) * PERCENT) : view.trimDb;
  const readout = !view ? EMPTY : hardware ? `${value}%` : formatTrimDb(view.trimDb);
  const shownPeak = disabled ? null : peakDb;
  const meterPct = meterPercent(shownPeak);
  const clip = isClipPeak(shownPeak);
  const holdPct = disabled || holdDb === null ? null : meterPercent(holdDb);
  const peakText = shownPeak === null ? '' : `${shownPeak.toFixed(1)} dBFS`;
  // The meter's accessible value is the peak in dBFS (its visible readout),
  // resting at the scale floor with no reading.
  const meterDb = Math.min(FULL_SCALE_DB, Math.max(METER_FLOOR_DB, shownPeak ?? METER_FLOOR_DB));

  /* c8 ignore start -- slider input, popover timers and document listeners,
     no jsdom in this harness; the key, reset, and popover decisions are
     tested in input-level.test.ts. */
  const commit = (n: number) => { if (hardware) onVolume(n / PERCENT); else onTrim(n); };
  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const popover = (event: InfoPopoverEvent) => {
    clearTimer();
    const apply = () => setPopoverState((st) => nextPopoverOpen(st, event));
    const delay = popoverDelayMs(popoverState, event);
    if (delay > 0) timer.current = setTimeout(apply, delay); else apply();
  };
  useEffect(() => {
    if (!open) return;
    // Capture phase, so stopping Escape here keeps it from the other Analyze
    // layers' document keydown listeners.
    const onKey = (e: KeyboardEvent) => { if (stopEscapeAtPopover(open, e)) popover('escape'); };
    const onDown = (e: PointerEvent) => {
      if (!controlRef.current?.contains(e.target as Node)) popover('outside');
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);
  useEffect(() => clearTimer, []);
  // Leaving the trim state drops the note and any pending hover open.
  useEffect(() => { if (!trim) { clearTimer(); setPopoverState('closed'); } }, [trim]);
  const hover = {
    onPointerEnter: () => popover('hover'),
    onPointerLeave: () => popover('leave'),
  };
  /* c8 ignore stop */

  return (
    <div id="input-level" ref={controlRef} className="il-control" data-mode={mode}
      role="group" aria-label="Input level" aria-disabled={disabled || undefined}>
      <div className="il-main">
        <div className="il-ident">
          <span className="il-label">Input level</span>
          <span className="il-device" tabIndex={view ? 0 : undefined} title={view?.key}>{view?.key || EMPTY}</span>
        </div>
        <div className="il-slider">
          <input
            id="input-level-slider"
            type="range"
            aria-label="Input level"
            aria-valuetext={readout}
            min={hardware ? 0 : TRIM_MIN_DB}
            max={hardware ? PERCENT : TRIM_MAX_DB}
            step={hardware ? 1 : TRIM_FINE_STEP_DB}
            value={value}
            disabled={disabled}
            style={{ '--il-pos': `${sliderPercent(mode, value)}%` } as CSSProperties}
            /* c8 ignore start -- input dispatch, no jsdom in this harness */
            onChange={(e) => commit(Number(e.target.value))}
            onKeyDown={(e) => {
              const next = sliderKeyValue(mode, value, e.key, e.shiftKey);
              if (next === null) return;
              e.preventDefault();
              commit(next);
            }}
            onDoubleClick={() => {
              const reset = sliderResetValue(mode);
              if (reset !== null) commit(reset);
            }}
            /* c8 ignore stop */
          />
          <div className={`il-meter${clip ? ' is-clip' : ''}`} role="meter" aria-label="Input peak"
            aria-valuemin={METER_FLOOR_DB} aria-valuemax={FULL_SCALE_DB} aria-valuenow={meterDb}
            aria-valuetext={peakText || undefined}>
            <div className="il-meter-fill" style={{ width: `${meterPct}%` }} />
            {holdPct !== null && <div className="il-meter-hold" style={{ left: `${holdPct}%` }} />}
          </div>
        </div>
        <div className="il-readout">
          <span className="il-value" id={trim ? 'input-level-trim-db' : 'input-level-volume'}>{readout}</span>
          <span className={`il-peak${clip ? ' is-clip' : ''}`}>
            {disabled ? EMPTY : peakText}
          </span>
          <span className="il-sr" aria-live="polite">{disabled ? '' : announce}</span>
        </div>
        {trim && <>
          <span className="il-badge" id="input-level-trim-tag">Software trim</span>
          <button
            type="button"
            id="input-level-info"
            className="il-info"
            data-open={open || undefined}
            aria-label="About software trim"
            title="About software trim"
            aria-describedby="input-level-trim-note"
            /* c8 ignore next -- click dispatch, no jsdom in this harness */
            onClick={() => popover('click')}
            {...hover}
          >i</button>
          <div className="il-popover" id="input-level-trim-note" role="tooltip" hidden={!open} {...hover}>
            This slider adjusts only the level Sound Buddy analyzes. If you see clipping, turn the level down at the console, the Dante output, or the converter.
          </div>
        </>}
      </div>
      {view?.error && <p className="device-hint" id="input-level-error">{view.error}</p>}
    </div>
  );
}

export default function InputLevelControl({ deviceName }: { deviceName: string }): JSX.Element {
  // Rounded peak only (see roomPeakDb), so this small leaf re-renders when the
  // meter visibly moves and the parent panel never re-renders at meter rate.
  const peakDb = useStoreShallow(useLiveCaptureStore, (st) => roomPeakDb(st.lastMeasurementChannels));
  const [view, setView] = useState<InputLevelView | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const holdRef = useRef<PeakHold | null>(null);
  const announceRef = useRef<Announcement | null>(null);
  const [, settle] = useState(0);

  /* c8 ignore start -- effect scheduling and slider commits, no jsdom in this
     harness; read/poll/set/trim decisions are tested in input-level.test.ts. */
  useEffect(() => {
    let cancelled = false;
    // One read at a time: a slow helper run must not stack polls behind it.
    let reading = false;
    // The view the stream trim was last pushed for (null: not yet).
    let applied: InputLevelView | null = null;
    const read = async () => {
      reading = true;
      try {
        const next = await controller().read(deviceName);
        if (cancelled || !next) return;
        const shown = mergeReadView(applied && viewRef.current, next);
        setView(shown);
        if (needsTrimApply(applied, shown)) {
          applied = shown;
          await controller().applyTrim(shown);
        }
      } catch (err) {
        controller().readError(deviceName, err);
      } finally {
        reading = false;
      }
    };
    void read();
    const id = setInterval(() => {
      if (reading) return;
      if (shouldPoll(applied && viewRef.current)) void read();
    }, INPUT_LEVEL_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [deviceName]);

  const commitVolume = useRef(latestOnly(async (volume: number) => {
    const current = viewRef.current;
    if (!current) return;
    try {
      setView(await controller().setVolume(current, volume));
    } catch (err) {
      console.warn(`input-level: set failed device="${current.key}" code=${errorCode(err)}`);
    }
  })).current;
  const commitTrim = useRef(latestOnly(async (db: number) => {
    const current = viewRef.current;
    if (!current) return;
    try {
      setView(await controller().setTrim(current, db));
    } catch (err) {
      console.warn(`input-level: trim failed device="${current.key}" code=${errorCode(err)}`);
    }
  })).current;
  /* c8 ignore stop */

  // Peak-hold and the throttled live-region text follow each rendered peak
  // (this leaf re-renders only when the rounded peak moves).
  const now = Date.now();
  holdRef.current = nextPeakHold(holdRef.current, peakDb, now);
  const peakText = peakDb === null ? null : `${peakDb.toFixed(1)} dBFS`;
  announceRef.current = peakText === null
    ? announceRef.current
    : nextAnnouncement(announceRef.current, peakText, now);
  // This leaf only re-renders when the rounded peak moves, so a held tick or
  // a throttled announcement would freeze on a steady signal: re-render once
  // when the earlier of the two is due.
  const settleIn = [peakSettleMs(holdRef.current, peakDb, now, PEAK_HOLD_MS), announceSettleMs(announceRef.current, peakText, now)]
    .filter((ms): ms is number => ms !== null);
  const settleMs = settleIn.length ? Math.min(...settleIn) : null;
  /* c8 ignore start -- timer scheduling, no jsdom in this harness; the due
     times are tested in input-level.test.ts (peakSettleMs, announceSettleMs). */
  useEffect(() => {
    if (settleMs === null) return;
    const id = setTimeout(() => settle((n) => n + 1), settleMs);
    return () => clearTimeout(id);
  });
  /* c8 ignore stop */

  return (
    <InputLevelPanel
      view={view}
      peakDb={peakDb}
      holdDb={holdRef.current?.db ?? null}
      announce={announceRef.current?.text ?? ''}
      /* c8 ignore start -- slider handlers, no jsdom in this harness */
      onVolume={(volume) => {
        if (view) setView({ ...view, volume });
        void commitVolume(volume);
      }}
      onTrim={(db) => {
        if (view) setView({ ...view, trimDb: db });
        void commitTrim(db);
      }}
      /* c8 ignore stop */
    />
  );
}
