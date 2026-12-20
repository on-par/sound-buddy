// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { ConsoleCardChannelDto, ReadConsoleCardMapResult } from '../../../electron/ipc/api';
import { createConsoleCardMapStore } from './consoleCardMapStore';

const CHANNELS: ConsoleCardChannelDto[] = [{ cardChannel: 1, label: 'Kick', kind: 'channel', stripIndex: 1, resolution: 'routed' }];

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('createConsoleCardMapStore', () => {
  it('loads the card map for a console IP', async () => {
    const readConsoleCardMap = vi.fn(async (): Promise<ReadConsoleCardMapResult> => ({ success: true, channels: CHANNELS }));
    const store = createConsoleCardMapStore(() => ({ readConsoleCardMap }));

    await store.getState().load('10.0.0.5');

    expect(readConsoleCardMap).toHaveBeenCalledWith('10.0.0.5');
    expect(store.getState()).toMatchObject({ ip: '10.0.0.5', status: 'ready', channels: CHANNELS, error: null });
  });

  it('keeps the error and no channels when the read fails', async () => {
    const store = createConsoleCardMapStore(() => ({
      readConsoleCardMap: async () => ({ success: false as const, error: 'Check the console is powered on.' }),
    }));

    await store.getState().load('10.0.0.5');

    expect(store.getState()).toMatchObject({ status: 'error', channels: null, error: 'Check the console is powered on.' });
  });

  it('turns a rejected IPC call into an actionable error', async () => {
    const store = createConsoleCardMapStore(() => ({ readConsoleCardMap: async () => { throw new Error('bridge gone'); } }));

    await store.getState().load('10.0.0.5');

    expect(store.getState().status).toBe('error');
    expect(store.getState().error).toMatch(/Check the console is powered on/);
  });

  it('does not start a second read for the same console while one is in flight', async () => {
    const pending = deferred<ReadConsoleCardMapResult>();
    const readConsoleCardMap = vi.fn(() => pending.promise);
    const store = createConsoleCardMapStore(() => ({ readConsoleCardMap }));

    const first = store.getState().load('10.0.0.5');
    await store.getState().load('10.0.0.5');
    pending.resolve({ success: true, channels: CHANNELS });
    await first;

    expect(readConsoleCardMap).toHaveBeenCalledTimes(1);
  });

  it('drops a stale result when the console changed mid-read', async () => {
    const pending = deferred<ReadConsoleCardMapResult>();
    const store = createConsoleCardMapStore(() => ({ readConsoleCardMap: () => pending.promise }));

    const first = store.getState().load('10.0.0.5');
    store.getState().clear();
    pending.resolve({ success: true, channels: CHANNELS });
    await first;

    expect(store.getState()).toMatchObject({ ip: null, status: 'idle', channels: null });
  });
});
