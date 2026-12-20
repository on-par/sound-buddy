// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
}));
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
const isEntitledMock = vi.hoisted(() => vi.fn(() => true));
vi.mock('../license', () => ({ isEntitled: isEntitledMock }));
vi.mock('./shared', () => ({ REPO_ROOT: '/repo', childEnv: () => ({ PATH: '/bin' }) }));

import { registerMixEngineHandlers, validateRenderOpts, mixEngineRunner } from './mix-engine';
import type { MixEngineRunner } from '../mix-engine';

function fakeRunner(): MixEngineRunner & { render: ReturnType<typeof vi.fn> } {
  return {
    isRendering: () => false,
    listPlugins: vi.fn(async () => ({ success: true as const, plugins: [] })),
    render: vi.fn(async (_o, onEvent) => {
      onEvent({ type: 'progress', fraction: 1, renderedSeconds: 1 });
      return { success: true as const, outputs: [], seconds: 1 };
    }),
    cancel: vi.fn(async () => ({ success: true as const })),
  } as unknown as MixEngineRunner & { render: ReturnType<typeof vi.fn> };
}

function sender(destroyed = false) {
  return Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => destroyed });
}

describe('validateRenderOpts', () => {
  it('accepts absolute paths and a sane tail', () => {
    expect(validateRenderOpts({ sessionDir: '/s', mixPath: '/s/mix.json', outDir: '/o', tailSeconds: 2 }))
      .toEqual({ ok: true, opts: { sessionDir: '/s', mixPath: '/s/mix.json', outDir: '/o', tailSeconds: 2 } });
    expect(validateRenderOpts({ sessionDir: '/s' })).toEqual({ ok: true, opts: { sessionDir: '/s' } });
  });

  it('rejects anything a renderer should not send', () => {
    expect(validateRenderOpts(null)).toEqual({ ok: false, error: expect.stringContaining('session') });
    expect(validateRenderOpts({ sessionDir: 'relative' })).toEqual({ ok: false, error: expect.stringContaining('session') });
    expect(validateRenderOpts({ sessionDir: '/s', mixPath: 'm.json' })).toEqual({ ok: false, error: expect.stringContaining('mix.json') });
    expect(validateRenderOpts({ sessionDir: '/s', outDir: 3 })).toEqual({ ok: false, error: expect.stringContaining('output folder') });
    expect(validateRenderOpts({ sessionDir: '/s', tailSeconds: -1 })).toEqual({ ok: false, error: expect.stringContaining('tail') });
    expect(validateRenderOpts({ sessionDir: '/s', tailSeconds: 601 })).toEqual({ ok: false, error: expect.stringContaining('tail') });
  });
});

describe('mix-engine IPC handlers (#1936)', () => {
  let runner: ReturnType<typeof fakeRunner>;
  beforeEach(() => {
    handlers.clear();
    isEntitledMock.mockReturnValue(true);
    runner = fakeRunner();
    registerMixEngineHandlers(runner);
  });

  it('registers exactly the three channels', () => {
    expect([...handlers.keys()].sort()).toEqual(['cancel-render-mix-native', 'list-mix-plugins', 'render-mix-native']);
  });

  it('list-mix-plugins delegates to the runner (no Pro gate)', async () => {
    isEntitledMock.mockReturnValue(false);
    await expect(handlers.get('list-mix-plugins')!({})).resolves.toEqual({ success: true, plugins: [] });
  });

  it('render-mix-native forwards events to the sender and returns the result', async () => {
    const s = sender();
    await expect(handlers.get('render-mix-native')!({ sender: s }, { sessionDir: '/s' }))
      .resolves.toEqual({ success: true, outputs: [], seconds: 1 });
    expect(runner.render).toHaveBeenCalledWith({ sessionDir: '/s' }, expect.any(Function));
    expect(s.send).toHaveBeenCalledWith('mix-render-event', { type: 'progress', fraction: 1, renderedSeconds: 1 });
  });

  it('render-mix-native skips events for a destroyed window', async () => {
    const s = sender(true);
    await handlers.get('render-mix-native')!({ sender: s }, { sessionDir: '/s' });
    expect(s.send).not.toHaveBeenCalled();
  });

  it('render-mix-native is Pro, like virtual soundcheck', async () => {
    isEntitledMock.mockReturnValue(false);
    await expect(handlers.get('render-mix-native')!({ sender: sender() }, { sessionDir: '/s' }))
      .resolves.toEqual({ success: false, error: expect.stringContaining('Pro') });
    expect(isEntitledMock).toHaveBeenCalledWith('virtual-soundcheck');
    expect(runner.render).not.toHaveBeenCalled();
  });

  it('render-mix-native rejects bad options before spawning', async () => {
    await expect(handlers.get('render-mix-native')!({ sender: sender() }, { sessionDir: 'x' }))
      .resolves.toEqual({ success: false, error: expect.stringContaining('session') });
    expect(runner.render).not.toHaveBeenCalled();
  });

  it('cancel-render-mix-native delegates to the runner', async () => {
    await expect(handlers.get('cancel-render-mix-native')!({})).resolves.toEqual({ success: true });
  });

  it('the default runner reports a missing helper when none is built', async () => {
    vi.stubEnv('SOUND_BUDDY_MIX_ENGINE', '');
    expect(mixEngineRunner.isRendering()).toBe(false);
    await expect(mixEngineRunner.listPlugins()).resolves.toEqual({ success: false, error: expect.stringContaining('reinstall') });
    vi.unstubAllEnvs();
  });

  it('the default runner really spawns the resolved helper', async () => {
    // /bin/echo stands in for the helper: it prints its argv, which is not an event.
    vi.stubEnv('SOUND_BUDDY_MIX_ENGINE', '/bin/echo');
    await expect(mixEngineRunner.listPlugins()).resolves.toEqual({ success: false, error: expect.stringContaining('exit 0') });
    vi.unstubAllEnvs();
  });
});
