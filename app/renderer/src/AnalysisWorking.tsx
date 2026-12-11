// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// #1895: the #125 stage progress and Cancel, shown under each audio dropzone
// as well as in the spectrum panel. Analyze hides the spectrum panel, so
// without this a drop there showed nothing until the grade appeared.

import type { JSX } from 'react';
import { iconSvg } from './report-card';
import { useStoreShallow } from './stores/useStoreShallow';
import { useAnalysisStore } from './stores/analysisStore';
import { ANALYSIS_STAGES, useSpectrumStore, type AnalysisStage } from './stores/spectrumStore';

export function AnalysisStages({ stagesDone }: { stagesDone: readonly AnalysisStage[] }): JSX.Element {
  return (
    <>
      <p>Analyzing audio…</p>
      <div className="stage-stepper">
        {ANALYSIS_STAGES.map(({ stage, label }) => (
          <div className={'stage-row' + (stagesDone.includes(stage) ? ' done' : '')} data-stage={stage} key={stage}>
            <span className="stage-icon">
              <span className="stage-spin" />
              <span className="stage-check" dangerouslySetInnerHTML={{ __html: iconSvg('check', 14) }} />
            </span>
            <span className="stage-label">{label}</span>
          </div>
        ))}
      </div>
    </>
  );
}

// The icon renders inline (dangerouslySetInnerHTML) rather than via a
// `data-icon` attribute, so inline-app.js's document-wide hydrateIcons() boot
// pass can't find and double-insert it.
export function CancelAnalysisButton({ id }: { id?: string }): JSX.Element {
  return (
    <button
      type="button"
      id={id}
      className="btn btn-secondary sm"
      onClick={() => { void useAnalysisStore.getState().cancelAnalysis(); }}
    >
      <span dangerouslySetInnerHTML={{ __html: iconSvg('x', 16) }} />
      Cancel
    </button>
  );
}

// The live region stays mounted so a screen reader hears each change in it.
export default function AnalysisWorking(): JSX.Element {
  const status = useStoreShallow(useAnalysisStore, (s) => s.status);
  const stagesDone = useStoreShallow(useSpectrumStore, (s) => s.stagesDone);
  return (
    <div className="dz-working">
      <div role="status">
        {status === 'analyzing' && <AnalysisStages stagesDone={stagesDone} />}
        {status === 'done' && <p>Your results are ready on the right.</p>}
      </div>
      {status === 'analyzing' && <CancelAnalysisButton />}
    </div>
  );
}
