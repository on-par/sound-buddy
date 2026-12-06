// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Input level control: a slider for the room input Analyze listens to in Live
// mode, plus a live peak meter to set it by eye. Rendered by
// AnalyzeLiveEqPanel inline on the Live/File toggle row, only while the room
// stream is active (start-measurement is Pro gated in main, so this is Pro
// only with no feature flag). All decisions live in input-level.ts; this file
// is the view plus the effect wiring (read on open, push the trim to the
// stream, poll for System Settings changes).

import { useEffect, useRef, useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useSettingsStore } from './stores/settingsStore';
import { getSoundBuddy } from './useElectron';
import { levelPercent } from './live-capture-panel';
import { iconSvg } from './report-card';
import {
  createInputLevelController,
  roomPeakDb,
  latestOnly,
  errorCode,
  shouldPoll,
  mergeReadView,
  needsTrimApply,
  INPUT_LEVEL_POLL_MS,
  TRIM_STEP_DB,
  type InputLevelController,
  type InputLevelView,
} from './input-level';
import { TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';

const PERCENT = 100;
const INFO_ICON_PX = 14;
const TRIM_NOTE = 'This input has no level control Sound Buddy can set, so this slider is a software trim. It only changes the level Sound Buddy analyzes. It cannot prevent clipping that already happened upstream in the console, Dante, or the converter.';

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

interface InputLevelPanelProps {
  view: InputLevelView;
  peakDb: number | null;
  onVolume(volume: number): void;
  onTrim(db: number): void;
}

export function InputLevelPanel({ view, peakDb, onVolume, onTrim }: InputLevelPanelProps): JSX.Element {
  const hardware = view.mode === 'hardware';
  const value = hardware ? Math.round((view.volume ?? 0) * PERCENT) : view.trimDb;
  const readout = hardware ? `${value}%` : formatTrimDb(view.trimDb);
  const meterPct = levelPercent(peakDb ?? Number.NEGATIVE_INFINITY, peakDb === null);
  return (
    // One compact inline group on the Live/File toggle row. The device name,
    // the peak reading, and the trim note live in tooltips (title), so the
    // row stays one line and the graph keeps its height.
    <div id="input-level" className="input-level" data-mode={view.mode}>
      <span className="input-level-label" title={view.key}>Input level</span>
      <input
        id="input-level-slider"
        type="range"
        aria-label="Input level"
        min={hardware ? 0 : TRIM_MIN_DB}
        max={hardware ? PERCENT : TRIM_MAX_DB}
        step={hardware ? 1 : TRIM_STEP_DB}
        value={value}
        /* c8 ignore next 4 -- change dispatch, no jsdom in this harness */
        onChange={(e) => {
          const n = Number(e.target.value);
          if (hardware) onVolume(n / PERCENT); else onTrim(n);
        }}
      />
      {hardware
        ? <span className="input-level-value" id="input-level-volume">{readout}</span>
        : <>
          <span className="input-level-value" id="input-level-trim-db">{readout}</span>
          <span className="input-level-tag" id="input-level-trim-tag">Software trim</span>
          <span
            className="input-level-info"
            id="input-level-trim-note"
            role="img"
            tabIndex={0}
            aria-label={TRIM_NOTE}
            title={TRIM_NOTE}
            dangerouslySetInnerHTML={{ __html: iconSvg('info', INFO_ICON_PX) }}
          />
        </>}
      <div className="input-level-meter" role="meter" aria-label="Input peak"
        aria-valuemin={0} aria-valuemax={PERCENT} aria-valuenow={Math.round(meterPct)}
        title={peakDb === null ? undefined : `${peakDb.toFixed(1)} dBFS`}>
        <div className="input-level-meter-fill" style={{ width: `${meterPct}%` }} />
      </div>
      {view.error && <span className="input-level-error" id="input-level-error">{view.error}</span>}
    </div>
  );
}

export default function InputLevelControl({ deviceName }: { deviceName: string }): JSX.Element | null {
  // Rounded peak only (see roomPeakDb), so this small leaf re-renders when the
  // meter visibly moves and the parent panel never re-renders at meter rate.
  const peakDb = useStoreShallow(useLiveCaptureStore, (st) => roomPeakDb(st.lastMeasurementChannels));
  const [view, setView] = useState<InputLevelView | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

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
        console.warn(`input-level: read failed device="${deviceName}" code=${errorCode(err)}`);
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

  if (!view) return null;
  return (
    <InputLevelPanel
      view={view}
      peakDb={peakDb}
      /* c8 ignore next 8 -- slider handlers, no jsdom in this harness */
      onVolume={(volume) => {
        setView({ ...view, volume });
        void commitVolume(volume);
      }}
      onTrim={(db) => {
        setView({ ...view, trimDb: db });
        void commitTrim(db);
      }}
    />
  );
}
