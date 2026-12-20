// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import AnalysisWorking, { CancelAnalysisButton } from './AnalysisWorking';
import { useAnalysisStore } from './stores/analysisStore';
import { useSpectrumStore } from './stores/spectrumStore';

const realCancel = useAnalysisStore.getState().cancelAnalysis;

function render(): string {
  return renderToString(createElement(AnalysisWorking));
}

afterEach(() => {
  useAnalysisStore.setState({ status: 'idle', cancelAnalysis: realCancel });
  useSpectrumStore.setState({ stagesDone: [] });
});

describe('AnalysisWorking (#1895)', () => {
  it.each(['idle', 'cancelled', 'error'] as const)('keeps an empty live region and no Cancel when the status is %s', (status) => {
    useAnalysisStore.setState({ status });
    expect(render()).toMatch(/^<div class="dz-working"><div role="status"><\/div><\/div>$/);
  });

  it('announces the run, shows its stage progress, and offers Cancel while analyzing', () => {
    useAnalysisStore.setState({ status: 'analyzing' });
    useSpectrumStore.setState({ stagesDone: ['reading'] });
    const html = render();
    expect(html).toContain('role="status"');
    expect(html).toMatch(/class="stage-row done" data-stage="reading"/);
    expect(html).toMatch(/class="stage-row" data-stage="levels"/);
    expect(html).toMatch(/<button[^>]*type="button"/);
  });

  it('points to the results once the run is done, with no progress or Cancel left', () => {
    useAnalysisStore.setState({ status: 'done' });
    const html = render();
    expect(html).toMatch(/role="status"><p>[^<]+<\/p><\/div><\/div>$/);
    expect(html).not.toContain('stage-row');
    expect(html).not.toContain('<button');
  });
});

describe('CancelAnalysisButton (#1895)', () => {
  it('cancels the analysis in flight', () => {
    const cancelAnalysis = vi.fn(async () => {});
    useAnalysisStore.setState({ cancelAnalysis });
    const el = CancelAnalysisButton({}) as ReactElement<{ onClick: () => void }>;
    el.props.onClick();
    expect(cancelAnalysis).toHaveBeenCalledOnce();
  });

  it('carries an id only where asked, so two copies never share one', () => {
    expect(renderToString(createElement(CancelAnalysisButton, {}))).not.toContain('id=');
    expect(renderToString(createElement(CancelAnalysisButton, { id: 'x' }))).toContain('id="x"');
  });

  it('is the control the dropzone renders while analyzing, outside the live region so it is not read on every stage change', () => {
    useAnalysisStore.setState({ status: 'analyzing' });
    let tree: ReactNode = null;
    const Probe = () => {
      tree = AnalysisWorking();
      return null;
    };
    renderToString(createElement(Probe));
    const cancels: boolean[] = [];
    const walk = (n: ReactNode, inLive: boolean): void => {
      if (Array.isArray(n)) return n.forEach((c) => walk(c, inLive));
      if (!isValidElement(n)) return;
      const props = n.props as { role?: string; children?: ReactNode };
      if (n.type === CancelAnalysisButton) cancels.push(inLive);
      walk(props.children, inLive || props.role === 'status');
    };
    walk(tree, false);
    expect(cancels).toEqual([false]);
  });
});
