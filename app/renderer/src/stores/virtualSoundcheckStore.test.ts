// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SoundcheckResult, SoundcheckSessionState, VirtualSoundcheckApi } from '../../../electron/ipc/virtual-soundcheck-contract';
import { REQUEST_FAILED_COPY, STATE_FAILED_COPY, UNAVAILABLE_COPY } from '../virtual-soundcheck/copy';
import { REQUEST } from '../virtual-soundcheck/view';
import { createVirtualSoundcheckStore, virtualSoundcheckApi } from './virtualSoundcheckStore';

const state = (over: Partial<SoundcheckSessionState> = {}): SoundcheckSessionState => ({
  sessionId: 'S', sessionDir: '/rec', mode: 'apply', applyEnabled: true, arm: 'disarmed', relockAt: null,
  autoMixRunning: false, channels: [], fxReturns: [], systemResponse: null, error: null, ...over,
});
const ok = () => vi.fn(async (): Promise<SoundcheckResult> => ({ success: true }));
function fakeApi() {
  let push: (s: SoundcheckSessionState) => void = () => { throw new Error('unbound'); };
  const api = {
    startSoundcheckSession: ok(), stopSoundcheckSession: ok(), startSoundcheckChannel: ok(), stopSoundcheckChannel: ok(),
    armSoundcheckApply: ok(), disarmSoundcheckApply: ok(), applySoundcheckStep: ok(), runSoundcheckAutoMix: ok(),
    revertSoundcheckChannel: ok(), revertSoundcheckSession: ok(),
    getSoundcheckState: vi.fn(async () => state()),
    onSoundcheckState: vi.fn((cb: (s: SoundcheckSessionState) => void) => { push = cb; }),
  } satisfies VirtualSoundcheckApi;
  return { api, push: (s: SoundcheckSessionState) => push(s) };
}

const warn = vi.spyOn(console, 'warn');
beforeEach(() => { warn.mockReset(); warn.mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('virtualSoundcheckApi', () => {
  it('is null until the bridge has every method', () => {
    const { api } = fakeApi();
    expect(virtualSoundcheckApi(undefined)).toBeNull();
    expect(virtualSoundcheckApi({ ...api, revertSoundcheckSession: undefined })).toBeNull();
    expect(virtualSoundcheckApi(api)).toBe(api);
  });
  it('reads the preload bridge by default', () => {
    const { api } = fakeApi();
    vi.stubGlobal('window', { soundBuddy: api });
    expect(virtualSoundcheckApi()).toBe(api);
  });
});

describe('connect', () => {
  it('reads the state, then follows pushes, and listens once', async () => {
    const { api, push } = fakeApi();
    const store = createVirtualSoundcheckStore(() => api);
    await store.getState().connect();
    expect(store.getState().session).toEqual(state());
    push(state({ arm: 'armed' }));
    expect(store.getState().session?.arm).toBe('armed');
    await store.getState().connect();
    expect(api.onSoundcheckState).toHaveBeenCalledTimes(1);
    expect(api.getSoundcheckState).toHaveBeenCalledTimes(2);
  });

  it('keeps a pushed state over an older read', async () => {
    const { api, push } = fakeApi();
    let reply: (s: SoundcheckSessionState) => void = () => {};
    api.getSoundcheckState.mockReturnValueOnce(new Promise((r) => { reply = r; }));
    const store = createVirtualSoundcheckStore(() => api);
    const connecting = store.getState().connect();
    push(state({ arm: 'armed' }));
    reply(state());
    await connecting;
    expect(store.getState().session?.arm).toBe('armed');
  });

  it('reports a failed read with its code only', async () => {
    const { api } = fakeApi();
    api.getSoundcheckState.mockRejectedValueOnce(Object.assign(new Error('secret body'), { code: 'E_READ' }));
    const store = createVirtualSoundcheckStore(() => api);
    await store.getState().connect();
    expect(store.getState().requestError).toBe(STATE_FAILED_COPY);
    expect(warn.mock.calls).toEqual([['virtual-soundcheck-store', { action: 'get-state', code: 'E_READ' }]]);
  });

  it('drops the failed read message once a state arrives, and keeps any other error', async () => {
    const { api, push } = fakeApi();
    const store = createVirtualSoundcheckStore(() => api);
    api.getSoundcheckState.mockRejectedValueOnce(new Error('gone'));
    await store.getState().connect();
    push(state());
    expect(store.getState().requestError).toBeNull();
    store.setState({ requestError: REQUEST_FAILED_COPY });
    await store.getState().connect();
    expect(store.getState().requestError).toBe(REQUEST_FAILED_COPY);
  });

  it('logs a failed read but shows no error when a push already brought the state', async () => {
    const { api, push } = fakeApi();
    let fail: (err: Error) => void = () => {};
    api.getSoundcheckState.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const store = createVirtualSoundcheckStore(() => api);
    const connecting = store.getState().connect();
    push(state());
    fail(new TypeError('gone'));
    await connecting;
    expect(store.getState()).toMatchObject({ session: state(), requestError: null });
    expect(warn.mock.calls).toEqual([['virtual-soundcheck-store', { action: 'get-state', code: 'TypeError' }]]);
  });

  it('marks an absent API and picks it up later', async () => {
    const { api } = fakeApi();
    let current: VirtualSoundcheckApi | null = null;
    const store = createVirtualSoundcheckStore(() => current);
    expect(store.getState().available).toBe(false);
    await store.getState().connect();
    expect(warn).toHaveBeenCalledTimes(1);
    current = api;
    await store.getState().connect();
    expect(store.getState()).toMatchObject({ available: true, session: state() });
  });
});

describe('requests', () => {
  it('sends ids only', async () => {
    const { api } = fakeApi();
    const s = createVirtualSoundcheckStore(() => api).getState();
    const start = { sessionDir: '/rec', mode: 'suggest' as const, ip: null, tracks: [] };
    await s.startSession(start);
    await s.measureChannel(3);
    await s.stopChannel(3);
    await s.applyStep('step-9');
    await s.revertChannel(4);
    await s.revertFxReturn(2);
    await s.revertSession();
    await s.disarm();
    await s.stopSession();
    expect(api.startSoundcheckSession.mock.calls).toEqual([[start]]);
    expect(api.startSoundcheckChannel.mock.calls).toEqual([[{ channel: 3 }]]);
    expect(api.stopSoundcheckChannel.mock.calls).toEqual([[{ channel: 3 }]]);
    expect(api.applySoundcheckStep.mock.calls).toEqual([[{ stepId: 'step-9' }]]);
    expect(api.revertSoundcheckChannel.mock.calls).toEqual([[{ channel: 4 }], [{ fxReturn: 2 }]]);
    expect(api.revertSoundcheckSession.mock.calls).toEqual([[]]);
    expect(api.disarmSoundcheckApply.mock.calls).toEqual([[]]);
    expect(api.stopSoundcheckSession.mock.calls).toEqual([[]]);
  });

  it('is pending until main answers, and two clicks count as two', async () => {
    const { api } = fakeApi();
    const replies: ((r: SoundcheckResult) => void)[] = [];
    api.revertSoundcheckSession.mockImplementation(() => new Promise((r) => { replies.push(r); }));
    const store = createVirtualSoundcheckStore(() => api);
    const first = store.getState().revertSession();
    const second = store.getState().revertSession();
    expect(store.getState().pending).toEqual([REQUEST.revertSession, REQUEST.revertSession]);
    replies[0]({ success: true });
    await first;
    expect(store.getState().pending).toEqual([REQUEST.revertSession]);
    replies[1]({ success: true });
    await second;
    expect(store.getState().pending).toEqual([]);
  });

  it('shows a refusal, keeps it out of the log, and clears it on the next request', async () => {
    const { api } = fakeApi();
    api.applySoundcheckStep.mockResolvedValueOnce({ success: false, error: 'Lead Vox is muted' });
    const store = createVirtualSoundcheckStore(() => api);
    await store.getState().applyStep('a');
    expect(store.getState()).toMatchObject({ requestError: 'Lead Vox is muted', pending: [] });
    expect(warn.mock.calls).toEqual([['virtual-soundcheck-store', { action: REQUEST.apply('a'), code: 'refused' }]]);
    await store.getState().revertSession();
    expect(store.getState().requestError).toBeNull();
  });

  it('recovers from a rejected call', async () => {
    const { api } = fakeApi();
    api.startSoundcheckChannel.mockRejectedValueOnce(new TypeError('gone'));
    const store = createVirtualSoundcheckStore(() => api);
    await store.getState().measureChannel(1);
    expect(store.getState()).toMatchObject({ requestError: REQUEST_FAILED_COPY, pending: [] });
    expect(warn).toHaveBeenCalledWith('virtual-soundcheck-store', { action: REQUEST.measure(1), code: 'TypeError' });
  });

  it('sends nothing when the API is absent', async () => {
    const store = createVirtualSoundcheckStore(() => null);
    await store.getState().revertSession();
    expect(store.getState()).toMatchObject({ available: false, requestError: UNAVAILABLE_COPY, pending: [] });
  });
});

describe('arming', () => {
  async function connected() {
    const fake = fakeApi();
    const store = createVirtualSoundcheckStore(() => fake.api);
    await store.getState().connect();
    return { ...fake, store };
  }

  it('asks on the first arm of each session only', async () => {
    const { api, push, store } = await connected();
    await store.getState().requestArm();
    expect(store.getState().armDialogSessionId).toBe('S');
    expect(api.armSoundcheckApply).not.toHaveBeenCalled();
    await store.getState().confirmArm();
    expect(store.getState().armDialogSessionId).toBeNull();
    expect(api.armSoundcheckApply).toHaveBeenCalledTimes(1);

    await store.getState().requestArm();
    expect(store.getState().armDialogSessionId).toBeNull();
    expect(api.armSoundcheckApply).toHaveBeenCalledTimes(2);

    push(state({ sessionId: 'S2' }));
    await store.getState().requestArm();
    expect(store.getState().armDialogSessionId).toBe('S2');
    expect(api.armSoundcheckApply).toHaveBeenCalledTimes(2);
  });

  it('cancel and Stop close the dialog without arming', async () => {
    const { api, store } = await connected();
    await store.getState().requestArm();
    store.getState().cancelArm();
    expect(store.getState()).toMatchObject({ armDialogSessionId: null, acknowledgedSessionId: null });
    await store.getState().requestArm();
    await store.getState().stopSession();
    expect(store.getState().armDialogSessionId).toBeNull();
    expect(api.armSoundcheckApply).not.toHaveBeenCalled();
  });

  it('does nothing once the session is gone', async () => {
    const { api, push, store } = await connected();
    await store.getState().requestArm();
    push(state({ sessionId: null }));
    await store.getState().confirmArm();
    await store.getState().requestArm();
    expect(store.getState().armDialogSessionId).toBeNull();
    expect(api.armSoundcheckApply).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['virtual-soundcheck-store', { action: REQUEST.arm, code: 'session-changed' }],
      ['virtual-soundcheck-store', { action: REQUEST.arm, code: 'no-session' }],
    ]);
  });

  it('never arms a session from the dialog of an earlier one', async () => {
    const { api, push, store } = await connected();
    await store.getState().requestArm();
    push(state({ sessionId: 'S2' }));
    await store.getState().confirmArm();
    expect(api.armSoundcheckApply).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ armDialogSessionId: null, acknowledgedSessionId: null });
  });
});

describe('setup picks', () => {
  it('defaults to suggest only and remembers picks with their recording', () => {
    const store = createVirtualSoundcheckStore(() => null);
    expect(store.getState().modeChoice).toBe('suggest');
    store.getState().setMode('apply');
    store.getState().setPicks('/rec', { 0: 5 });
    expect(store.getState()).toMatchObject({ modeChoice: 'apply', picksDir: '/rec', picks: { 0: 5 } });
  });
});
