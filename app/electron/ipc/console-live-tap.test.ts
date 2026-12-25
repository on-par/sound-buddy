// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const logWarnMock = vi.fn();
vi.mock('../logger', () => ({ logWarn: (...a: unknown[]) => logWarnMock(...a) }));

import {
  addConsoleLiveTapListener,
  latestConsoleLiveTapLink,
  publishConsoleLiveTap,
  type ConsoleLiveTapEvent,
} from './console-live-tap';
import { INITIAL_CONSOLE_LINK_STATE } from './console-link';

const IP = '10.0.0.5';
const CHANNELS: ConsoleLiveTapEvent = { type: 'channels', ip: IP, channels: [], readAt: 1234 };
const ONLINE: ConsoleLiveTapEvent = { type: 'link', ip: IP, link: { status: 'online', metersDegraded: false } };
const STOPPED: ConsoleLiveTapEvent = { type: 'link', ip: null, link: INITIAL_CONSOLE_LINK_STATE };

const removers: Array<() => void> = [];
function listen(listener: (event: ConsoleLiveTapEvent) => void): () => void {
  const remove = addConsoleLiveTapListener(listener);
  removers.push(remove);
  return remove;
}

beforeEach(() => logWarnMock.mockClear());
afterEach(() => {
  for (const remove of removers.splice(0)) remove();
  publishConsoleLiveTap(STOPPED);
});

describe('console live tap', () => {
  it('delivers every event to each listener until it is removed', () => {
    const first: ConsoleLiveTapEvent[] = [];
    const second: ConsoleLiveTapEvent[] = [];
    const removeFirst = listen((e) => first.push(e));
    listen((e) => second.push(e));

    publishConsoleLiveTap(CHANNELS);
    removeFirst();
    removeFirst();
    publishConsoleLiveTap(ONLINE);

    expect(first).toEqual([CHANNELS]);
    expect(second).toEqual([CHANNELS, ONLINE]);
  });

  it('keeps two registrations of one function apart', () => {
    const listener = vi.fn();
    const remove = listen(listener);
    listen(listener);
    remove();
    publishConsoleLiveTap(CHANNELS);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('logs a listener that throws and still reaches the others', () => {
    const after = vi.fn();
    listen(() => {
      throw new Error('boom');
    });
    listen(after);

    expect(() => publishConsoleLiveTap(CHANNELS)).not.toThrow();
    expect(after).toHaveBeenCalledWith(CHANNELS);
    expect(logWarnMock).toHaveBeenCalledWith(expect.stringMatching(/console-live-tap: .*channels event for 10\.0\.0\.5: .*boom/));
  });

  it('remembers the latest link so a late listener knows where the watch stands', () => {
    expect(latestConsoleLiveTapLink()).toEqual(STOPPED);
    publishConsoleLiveTap(ONLINE);
    publishConsoleLiveTap(CHANNELS);
    expect(latestConsoleLiveTapLink()).toEqual(ONLINE);
    publishConsoleLiveTap(STOPPED);
    expect(latestConsoleLiveTapLink()).toEqual(STOPPED);
  });
});
