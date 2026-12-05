// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import LiveSetupGuide from './LiveSetupGuide';
import { FIRST_LIVE_SETUP_STEP, LIVE_SETUP_STEPS } from './live-setup-guide';

// Controlled: AnalyzeResultsPanel owns the step so it survives the rail
// switching between its empty and result branches.
function renderMarkup(step: number = FIRST_LIVE_SETUP_STEP): string {
  return renderToString(createElement(LiveSetupGuide, { step, onStepChange: () => {} }));
}

function buttonTag(html: string, id: string): string {
  const m = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
  if (!m) throw new Error(`no #${id} in markup`);
  return m[0];
}

describe('LiveSetupGuide (#1898)', () => {
  it('renders the first step, labelled as a live setup region', () => {
    const html = renderMarkup();
    expect(html).toContain('id="arc-live-setup"');
    expect(html).toMatch(/role="region"/);
    expect(html).toContain(`data-step="${LIVE_SETUP_STEPS[0].id}"`);
    expect(html).toContain(LIVE_SETUP_STEPS[0].title);
    expect(html).toContain(LIVE_SETUP_STEPS[0].body);
  });

  it('renders only the current step, never the others', () => {
    const html = renderMarkup(1);
    expect(html).toContain(`data-step="${LIVE_SETUP_STEPS[1].id}"`);
    expect(html).not.toContain(`data-step="${LIVE_SETUP_STEPS[0].id}"`);
    expect(html).not.toContain(LIVE_SETUP_STEPS[0].body);
  });

  it('shows step position as number of total', () => {
    const html = renderMarkup(2);
    expect(html).toContain(`data-step-number="3"`);
    expect(html).toContain(`data-step-total="${LIVE_SETUP_STEPS.length}"`);
  });

  it('disables Back on the first step and enables Next', () => {
    const html = renderMarkup(0);
    expect(buttonTag(html, 'arc-live-setup-back')).toMatch(/disabled/);
    expect(buttonTag(html, 'arc-live-setup-next')).not.toMatch(/disabled/);
  });

  it('disables Next on the last step and enables Back', () => {
    const html = renderMarkup(LIVE_SETUP_STEPS.length - 1);
    expect(buttonTag(html, 'arc-live-setup-back')).not.toMatch(/disabled/);
    expect(buttonTag(html, 'arc-live-setup-next')).toMatch(/disabled/);
  });

  it('renders one progress dot per step and marks only the current one', () => {
    const html = renderMarkup(1);
    expect(html.match(/data-live-setup-dot=/g)?.length).toBe(LIVE_SETUP_STEPS.length);
    expect(html.match(/data-live-setup-dot="current"/g)?.length).toBe(1);
  });
});
