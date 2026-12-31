// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SoundcheckIsland } from './App';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { PANEL_TITLE } from './virtual-soundcheck/copy';
import { SOUNDCHECK_MODE_ID } from '../../electron/ipc/virtual-soundcheck-contract';

afterEach(() => useLiveCaptureStore.setState({ appMode: 'reportcard' }));

describe('SoundcheckIsland (ADR-0176)', () => {
  const render = () => renderToString(createElement(SoundcheckIsland));

  it.each(['analyze', 'mixer', 'live'])('mounts nothing in %s, so main loads no soundcheck engine there', (appMode) => {
    useLiveCaptureStore.setState({ appMode });
    expect(render()).toBe('');
  });

  it('mounts the panel in soundcheck mode', () => {
    useLiveCaptureStore.setState({ appMode: SOUNDCHECK_MODE_ID });
    expect(render()).toContain(PANEL_TITLE);
  });
});
