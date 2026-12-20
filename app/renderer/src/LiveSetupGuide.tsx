// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Renders the first-time live setup walkthrough (#1898) one step at a time
// inside the Analyze results rail's live empty state. Step data and
// navigation are pure (live-setup-guide.ts). The current step is controlled
// by AnalyzeResultsPanel, so it survives the rail switching from its empty
// branch to its result branch (a near silence grade). Styling is inline on purpose, built from the existing design tokens,
// so the walkthrough adds no new stylesheet rules.

import { type CSSProperties, type JSX } from 'react';
import { liveSetupStepView, nextLiveSetupStep, prevLiveSetupStep, LIVE_SETUP_STEPS } from './live-setup-guide';

const DOT = { width: '6px', height: '6px', borderRadius: '50%' } satisfies CSSProperties;

const STYLES = {
  root: {
    display: 'grid',
    gap: '8px',
    marginTop: '12px',
    padding: '12px',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-md)',
    background: 'var(--surface)',
  },
  count: {
    font: 'var(--fw-semibold) var(--fs-micro)/1 var(--font-sans)',
    letterSpacing: 'var(--tracking-caps)',
    textTransform: 'uppercase',
    color: 'var(--text-tertiary)',
  },
  title: {
    margin: 0,
    font: 'var(--fw-semibold) var(--fs-body)/1.3 var(--font-sans)',
    color: 'var(--text-primary)',
  },
  body: {
    margin: 0,
    font: 'var(--fw-regular) var(--fs-label)/1.45 var(--font-sans)',
    color: 'var(--text-secondary)',
  },
  nav: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' },
  dots: { display: 'flex', gap: '6px' },
  dot: { ...DOT, background: 'var(--surface-active)' },
  dotCurrent: { ...DOT, background: 'var(--gold-500)' },
} satisfies Record<string, CSSProperties>;

export default function LiveSetupGuide({ step, onStepChange }: { step: number; onStepChange: (next: number) => void }): JSX.Element {
  const view = liveSetupStepView(step);

  return (
    <div
      className="live-setup-guide"
      id="arc-live-setup"
      role="region"
      aria-label="Live setup"
      data-step={view.step.id}
      data-step-number={view.position}
      data-step-total={view.total}
      style={STYLES.root}
    >
      <div style={STYLES.count}>{`Step ${view.position} of ${view.total}`}</div>
      <h3 style={STYLES.title}>{view.step.title}</h3>
      <p style={STYLES.body}>{view.step.body}</p>
      <div style={STYLES.nav}>
        <button
          type="button"
          id="arc-live-setup-back"
          className="btn btn-secondary sm"
          disabled={!view.canBack}
          /* c8 ignore next -- click dispatch, no jsdom in this harness
             (renderToString doesn't run DOM events); prevLiveSetupStep is
             unit tested and the e2e clicks through every step. */
          onClick={() => onStepChange(prevLiveSetupStep(view.index))}
        >
          Back
        </button>
        <div style={STYLES.dots} aria-hidden="true">
          {LIVE_SETUP_STEPS.map((step, i) => (
            <span
              key={step.id}
              data-live-setup-dot={i === view.index ? 'current' : 'other'}
              style={i === view.index ? STYLES.dotCurrent : STYLES.dot}
            />
          ))}
        </div>
        <button
          type="button"
          id="arc-live-setup-next"
          className="btn btn-secondary sm"
          disabled={!view.canNext}
          /* c8 ignore next -- click dispatch, no jsdom (see Back above). */
          onClick={() => onStepChange(nextLiveSetupStep(view.index))}
        >
          Next
        </button>
      </div>
    </div>
  );
}
