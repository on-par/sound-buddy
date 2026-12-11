// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import FileNotice from './FileNotice';
import { useAnalysisStore } from './stores/analysisStore';

function render(includeAnalysisError = false): string {
  return renderToString(createElement(FileNotice, { includeAnalysisError }));
}

afterEach(() => {
  useAnalysisStore.setState({ fileNotice: null, status: 'idle', analysisError: null });
});

describe('FileNotice (#1897)', () => {
  it('renders nothing while there is nothing to report', () => {
    expect(render(true)).toBe('');
  });

  it('announces a refused file to assistive tech', () => {
    useAnalysisStore.setState({ fileNotice: 'refused' });
    const html = render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('refused');
  });

  it('shows a failed analysis only where asked to', () => {
    useAnalysisStore.setState({ status: 'error', analysisError: 'failed' });
    expect(render(false)).toBe('');
    expect(render(true)).toContain('failed');
  });

  it('drops a stale analysis error once the status moves on', () => {
    useAnalysisStore.setState({ status: 'done', analysisError: 'failed' });
    expect(render(true)).toBe('');
  });
});
