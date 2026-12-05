// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Presentational counterpart to spectrum-chrome.ts's spectrumStatusView (#695):
// renders the spectrum panel's empty/loading/error placeholder — byte-
// equivalent markup to inline-app.js's former setSpectrumState. The loading
// stage stepper reads spectrumStore's stagesDone directly via SpectrumPanel's
// props so the checklist re-renders reactively instead of a manual
// classList.add per completed stage.
//
// Note: the Cancel button renders its icon inline (dangerouslySetInnerHTML)
// rather than via a `data-icon` attribute, so inline-app.js's document-wide
// hydrateIcons() boot pass can't find and double-insert it.

import { iconSvg } from './report-card';
import { AnalysisStages, CancelAnalysisButton } from './AnalysisWorking';
import type { AnalysisStage } from './stores/spectrumStore';
import type { SpectrumStatusView } from './spectrum-chrome';

export default function SpectrumStatus({ view, stagesDone }: { view: SpectrumStatusView; stagesDone: readonly AnalysisStage[] }) {
  if (view.kind === 'loading') {
    return (
      <div className="spectrum-empty">
        <AnalysisStages stagesDone={stagesDone} />
        <CancelAnalysisButton id="analysis-cancel-btn" />
      </div>
    );
  }

  if (view.kind === 'error') {
    return (
      <div className="spectrum-empty" style={{ color: 'var(--issue-text)' }}>
        <span dangerouslySetInnerHTML={{ __html: iconSvg(view.icon, view.iconSize) }} />
        <p>{view.text}</p>
        <p className="sub" style={{ maxWidth: '340px', color: 'var(--text-tertiary)' }}>{view.sub}</p>
      </div>
    );
  }

  return (
    <div className="spectrum-empty">
      <span dangerouslySetInnerHTML={{ __html: iconSvg(view.icon, view.iconSize) }} />
      <p>{view.text}</p>
    </div>
  );
}
