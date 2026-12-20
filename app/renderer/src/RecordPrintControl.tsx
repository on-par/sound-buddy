// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// "Print processed mix" on the Record tab (ADR-0174): opt-in, off by
// default. When on, the next take records the tracks through the native live
// engine and also writes what the mix sounds like: main.wav plus one WAV per
// chosen bus in <take>/print/. Dry stems are recorded either way. The mix is
// the default (every track to Main) or a recorded session's saved mix
// (load-session-mix, ADR-0173); Play out
// sends Main to an output pair of the same interface. While a take records,
// only Play out can change (hot-swapped); the rest is locked to the take.
// Rules: record-print.ts; state: stores/recordPrintStore.ts.

import type { JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useRecordPrintStore } from './stores/recordPrintStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { iconSvg } from './report-card';
import { PRINT_OUTPUT_PAIR_COUNT, outputPairLabel, printBusChoices, printStatusLine } from './record-print';

export const PRINT_TOGGLE_LABEL = 'Print processed mix';
export const DRY_STEMS_NOTE = 'Dry stems are always recorded. The print adds main.wav and one WAV per chosen bus.';
export const DEFAULT_MIX_LABEL = 'Default mix (every track to Main)';
const MAIN_ALWAYS_NOTE = 'Main is always printed.';
const CARET_SIZE = 14;
const PAIR_STEP = 2;
const PAIRS = Array.from({ length: PRINT_OUTPUT_PAIR_COUNT }, (_, i) => i * PAIR_STEP);

export default function RecordPrintControl(): JSX.Element {
  const print = useStoreShallow(useRecordPrintStore, (s) => ({ setup: s.setup, status: s.status, error: s.error }));
  const take = useStoreShallow(useRecordTakeStore, (s) => ({ phase: s.phase, trackCount: s.armed.length }));
  const locked = take.phase !== 'idle';
  const { setup } = print;
  const buses = printBusChoices(setup);
  const status = printStatusLine(print.status);

  /* c8 ignore start -- event dispatch, no jsdom; the actions are covered in recordPrintStore.test.ts */
  const store = () => useRecordPrintStore.getState();
  const onToggle = (on: boolean) => store().setEnabled(on);
  const onLoad = () => void store().loadMix(take.trackCount);
  const onDefault = () => store().useDefaultMix();
  const onBus = (id: string) => store().toggleBus(id);
  const onOutput = (value: string) => void store().setPlayOutPair(value === '' ? null : Number(value));
  /* c8 ignore stop */

  return (
    <div className="record-print" role="group" aria-label={PRINT_TOGGLE_LABEL}>
      <label className="record-print-toggle">
        <input
          type="checkbox"
          id="record-print-toggle"
          checked={setup.enabled}
          disabled={locked}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span>{PRINT_TOGGLE_LABEL}</span>
      </label>
      <span className="record-print-note" id="record-print-dry-note">{DRY_STEMS_NOTE}</span>
      {setup.enabled && (
        <div className="record-print-options">
          <span className="record-print-mix" id="record-print-mix-name">
            {setup.mixName ?? DEFAULT_MIX_LABEL}
          </span>
          <button type="button" id="record-print-load" className="btn btn-secondary sm" disabled={locked} onClick={onLoad}>
            Use a session's mix…
          </button>
          {setup.mix && (
            <button type="button" id="record-print-default" className="btn btn-ghost sm" disabled={locked} onClick={onDefault}>
              Use default mix
            </button>
          )}
          {buses.length === 0 ? (
            <span className="record-print-note">{MAIN_ALWAYS_NOTE}</span>
          ) : (
            <span className="record-print-buses" role="group" aria-label="Buses to print">
              {buses.map((b) => (
                <label key={b.id}>
                  <input
                    type="checkbox"
                    id={`record-print-bus-${b.id}`}
                    checked={b.checked}
                    disabled={locked}
                    onChange={() => onBus(b.id)}
                  />
                  <span>{b.name}</span>
                </label>
              ))}
            </span>
          )}
          <label className="record-print-note" htmlFor="record-print-output">Play Main out on</label>
          <div className="select-wrap record-print-output-wrap">
            <select
              id="record-print-output"
              aria-label="Play Main out on"
              value={setup.playOutPair === null ? '' : String(setup.playOutPair)}
              onChange={(e) => onOutput(e.target.value)}
            >
              <option value="">Off (print only)</option>
              {PAIRS.map((p) => <option key={p} value={String(p)}>{outputPairLabel(p)}</option>)}
            </select>
            <span className="select-caret" dangerouslySetInnerHTML={{ __html: iconSvg('chevron-down', CARET_SIZE) }} />
          </div>
        </div>
      )}
      {status && <span className="record-print-status" id="record-print-status" aria-live="polite">{status}</span>}
      {print.error && <span className="record-print-error" role="alert">{print.error}</span>}
    </div>
  );
}
