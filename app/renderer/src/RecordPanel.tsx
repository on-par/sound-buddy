// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab body, portaled onto #record-island by App.tsx and mounted
// once at boot: it never unmounts on a mode switch, so a take keeps rolling
// across Record, Analyze and back. Nothing here starts or stops recording,
// the monitor or a track on mount or unmount (mode-switch.ts starts the
// monitor lazily on tab entry). Layout: a top bar (transport left, rigs
// right), Print processed mix (ADR-0174), the folder note and errors, the last take, then the track list,
// which scrolls inside the tab while the bars stay put.

import type { JSX } from 'react';
import RecordTransport, { RecordMessages, RecordTakeStrip } from './RecordTransport';
import RecordTrackList from './RecordTrackList';
import RecordRigBar from './RecordRigBar';
import RecordPrintControl from './RecordPrintControl';
import { RECORD_PANEL_LABEL } from './record-panel-view';

export default function RecordPanel(): JSX.Element {
  return (
    <section className="record-panel" aria-label={RECORD_PANEL_LABEL}>
      <div className="record-topbar">
        <RecordTransport />
        <RecordRigBar />
      </div>
      <RecordPrintControl />
      <RecordMessages />
      <RecordTakeStrip />
      <RecordTrackList />
    </section>
  );
}
