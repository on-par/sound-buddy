// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Mounts the panel against a fake API. There is no jsdom in this repo, so the
// tests expand the element tree and call the same handlers a click would.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type {
  SoundcheckChannelState,
  SoundcheckResult,
  SoundcheckSessionState,
  VirtualSoundcheckApi,
} from '../../../electron/ipc/virtual-soundcheck-contract';
import type { AppSettings } from '../../../electron/ipc/api';
import { useConsoleStore } from '../stores/consoleStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSoundcheckStore } from '../stores/soundcheckStore';
import { createVirtualSoundcheckStore } from '../stores/virtualSoundcheckStore';
import VirtualSoundcheckPanel, {
  VirtualSoundcheckPanelView,
  createPanelActions,
  loadSetup,
  readViewInput,
  type SetupState,
} from './VirtualSoundcheckPanel';
import * as copy from './copy';
import { soundcheckView } from './view';

const NOW = 1_000;
const channel = (over: Partial<SoundcheckChannelState> = {}): SoundcheckChannelState => ({
  channel: 3, name: 'Lead', role: 'lead-vocal', trackIndex: 0, mappingConfirmed: true, activity: 'idle', stage: 'eq',
  verdict: 'improved', error: null, revertAvailable: true,
  keptDeskChanges: [{ parameter: 'fader-level', unit: 'dB', deskValue: -5 }],
  recommendations: [{
    stepId: 'step-1', stage: 'eq', kind: 'eq', basis: 'measured', canApply: true, status: 'suggested', verdict: null,
    changes: [{ parameter: 'eq-gain', band: 2, unit: 'dB', before: 0, after: -3 }],
  }],
  ...over,
});
const session = (over: Partial<SoundcheckSessionState> = {}): SoundcheckSessionState => ({
  sessionId: 'S', sessionDir: '/rec/sunday', mode: 'apply', applyEnabled: true, arm: 'armed', relockAt: Number.MAX_SAFE_INTEGER,
  autoMixRunning: false, channels: [channel()], systemResponse: null, error: null,
  fxReturns: [{ fxReturn: 2, name: 'Plate', activity: 'idle', recommendations: [], error: null, revertAvailable: true, keptDeskChanges: [] }],
  ...over,
});
const inactive = (over: Partial<SoundcheckSessionState> = {}) =>
  session({ sessionId: null, sessionDir: null, mode: 'suggest', arm: 'disarmed', relockAt: null, channels: [], fxReturns: [], ...over });

const ok = () => vi.fn(async (): Promise<SoundcheckResult> => ({ success: true }));
const fakeApi = (state: SoundcheckSessionState) => ({
  startSoundcheckSession: ok(), stopSoundcheckSession: ok(), startSoundcheckChannel: ok(), stopSoundcheckChannel: ok(),
  armSoundcheckApply: ok(), disarmSoundcheckApply: ok(), applySoundcheckStep: ok(), runSoundcheckAutoMix: ok(),
  revertSoundcheckChannel: ok(), revertSoundcheckSession: ok(),
  getSoundcheckState: vi.fn(async () => state),
  onSoundcheckState: vi.fn(),
} satisfies VirtualSoundcheckApi);

const setupState: SetupState = { sessionDir: '/rec/sunday', recordings: [], devices: [], selectedDevice: '', looping: false };

async function mount(state: SoundcheckSessionState) {
  const api = fakeApi(state);
  const store = createVirtualSoundcheckStore(() => api);
  await store.getState().connect();
  const html = () => renderToString(createElement(VirtualSoundcheckPanel, { store }));
  const tree = () => expand(createElement(VirtualSoundcheckPanelView, {
    view: soundcheckView(readViewInput(store, NOW)), setup: setupState, errors: [], actions: createPanelActions(store),
  }));
  return { api, store, html, tree };
}

type Props = Record<string, unknown> & { children?: ReactNode };
/** Every host element, with the panel's hook-free components called through. */
function expand(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement<Props>(node)) return [];
  if (typeof node.type === 'function') return expand((node.type as (p: Props) => ReactNode)(node.props));
  return [node, ...expand(node.props.children)];
}
const text = (node: ReactNode): string =>
  Array.isArray(node) ? node.map(text).join('') : isValidElement<Props>(node) ? text(node.props.children) : typeof node === 'string' ? node : '';
const buttons = (tree: ReactElement<Props>[]) => tree.filter((e) => e.type === 'button');
function click(tree: ReactElement<Props>[], label: string, at = 0): void {
  const button = buttons(tree).filter((b) => text(b) === label)[at];
  expect(button, label).toBeDefined();
  expect(button.props.disabled ?? false).toBe(false);
  (button.props.onClick as () => void)();
}
function change(tree: ReactElement<Props>[], match: (p: Props) => boolean, value = ''): void {
  const field = tree.find((e) => (e.type === 'select' || e.type === 'input') && match(e.props));
  (field?.props.onChange as (e: unknown) => void)({ target: { value } });
}

beforeEach(() => {
  vi.restoreAllMocks();
  useConsoleStore.setState({
    selectedIp: '10.0.0.5', identity: null, liveStateStatus: 'watching', link: { status: 'online', metersDegraded: false }, liveChannels: [],
  });
  useSettingsStore.setState({ settings: { consoleNetworkConsentGranted: true } as AppSettings });
  useSoundcheckStore.setState({
    sessionDir: '/rec/sunday', manifest: { tracks: [{ kind: 'mono', label: 'Lead In' }, { kind: 'mono', label: 'Bass' }] },
    recordedSessions: [], devices: [{ index: 4, name: 'Desk USB', channels: 32 }], selectedDevice: '', looping: false, statusMessage: null,
  });
});

describe('VirtualSoundcheckPanel', () => {
  it('renders no controls while the API is absent', () => {
    const html = renderToString(createElement(VirtualSoundcheckPanel, { store: createVirtualSoundcheckStore(() => null) }));
    expect(html).toContain(copy.UNAVAILABLE_COPY);
    expect(html).not.toMatch(/<(button|input|select)/);
  });

  it('mounts before a session: setup, flagged mappings, Suggest only by default', async () => {
    const { html } = await mount(inactive());
    const out = html();
    for (const s of [copy.SESSION_LABEL, copy.OUTPUT_LABEL, 'Desk USB', copy.LOOP_LABEL, copy.MEASURE_IDLE, copy.consoleConnected('10.0.0.5'), 'Lead In', copy.assumedNote(2), copy.CHANNELS_EMPTY, 'sunday']) {
      expect(out).toContain(s);
    }
    expect(out).toMatch(/<input[^>]*checked=""[^>]*value="suggest"|<input[^>]*value="suggest"[^>]*checked=""/);
    expect(out.match(/data-assumed="true"/g)).toHaveLength(2);
    expect(out).not.toContain(copy.ARM_BUTTON);
  });

  it('mounts an armed session: indicator, countdown, cards, stages, verdict and kept changes', async () => {
    const { html } = await mount(session());
    const out = html();
    for (const s of [copy.ARMED_COPY, copy.PREDICTED_LABEL, copy.MEASURED_LABEL, copy.VERDICT_LABELS.improved, copy.KEPT_TITLE, copy.STAGE_LABELS.eq, copy.FX_RETURNS_TITLE, copy.LOCK_BUTTON]) {
      expect(out).toContain(s);
    }
    expect(out).toContain('vsc-countdown');
    expect(out).toContain('data-armed="true"');
  });

  it('names the recording main is using, even when the Session tab loads another', async () => {
    useSoundcheckStore.setState({ sessionDir: '/rec/easter' });
    const running = (await mount(session())).html();
    expect(running).toContain('value="/rec/sunday"');
    expect(running).not.toContain('value="/rec/easter"');
    expect((await mount(inactive())).html()).toContain('value="/rec/easter"');
  });

  it('shows the snapshot progress, a running mix and every distinct error once', async () => {
    useSoundcheckStore.setState({ statusMessage: 'same trouble' });
    const { html } = await mount(session({ arm: 'arming', relockAt: null, autoMixRunning: true, error: 'same trouble', channels: [channel({ error: 'strip trouble', recommendations: [] })] }));
    const out = html();
    expect(out).toContain('<progress');
    expect(out).toContain(copy.CANCEL_ARMING_BUTTON);
    expect(out).not.toContain(copy.LOCK_BUTTON);
    expect(out).toContain(copy.AUTO_MIX_RUNNING);
    expect(out).toContain(copy.RECOMMENDATIONS_EMPTY);
    expect(out.match(/same trouble/g)).toHaveLength(1);
    expect(out).toContain('strip trouble');
  });

  it('puts the reason on a disabled Apply', async () => {
    const { tree } = await mount(session({ arm: 'disarmed', relockAt: null }));
    const apply = buttons(tree()).find((b) => text(b) === copy.APPLY_BUTTON);
    expect(apply?.props).toMatchObject({ disabled: true, title: copy.NEEDS_ARM });
  });
});

describe('one click actions', () => {
  it('send ids only, straight to the API', async () => {
    const { api, store, tree } = await mount(session());
    const settled = () => vi.waitFor(() => expect(store.getState().pending).toEqual([]));
    for (const label of [copy.APPLY_BUTTON, copy.MEASURE_BUTTON, copy.REVERT_CHANNEL_BUTTON, copy.REVERT_FX_BUTTON, copy.REVERT_SESSION_BUTTON, copy.LOCK_BUTTON, copy.STOP_SESSION_BUTTON]) {
      click(tree(), label);
      await settled();
    }
    expect(api.applySoundcheckStep.mock.calls).toEqual([[{ stepId: 'step-1' }]]);
    expect(api.startSoundcheckChannel.mock.calls).toEqual([[{ channel: 3 }]]);
    expect(api.revertSoundcheckChannel.mock.calls).toEqual([[{ channel: 3 }], [{ fxReturn: 2 }]]);
    expect(api.revertSoundcheckSession).toHaveBeenCalledTimes(1);
    expect(api.disarmSoundcheckApply).toHaveBeenCalledTimes(1);
    expect(api.stopSoundcheckSession).toHaveBeenCalledTimes(1);
  });

  it('stops a measuring channel', async () => {
    const { api, tree } = await mount(session({ channels: [channel({ activity: 'measuring' })] }));
    click(tree(), copy.STOP_BUTTON, 1);
    expect(api.stopSoundcheckChannel.mock.calls).toEqual([[{ channel: 3 }]]);
  });

  it('ignores a channel request aimed at an FX return, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, store } = await mount(session());
    const actions = createPanelActions(store);
    actions.measure({ fxReturn: 2 });
    actions.stopStrip({ fxReturn: 2 });
    expect(api.startSoundcheckChannel).not.toHaveBeenCalled();
    expect(api.stopSoundcheckChannel).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['virtual-soundcheck-panel', { action: 'measure', code: 'no-channel' }],
      ['virtual-soundcheck-panel', { action: 'stop-channel', code: 'no-channel' }],
    ]);
  });

  it('asks before the first arm', async () => {
    const { api, tree } = await mount(session({ arm: 'disarmed', relockAt: null }));
    click(tree(), copy.ARM_BUTTON);
    expect(tree().some((e) => e.props.role === 'dialog')).toBe(true);
    click(tree(), copy.ARM_CANCEL_BUTTON);
    expect(tree().some((e) => e.props.role === 'dialog')).toBe(false);
    expect(api.armSoundcheckApply).not.toHaveBeenCalled();
    click(tree(), copy.ARM_BUTTON);
    click(tree(), copy.ARM_CONFIRM_BUTTON);
    expect(api.armSoundcheckApply).toHaveBeenCalledTimes(1);
  });

  it('closes the dialog when another session replaces the one it was opened for', async () => {
    const { store, tree } = await mount(session({ arm: 'disarmed', relockAt: null }));
    click(tree(), copy.ARM_BUTTON);
    store.setState({ session: session({ sessionId: 'S2', arm: 'disarmed', relockAt: null }) });
    expect(tree().some((e) => e.props.role === 'dialog')).toBe(false);
  });

  it('holds the dialog confirm when the console drops while it is open', async () => {
    const { tree } = await mount(session({ arm: 'disarmed', relockAt: null }));
    click(tree(), copy.ARM_BUTTON);
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false } });
    const confirm = buttons(tree()).find((b) => text(b) === copy.ARM_CONFIRM_BUTTON);
    expect(confirm?.props.disabled).toBe(true);
  });
});

describe('setup actions', () => {
  it('confirms, picks, skips, chooses a mode, and starts with exactly that', async () => {
    const { api, tree } = await mount(inactive());
    click(tree(), copy.CONFIRM_BUTTON);
    change(tree(), (p) => p['aria-label'] === copy.channelSelectLabel('Bass'), '9');
    change(tree(), (p) => p.value === 'apply');
    click(tree(), copy.START_SESSION_BUTTON);
    expect(api.startSoundcheckSession.mock.calls).toEqual([[{
      sessionDir: '/rec/sunday', mode: 'apply', ip: '10.0.0.5',
      tracks: [{ trackIndex: 0, channel: 1, confirmed: true }, { trackIndex: 1, channel: 9, confirmed: true }],
    }]]);
  });

  it('confirms all, and drops picks when another recording loads', async () => {
    const { store, tree } = await mount(inactive());
    change(tree(), (p) => p['aria-label'] === copy.channelSelectLabel('Bass'), '');
    click(tree(), copy.CONFIRM_ALL_BUTTON);
    expect(readViewInput(store, NOW).picks).toEqual({ 0: 1, 1: null });
    useSoundcheckStore.setState({ sessionDir: '/rec/other' });
    expect(readViewInput(store, NOW).picks).toEqual({});
  });

  it('does nothing without a recording, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    useSoundcheckStore.setState({ sessionDir: null, manifest: null });
    const { api, store } = await mount(inactive());
    const actions = createPanelActions(store);
    actions.start();
    actions.confirmAll();
    expect(api.startSoundcheckSession).not.toHaveBeenCalled();
    expect(store.getState().picksDir).toBeNull();
    expect(warn.mock.calls).toEqual([
      ['virtual-soundcheck-panel', { action: 'start-session', code: 'no-recording' }],
      ['virtual-soundcheck-panel', { action: 'set-picks', code: 'no-recording' }],
    ]);
  });

  it('drives the recording, output device and loop through the Session store', async () => {
    const loadSession = vi.fn(async () => true);
    const chooseSession = vi.fn(async () => {});
    const selectDevice = vi.fn();
    const toggleLoop = vi.fn();
    const original = useSoundcheckStore.getState();
    useSoundcheckStore.setState({ loadSession, chooseSession, selectDevice, toggleLoop });
    try {
      const { tree } = await mount(inactive());
      change(tree(), (p) => p.id === 'vsc-recording', '/rec/easter');
      change(tree(), (p) => p.id === 'vsc-output', '4');
      change(tree(), (p) => p.id === 'vsc-loop');
      click(tree(), copy.BROWSE_BUTTON);
      expect(loadSession).toHaveBeenCalledWith('/rec/easter');
      expect(selectDevice).toHaveBeenCalledWith('4');
      expect(toggleLoop).toHaveBeenCalledTimes(1);
      expect(chooseSession).toHaveBeenCalledTimes(1);
    } finally {
      useSoundcheckStore.setState(original, true);
    }
  });

  it('reports a load that rejects, by code only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = await mount(inactive());
    await loadSetup(store, 'load-devices', async () => { throw Object.assign(new Error('body'), { code: 'E_DEV' }); });
    expect(store.getState().requestError).toBe(copy.SETUP_FAILED_COPY);
    expect(warn.mock.calls).toEqual([['virtual-soundcheck-panel', { action: 'load-devices', code: 'E_DEV' }]]);
  });
});
