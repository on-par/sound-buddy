// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/sound-buddy-console-test' },
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
}));
const logMock = vi.fn();
const logWarnMock = vi.fn();
vi.mock('../logger', () => ({ log: (...a: unknown[]) => logMock(...a), logWarn: (...a: unknown[]) => logWarnMock(...a) }));
const DEFAULT_TEST_SETTINGS = { consoleNetworkConsentGranted: true };
const getSettingsMock = vi.fn((): { consoleNetworkConsentGranted: boolean; mixerTabEnabled?: boolean } => DEFAULT_TEST_SETTINGS);
vi.mock('../settings', () => ({ getSettings: (...a: unknown[]) => getSettingsMock(...a) }));
const discoverConsolesMock = vi.fn();
vi.mock('./console-discovery', () => ({ discoverConsoles: (...a: unknown[]) => discoverConsolesMock(...a) }));
const fetchConsoleIdentityMock = vi.fn();
const startConsoleHeartbeatMock = vi.fn();
const queryConsoleMock = vi.fn();
vi.mock('./console-connection', () => ({
  fetchConsoleIdentity: (...a: unknown[]) => fetchConsoleIdentityMock(...a),
  startConsoleHeartbeat: (...a: unknown[]) => startConsoleHeartbeatMock(...a),
  queryConsole: (...a: unknown[]) => queryConsoleMock(...a),
}));
const startChannelStateSubscriptionMock = vi.fn();
vi.mock('./console-channel-state', () => ({
  startChannelStateSubscription: (...a: unknown[]) => startChannelStateSubscriptionMock(...a),
}));
const startMeterSubscriptionMock = vi.fn();
vi.mock('./console-meters', () => ({
  startMeterSubscription: (...a: unknown[]) => startMeterSubscriptionMock(...a),
}));
const captureSceneToFileMock = vi.fn();
vi.mock('./console-scene-capture', () => ({
  captureSceneToFile: (...a: unknown[]) => captureSceneToFileMock(...a),
}));

const readCardChannelMapMock = vi.fn();
vi.mock('./console-card-map', () => ({
  readCardChannelMap: (...a: unknown[]) => readCardChannelMapMock(...a),
}));

const recordTelemetryEventMock = vi.fn();
vi.mock('../telemetry', () => ({
  recordTelemetryEvent: (...a: unknown[]) => recordTelemetryEventMock(...a),
}));

import {
  registerConsoleHandlers,
  CONSOLE_METER_TIME_FACTOR,
  shouldReadMixerDetail,
  INVALID_CONSOLE_IP_ERROR,
  SCAN_CONSOLES_FAILED_ERROR,
  SCENE_CAPTURE_BUSY_ERROR,
  SCENE_CAPTURE_CANCELLED_ERROR,
} from './console';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../feature-flags';
import { addConsoleLiveTapListener, latestConsoleLiveTapLink, type ConsoleLiveTapEvent } from './console-live-tap';
import { INITIAL_CONSOLE_LINK_STATE } from './console-link';

type Handler = (...args: unknown[]) => Promise<Record<string, unknown>>;

function scanConsoles() {
  return (handlers.get('scan-consoles') as Handler)();
}

function fetchIdentity(ip: unknown) {
  return (handlers.get('fetch-console-identity') as Handler)(undefined, ip);
}

function makeFakeEvent() {
  const sent: Array<[string, unknown]> = [];
  let destroyed = false;
  return {
    sent,
    setDestroyed: (v: boolean) => {
      destroyed = v;
    },
    event: {
      sender: {
        send: (channel: string, payload: unknown) => sent.push([channel, payload]),
        isDestroyed: () => destroyed,
      },
    },
  };
}

function startLiveState(event: unknown, ip: unknown) {
  return (handlers.get('start-console-live-state') as Handler)(event, ip);
}

// The poll and the heartbeat get the watch's one shared query socket.
const WATCH_DEPS = { log: expect.any(Function), createSocket: expect.any(Function) };

function stopLiveState() {
  return (handlers.get('stop-console-live-state') as Handler)();
}

function startSceneCapture(event: unknown, ip: unknown) {
  return (handlers.get('start-console-scene-capture') as Handler)(event, ip);
}

function readCardMap(ip: unknown) {
  return (handlers.get('read-console-card-map') as Handler)(undefined, ip);
}

function cancelSceneCapture() {
  return (handlers.get('cancel-console-scene-capture') as Handler)();
}

beforeEach(() => {
  handlers.clear();
  logMock.mockClear();
  logWarnMock.mockClear();
  getSettingsMock.mockClear();
  getSettingsMock.mockImplementation(() => DEFAULT_TEST_SETTINGS);
  recordTelemetryEventMock.mockClear();
  discoverConsolesMock.mockReset();
  fetchConsoleIdentityMock.mockReset();
  startChannelStateSubscriptionMock.mockReset();
  startMeterSubscriptionMock.mockReset();
  startMeterSubscriptionMock.mockReturnValue({ stop: vi.fn() });
  startConsoleHeartbeatMock.mockReset();
  startConsoleHeartbeatMock.mockReturnValue(vi.fn());
  readCardChannelMapMock.mockReset();
  captureSceneToFileMock.mockReset();
  captureSceneToFileMock.mockResolvedValue('scene text');
  registerConsoleHandlers();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('shouldReadMixerDetail: follows the Mixer tab gate (mixer flag + setting)', () => {
  const MIXER_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' });

  it('never reads the slow tier with the mixer flag off, whatever the setting', () => {
    expect(shouldReadMixerDetail(ALL_FEATURE_FLAGS_OFF, { mixerTabEnabled: true })).toBe(false);
    expect(shouldReadMixerDetail(ALL_FEATURE_FLAGS_OFF, {})).toBe(false);
    expect(shouldReadMixerDetail(resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,-mixer' }), { mixerTabEnabled: true })).toBe(false);
  });

  it('reads the slow tier with the mixer flag on and the setting on', () => {
    expect(shouldReadMixerDetail(MIXER_ON, { mixerTabEnabled: true })).toBe(true);
  });

  it('reads a missing setting as its default (on), same as the renderer tab gate', () => {
    expect(shouldReadMixerDetail(MIXER_ON, {})).toBe(true);
  });

  it('skips the slow tier when the setting hides the tab, even with the mixer flag on', () => {
    expect(shouldReadMixerDetail(MIXER_ON, { mixerTabEnabled: false })).toBe(false);
  });
});

describe('scan-consoles', () => {
  it('scans with SOUND_BUDDY_FEATURES unset: console discovery is not env-flagged (#1843)', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '');
    const consoles = [{ ip: '10.0.0.5', model: 'M32R', firmware: '4.0' }];
    discoverConsolesMock.mockResolvedValue(consoles);

    expect(await scanConsoles()).toEqual({ success: true, consoles });
  });

  it('returns the discovered consoles on success', async () => {
    const consoles = [{ ip: '10.0.0.5', model: 'M32R', firmware: '4.0' }];
    discoverConsolesMock.mockResolvedValue(consoles);

    const result = await scanConsoles();

    expect(result).toEqual({ success: true, consoles });
  });

  it('maps a thrown error (consent denied / socket error) to an actionable failure, without rethrowing', async () => {
    discoverConsolesMock.mockRejectedValue(new Error('Console network access requires consent'));

    const result = await scanConsoles();

    expect(result).toEqual({ success: false, error: 'Console network access requires consent' });
    expect(logWarnMock).toHaveBeenCalled();
  });

  it('falls back to a generic actionable message when the thrown value has no message', async () => {
    discoverConsolesMock.mockRejectedValue('boom');

    const result = await scanConsoles();

    expect(result).toEqual({
      success: false,
      error: SCAN_CONSOLES_FAILED_ERROR,
    });
  });
});

describe('fetch-console-identity', () => {
  it('delegates to fetchConsoleIdentity for a valid IP', async () => {
    const identity = { ip: '10.0.0.5', model: 'M32R', firmware: '4.0', name: 'Main' };
    fetchConsoleIdentityMock.mockResolvedValue(identity);

    const result = await fetchIdentity('10.0.0.5');

    expect(result).toEqual({ success: true, identity });
    expect(fetchConsoleIdentityMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), '10.0.0.5');
  });

  it.each(['not-an-ip', '1.2.3', '1.2.3.256', '01.2.3.4', 42, undefined])(
    'rejects an invalid IP (%s) before touching the network',
    async (ip) => {
      const result = await fetchIdentity(ip);

      expect(result).toEqual({
        success: false,
        error: INVALID_CONSOLE_IP_ERROR,
      });
      expect(fetchConsoleIdentityMock).not.toHaveBeenCalled();
    }
  );

  it('maps a thrown error to an actionable failure, without rethrowing', async () => {
    fetchConsoleIdentityMock.mockRejectedValue(new Error('No reply from a console at 10.0.0.5:10023'));

    const result = await fetchIdentity('10.0.0.5');

    expect(result).toEqual({ success: false, error: 'No reply from a console at 10.0.0.5:10023' });
    expect(logWarnMock).toHaveBeenCalled();
  });
});

describe('read-console-card-map (#1942)', () => {
  it('delegates to readCardChannelMap for a valid IP and returns the channels', async () => {
    const channels = [{ cardChannel: 1, label: 'Vox', kind: 'channel', stripIndex: 1, resolution: 'routed' }];
    readCardChannelMapMock.mockResolvedValue(channels);

    const result = await readCardMap('10.0.0.5');

    expect(result).toEqual({ success: true, channels });
    expect(readCardChannelMapMock).toHaveBeenCalledWith(expect.anything(), DEFAULT_TEST_SETTINGS, '10.0.0.5');
  });

  it('rejects an invalid IP before touching the network', async () => {
    const result = await readCardMap('1.2.3');

    expect(result).toEqual({
      success: false,
      error: 'Enter the console IP as four numbers separated by dots, for example 192.168.1.50.',
    });
    expect(readCardChannelMapMock).not.toHaveBeenCalled();
  });

  it('maps a thrown error to an actionable failure, without rethrowing', async () => {
    readCardChannelMapMock.mockRejectedValue(new Error('the console at 10.0.0.5 did not answer'));

    const result = await readCardMap('10.0.0.5');

    expect(result).toEqual({ success: false, error: 'the console at 10.0.0.5 did not answer' });
    expect(logWarnMock).toHaveBeenCalled();
  });

  it('falls back to a generic actionable message for a non-Error rejection', async () => {
    readCardChannelMapMock.mockRejectedValue('boom');

    const result = await readCardMap('10.0.0.5');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Check the console is powered on') });
  });
});

describe('start-console-live-state / stop-console-live-state', () => {
  it('rejects a malformed IP without starting a subscription', async () => {
    const { event } = makeFakeEvent();

    const result = await startLiveState(event, 'not-an-ip');

    expect(result).toEqual({
      success: false,
      error: INVALID_CONSOLE_IP_ERROR,
    });
    expect(startChannelStateSubscriptionMock).not.toHaveBeenCalled();
  });

  it('starts and returns { success: true }, passing no slow-tier listener while the mixer flag is off', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,-mixer');
    const received: unknown[][] = [];
    startChannelStateSubscriptionMock.mockImplementation((...args: unknown[]) => {
      received.push(args);
      return { stop: vi.fn() };
    });
    const { event } = makeFakeEvent();

    const result = await startLiveState(event, '10.0.0.5');

    expect(result).toEqual({ success: true });
    expect(received).toHaveLength(1);
    const [deps, settings, ip, onSnapshot, onError, options] = received[0];
    expect(deps).toEqual(WATCH_DEPS);
    expect(settings).toEqual({ consoleNetworkConsentGranted: true });
    expect(ip).toBe('10.0.0.5');
    expect(typeof onSnapshot).toBe('function');
    expect(typeof onError).toBe('function');
    expect(options).toEqual({});
  });

  it('passes a slow-tier listener only when the mixer flag is on', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,mixer');
    const options: unknown[] = [];
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      options.push(opts);
      return { stop: vi.fn() };
    });

    await startLiveState(makeFakeEvent().event, '10.0.0.5');

    expect(options).toEqual([{ onSlowTier: expect.any(Function) }]);
  });

  it('passes a slow-tier listener with SOUND_BUDDY_FEATURES unset (mixer is default on) and the Mixer tab setting on', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '');
    getSettingsMock.mockImplementation(() => ({ consoleNetworkConsentGranted: true, mixerTabEnabled: true }));
    const options: unknown[] = [];
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      options.push(opts);
      return { stop: vi.fn() };
    });

    const result = await startLiveState(makeFakeEvent().event, '10.0.0.5');

    expect(result).toEqual({ success: true });
    expect(options).toEqual([{ onSlowTier: expect.any(Function) }]);
  });

  it('passes no slow-tier listener with SOUND_BUDDY_FEATURES=-mixer, even with the Mixer tab setting on', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '-mixer');
    getSettingsMock.mockImplementation(() => ({ consoleNetworkConsentGranted: true, mixerTabEnabled: true }));
    const options: unknown[] = [];
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      options.push(opts);
      return { stop: vi.fn() };
    });

    await startLiveState(makeFakeEvent().event, '10.0.0.5');

    expect(options).toEqual([{}]);
  });

  it('passes no slow-tier listener while a persisted override turns mixer off', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '');
    getSettingsMock.mockImplementation(() => ({ consoleNetworkConsentGranted: true, mixerTabEnabled: true, featureFlagOverrides: { mixer: false } }));
    const options: unknown[] = [];
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      options.push(opts);
      return { stop: vi.fn() };
    });

    await startLiveState(makeFakeEvent().event, '10.0.0.5');

    expect(options).toEqual([{}]);
  });

  it('passes no slow-tier listener when the Mixer tab setting is off, even with the mixer flag on', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,mixer');
    getSettingsMock.mockImplementation(() => ({ consoleNetworkConsentGranted: true, mixerTabEnabled: false }));
    const options: unknown[] = [];
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      options.push(opts);
      return { stop: vi.fn() };
    });

    await startLiveState(makeFakeEvent().event, '10.0.0.5');

    expect(options).toEqual([{}]);
  });

  it('forwards a snapshot as { channels, readAt } on console-live-state', async () => {
    let onSnapshot!: (channels: unknown, readAt: number) => void;
    startChannelStateSubscriptionMock.mockImplementation((_deps, _settings, _ip, snap) => {
      onSnapshot = snap;
      return { stop: vi.fn() };
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onSnapshot([{ index: 1, name: 'Kick', faderDb: -10.5, on: true }], 1234);

    expect(sent).toContainEqual([
      'console-live-state',
      { channels: [{ index: 1, name: 'Kick', faderDb: -10.5, on: true }], readAt: 1234 },
    ]);
  });

  it('forwards a slow-tier snapshot as a { stripDetail } push and a { surfaces } push', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,mixer');
    let onSlowTier!: (snapshot: unknown) => void;
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      onSlowTier = opts.onSlowTier;
      return { stop: vi.fn() };
    });
    const { event, sent } = makeFakeEvent();
    const stripDetail = [{ index: 1, preamp: null, gate: null, eq: null, sends: null }];
    const surfaces = { buses: [], main: { kind: 'main', index: null, name: null, mix: null } };

    await startLiveState(event, '10.0.0.5');
    onSlowTier({ stripDetail, surfaces });

    expect(sent).toContainEqual(['console-live-state', { stripDetail }]);
    expect(sent).toContainEqual(['console-live-state', { surfaces }]);
  });

  describe('manual eq_change usage signal (v0.9.18)', () => {
    function peqStrip(gain: number) {
      return {
        index: 1,
        preamp: null,
        gate: null,
        eq: { value: { on: true, bands: [{ type: 'PEQ', freq: '1k09', gain, q: 2 }] }, readAt: 0 },
        sends: null,
      };
    }
    const SURFACES = { buses: [], main: null };

    async function startWithSlowTier(): Promise<(snapshot: unknown) => void> {
      vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,mixer');
      let onSlowTier!: (snapshot: unknown) => void;
      startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
        onSlowTier = opts.onSlowTier;
        return { stop: vi.fn() };
      });
      const { event } = makeFakeEvent();
      await startLiveState(event, '10.0.0.5');
      return onSlowTier;
    }

    it('records eq_change {band, source: manual} when a PEQ gain moves between readbacks, never on the first read', async () => {
      const onSlowTier = await startWithSlowTier();
      onSlowTier({ stripDetail: [peqStrip(0)], surfaces: SURFACES });
      expect(recordTelemetryEventMock).not.toHaveBeenCalled();

      onSlowTier({ stripDetail: [peqStrip(-4)], surfaces: SURFACES });

      expect(recordTelemetryEventMock).toHaveBeenCalledTimes(1);
      expect(recordTelemetryEventMock).toHaveBeenCalledWith('eq_change', { props: { band: 'mid', source: 'manual' } });
    });

    it('a new live-state subscription starts a fresh tracker (reconnecting is not an EQ change)', async () => {
      let onSlowTier = await startWithSlowTier();
      onSlowTier({ stripDetail: [peqStrip(0)], surfaces: SURFACES });
      onSlowTier = await startWithSlowTier();
      onSlowTier({ stripDetail: [peqStrip(-6)], surfaces: SURFACES });
      expect(recordTelemetryEventMock).not.toHaveBeenCalled();
    });
  });

  it('drops a slow-tier snapshot when the sender is destroyed', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'console,mixer');
    let onSlowTier!: (snapshot: unknown) => void;
    startChannelStateSubscriptionMock.mockImplementation((_d, _s, _ip, _snap, _err, opts) => {
      onSlowTier = opts.onSlowTier;
      return { stop: vi.fn() };
    });
    const { event, sent, setDestroyed } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    setDestroyed(true);
    onSlowTier({ stripDetail: [], surfaces: { buses: [], main: null } });

    expect(sent).toEqual([]);
  });

  it('forwards a walk failure as { error } on console-live-state', async () => {
    let onError!: (message: string) => void;
    startChannelStateSubscriptionMock.mockImplementation((_deps, _settings, _ip, _snap, err) => {
      onError = err;
      return { stop: vi.fn() };
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onError('the console did not answer');

    expect(sent).toContainEqual(['console-live-state', { error: 'the console did not answer' }]);
  });

  it('skips the send when the sender is destroyed', async () => {
    let onSnapshot!: (channels: unknown) => void;
    startChannelStateSubscriptionMock.mockImplementation((_deps, _settings, _ip, snap) => {
      onSnapshot = snap;
      return { stop: vi.fn() };
    });
    const { event, sent, setDestroyed } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    setDestroyed(true);
    onSnapshot([]);

    expect(sent).toEqual([]);
  });

  it('a second start stops the first handle before starting a new one', async () => {
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValueOnce({ stop: firstStop }).mockReturnValueOnce({ stop: secondStop });
    const { event } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    await startLiveState(event, '10.0.0.6');

    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(secondStop).not.toHaveBeenCalled();
  });

  it('stop-console-live-state calls stop() and returns { success: true }', async () => {
    const stop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValue({ stop });
    const { event } = makeFakeEvent();
    await startLiveState(event, '10.0.0.5');

    const result = await stopLiveState();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: true });
  });

  it('stop-console-live-state is a no-op ({ success: true }) when nothing is running', async () => {
    const result = await stopLiveState();

    expect(result).toEqual({ success: true });
  });

  it('a throwing startChannelStateSubscription returns { success: false } with the actionable message and logs a warning', async () => {
    startChannelStateSubscriptionMock.mockImplementation(() => {
      throw new Error('Console network access requires consent');
    });
    const { event } = makeFakeEvent();

    const result = await startLiveState(event, '10.0.0.5');

    expect(result).toEqual({ success: false, error: 'Console network access requires consent' });
    expect(logWarnMock).toHaveBeenCalled();
  });

  it('falls back to a generic actionable message when the thrown value has no message', async () => {
    startChannelStateSubscriptionMock.mockImplementation(() => {
      throw 'boom';
    });
    const { event } = makeFakeEvent();

    const result = await startLiveState(event, '10.0.0.5');

    expect(result).toEqual({
      success: false,
      error:
        "Couldn't start watching the console's channel state. Check the IP is correct and the console is powered on and reachable on the network.",
    });
  });

  it('starts the meter subscription with the throttled time factor and the same validated ip', async () => {
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    const { event } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');

    expect(startMeterSubscriptionMock).toHaveBeenCalledWith(
      { log: expect.any(Function) },
      { consoleNetworkConsentGranted: true },
      '10.0.0.5',
      expect.any(Function),
      expect.any(Function),
      { timeFactor: CONSOLE_METER_TIME_FACTOR }
    );
  });

  it('forwards a meter frame as { meters } on console-live-state, carrying the gate and dynamics GR bands', async () => {
    let onFrame!: (snapshot: unknown) => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startMeterSubscriptionMock.mockImplementation((_deps, _settings, _ip, frame) => {
      onFrame = frame;
      return { stop: vi.fn() };
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onFrame({ inputs: [0.5, 0.25], gateGainReduction: [1], dynamicsGainReduction: [1] });

    expect(sent).toContainEqual([
      'console-live-state',
      { meters: { inputs: [0.5, 0.25], gateGainReduction: [1], dynamicsGainReduction: [1] } },
    ]);
  });

  it('skips the meter send when the sender is destroyed', async () => {
    let onFrame!: (snapshot: unknown) => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startMeterSubscriptionMock.mockImplementation((_deps, _settings, _ip, frame) => {
      onFrame = frame;
      return { stop: vi.fn() };
    });
    const { event, sent, setDestroyed } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    setDestroyed(true);
    onFrame({ inputs: [0.5] });

    expect(sent).toEqual([]);
  });

  it.each([{ type: 'degraded-to-polling' }, { type: 'reconnect' }])(
    'logs a meter subscription %j event, still logs, and pushes a degraded link state',
    async (subscriptionEvent) => {
      let onEvent!: (event: unknown) => void;
      startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
      startMeterSubscriptionMock.mockImplementation((_deps, _settings, _ip, _frame, event) => {
        onEvent = event;
        return { stop: vi.fn() };
      });
      const { event, sent } = makeFakeEvent();

      await startLiveState(event, '10.0.0.5');
      onEvent(subscriptionEvent);

      expect(sent).toContainEqual(['console-live-state', { link: { status: 'unknown', metersDegraded: true } }]);
      expect(logMock).toHaveBeenCalledWith(expect.stringContaining(subscriptionEvent.type));
    }
  );

  it('stop-console-live-state stops the meter handle as well as the channel handle', async () => {
    const channelStop = vi.fn();
    const meterStop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValue({ stop: channelStop });
    startMeterSubscriptionMock.mockReturnValue({ stop: meterStop });
    const { event } = makeFakeEvent();
    await startLiveState(event, '10.0.0.5');

    await stopLiveState();

    expect(channelStop).toHaveBeenCalledTimes(1);
    expect(meterStop).toHaveBeenCalledTimes(1);
  });

  it('a second start stops the first meter handle before creating the second (never stacks)', async () => {
    const firstMeterStop = vi.fn();
    const secondMeterStop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startMeterSubscriptionMock.mockReturnValueOnce({ stop: firstMeterStop }).mockReturnValueOnce({ stop: secondMeterStop });
    const { event } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    await startLiveState(event, '10.0.0.6');

    expect(firstMeterStop).toHaveBeenCalledTimes(1);
    expect(secondMeterStop).not.toHaveBeenCalled();
  });

  it('a throwing startMeterSubscription returns { success: false } with an actionable message and stops the already-created channel handle', async () => {
    const channelStop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValue({ stop: channelStop });
    startMeterSubscriptionMock.mockImplementation(() => {
      throw new Error('Console network access requires consent');
    });
    const { event } = makeFakeEvent();

    const result = await startLiveState(event, '10.0.0.5');

    expect(result).toEqual({ success: false, error: 'Console network access requires consent' });
    expect(channelStop).toHaveBeenCalledTimes(1);
    expect(logWarnMock).toHaveBeenCalled();
  });

  it('starts a heartbeat with the validated ip and consent-carrying settings', async () => {
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    const { event } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');

    expect(startConsoleHeartbeatMock).toHaveBeenCalledWith(
      WATCH_DEPS,
      { consoleNetworkConsentGranted: true },
      '10.0.0.5',
      expect.any(Function)
    );
  });

  it('hands the poll and the heartbeat one shared socket, and stopping the watch closes it', async () => {
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    const { event } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    const pollDeps = startChannelStateSubscriptionMock.mock.calls[0][0] as { createSocket: () => unknown };
    const heartbeatDeps = startConsoleHeartbeatMock.mock.calls[0][0] as { createSocket: () => unknown };
    expect(heartbeatDeps.createSocket).toBe(pollDeps.createSocket);
    await stopLiveState();

    expect(() => pollDeps.createSocket()).toThrow('watch stopped');
  });

  it('an offline heartbeat callback sends exactly one link push', async () => {
    let onStatusChange!: (status: 'online' | 'offline') => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock.mockImplementation((_deps, _settings, _ip, onChange) => {
      onStatusChange = onChange;
      return vi.fn();
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onStatusChange('offline');

    expect(sent).toContainEqual(['console-live-state', { link: { status: 'offline', metersDegraded: false } }]);
    expect(sent.filter(([ch, payload]) => ch === 'console-live-state' && 'link' in (payload as object))).toHaveLength(1);
  });

  it('a repeated identical heartbeat status sends nothing further (edge-triggered)', async () => {
    let onStatusChange!: (status: 'online' | 'offline') => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock.mockImplementation((_deps, _settings, _ip, onChange) => {
      onStatusChange = onChange;
      return vi.fn();
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onStatusChange('offline');
    onStatusChange('offline');

    expect(sent.filter(([ch, payload]) => ch === 'console-live-state' && 'link' in (payload as object))).toHaveLength(1);
  });

  it('an online heartbeat after offline sends the recovery push', async () => {
    let onStatusChange!: (status: 'online' | 'offline') => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock.mockImplementation((_deps, _settings, _ip, onChange) => {
      onStatusChange = onChange;
      return vi.fn();
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onStatusChange('offline');
    onStatusChange('online');

    expect(sent).toContainEqual(['console-live-state', { link: { status: 'online', metersDegraded: false } }]);
  });

  it('a meter frame after a degraded subscription event clears metersDegraded and still sends the meters push', async () => {
    let onFrame!: (snapshot: unknown) => void;
    let onEvent!: (event: unknown) => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startMeterSubscriptionMock.mockImplementation((_deps, _settings, _ip, frame, event) => {
      onFrame = frame;
      onEvent = event;
      return { stop: vi.fn() };
    });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    onEvent({ type: 'degraded-to-polling' });
    onFrame({ inputs: [0.5] });

    expect(sent).toContainEqual(['console-live-state', { link: { status: 'unknown', metersDegraded: false } }]);
    expect(sent).toContainEqual(['console-live-state', { meters: { inputs: [0.5] } }]);
  });

  it('a destroyed webContents swallows the heartbeat link push without throwing', async () => {
    let onStatusChange!: (status: 'online' | 'offline') => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock.mockImplementation((_deps, _settings, _ip, onChange) => {
      onStatusChange = onChange;
      return vi.fn();
    });
    const { event, sent, setDestroyed } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    setDestroyed(true);
    expect(() => onStatusChange('offline')).not.toThrow();

    expect(sent).toEqual([]);
  });

  it('stop-console-live-state stops the heartbeat', async () => {
    const heartbeatStop = vi.fn();
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock.mockReturnValue(heartbeatStop);
    const { event } = makeFakeEvent();
    await startLiveState(event, '10.0.0.5');

    await stopLiveState();

    expect(heartbeatStop).toHaveBeenCalledTimes(1);
  });

  it('a second start stops the first heartbeat, and the next link push starts again from the initial state', async () => {
    const firstHeartbeatStop = vi.fn();
    const secondHeartbeatStop = vi.fn();
    let secondOnStatusChange!: (status: 'online' | 'offline') => void;
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    startConsoleHeartbeatMock
      .mockImplementationOnce(() => firstHeartbeatStop)
      .mockImplementationOnce((_deps, _settings, _ip, onChange) => {
        secondOnStatusChange = onChange;
        return secondHeartbeatStop;
      });
    const { event, sent } = makeFakeEvent();

    await startLiveState(event, '10.0.0.5');
    await startLiveState(event, '10.0.0.6');

    expect(firstHeartbeatStop).toHaveBeenCalledTimes(1);
    expect(secondHeartbeatStop).not.toHaveBeenCalled();

    secondOnStatusChange('offline');
    expect(sent).toContainEqual(['console-live-state', { link: { status: 'offline', metersDegraded: false } }]);
  });
});

describe('start-console-scene-capture / cancel-console-scene-capture', () => {
  it('rejects a malformed IP without touching the capture engine', async () => {
    const { event } = makeFakeEvent();

    const result = await startSceneCapture(event, 'not-an-ip');

    expect(result).toEqual({
      success: false,
      error: INVALID_CONSOLE_IP_ERROR,
    });
    expect(captureSceneToFileMock).not.toHaveBeenCalled();
  });

  it('captures to the app-managed console-captures folder and returns the local file path', async () => {
    const { event } = makeFakeEvent();

    const result = await startSceneCapture(event, '10.0.0.5');

    expect(result).toMatchObject({ success: true });
    expect((result as { filePath: string }).filePath).toMatch(/\/tmp\/sound-buddy-console-test\/console-captures\/console-capture-.*\.local\.scn$/);
    expect(captureSceneToFileMock).toHaveBeenCalledWith(
      expect.objectContaining({ createSocket: expect.any(Function), log: expect.any(Function), writeFile: expect.any(Function) }),
      { consoleNetworkConsentGranted: true },
      '10.0.0.5',
      (result as { filePath: string }).filePath,
      expect.objectContaining({
        name: expect.stringContaining('Sound Buddy capture'),
        note: expect.stringContaining('scrub channel labels'),
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function),
      })
    );
  });

  it('forwards progress on console-scene-capture-progress', async () => {
    const { event, sent } = makeFakeEvent();
    captureSceneToFileMock.mockImplementation(async (_deps, _settings, _ip, _file, options) => {
      options.onProgress(501, 2103);
      return 'scene text';
    });

    await startSceneCapture(event, '10.0.0.5');

    expect(sent).toContainEqual(['console-scene-capture-progress', { done: 501, total: 2103 }]);
  });

  it('skips progress sends when the sender is destroyed', async () => {
    const { event, sent, setDestroyed } = makeFakeEvent();
    setDestroyed(true);
    captureSceneToFileMock.mockImplementation(async (_deps, _settings, _ip, _file, options) => {
      options.onProgress(1, 2103);
      return 'scene text';
    });

    await startSceneCapture(event, '10.0.0.5');

    expect(sent).toEqual([]);
  });

  it('cancel aborts the in-flight capture and the handler reports no saved partial', async () => {
    const { event } = makeFakeEvent();
    let signal!: AbortSignal;
    let rejectCapture!: (err: Error) => void;
    captureSceneToFileMock.mockImplementation((_deps, _settings, _ip, _file, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        rejectCapture = reject;
      });
    });

    const pending = startSceneCapture(event, '10.0.0.5');
    await vi.waitFor(() => expect(captureSceneToFileMock).toHaveBeenCalled());
    await cancelSceneCapture();
    expect(signal.aborted).toBe(true);
    rejectCapture(new Error(SCENE_CAPTURE_CANCELLED_ERROR));

    await expect(pending).resolves.toEqual({
      success: false,
      cancelled: true,
      error: SCENE_CAPTURE_CANCELLED_ERROR,
    });
  });

  it('rejects a second start while one capture is running', async () => {
    const { event } = makeFakeEvent();
    let resolveCapture!: (text: string) => void;
    captureSceneToFileMock.mockImplementation(
      () => new Promise<string>((resolve) => {
        resolveCapture = resolve;
      })
    );

    const pending = startSceneCapture(event, '10.0.0.5');
    await vi.waitFor(() => expect(captureSceneToFileMock).toHaveBeenCalled());

    await expect(startSceneCapture(event, '10.0.0.5')).resolves.toEqual({
      success: false,
      error: SCENE_CAPTURE_BUSY_ERROR,
    });

    resolveCapture('scene text');
    await pending;
  });
});

describe('start-console-live-state /node budget per tick, scoped by the mixer flag', () => {
  const sceneLines = fs
    .readFileSync(fileURLToPath(new URL('../../../packages/console/src/capture-2026-08-16.scn', import.meta.url)), 'utf8')
    .split('\n')
    .map((l) => l.trim());

  function recordingConsole(): string[] {
    const recorded: string[] = [];
    queryConsoleMock.mockImplementation((_d: unknown, _ip: unknown, address: string, _m: unknown, opts: { requestArgs: Array<{ value: string }> }) => {
      const path = opts.requestArgs[0].value;
      recorded.push(`${address} ${path}`);
      return Promise.resolve(sceneLines.find((l) => l.startsWith(`${path} `)) ?? '');
    });
    return recorded;
  }

  async function queriesPerTick(features: string): Promise<{ perTick: number[]; recorded: string[] }> {
    vi.stubEnv('SOUND_BUDDY_FEATURES', features);
    vi.useFakeTimers();
    const real = await vi.importActual<typeof import('./console-channel-state')>('./console-channel-state');
    startChannelStateSubscriptionMock.mockImplementation(real.startChannelStateSubscription);
    const recorded = recordingConsole();

    await startLiveState(makeFakeEvent().event, '10.0.0.5');
    await vi.advanceTimersByTimeAsync(0);
    const first = recorded.length;
    await vi.advanceTimersByTimeAsync(real.DEFAULT_CHANNEL_POLL_INTERVAL_MS);
    const second = recorded.length - first;
    await stopLiveState();
    return { perTick: [first, second], recorded };
  }

  it('sends exactly 96 /node queries per tick, none of them slow-tier, with the mixer flag off', async () => {
    const { perTick, recorded } = await queriesPerTick('console,-mixer');

    expect(perTick).toEqual([96, 96]);
    expect(recorded.every((q) => q.startsWith('/node /ch/') && /\/(config|mix|dyn)$/.test(q))).toBe(true);
    expect(recorded.filter((q) => /preamp|gate|\/eq|\/mix\/|\/bus\/|\/main\//.test(q))).toEqual([]);
  });

  it('sends exactly 96 /node queries per tick with -mixer, even with the Mixer tab setting on', async () => {
    getSettingsMock.mockImplementation(() => ({ consoleNetworkConsentGranted: true, mixerTabEnabled: true }));
    const { perTick } = await queriesPerTick('-mixer');

    expect(perTick).toEqual([96, 96]);
  });

  it('sends exactly 145 /node queries per tick with the mixer flag on', async () => {
    const { perTick, recorded } = await queriesPerTick('console,mixer');

    expect(perTick).toEqual([145, 145]);
    expect(recorded.every((q) => q.startsWith('/node /'))).toBe(true);
  });
});

describe('live tap (Virtual Soundcheck)', () => {
  const IP = '10.0.0.5';
  const STOPPED = { type: 'link', ip: null, link: INITIAL_CONSOLE_LINK_STATE };
  let tapped: ConsoleLiveTapEvent[];
  let removeListener: () => void;

  beforeEach(async () => {
    await stopLiveState(); // the watch is module state shared with the tests above
    tapped = [];
    removeListener = addConsoleLiveTapListener((e) => tapped.push(e));
  });
  afterEach(async () => {
    removeListener();
    await stopLiveState();
  });

  async function startWatch() {
    startChannelStateSubscriptionMock.mockReturnValue({ stop: vi.fn() });
    const fake = makeFakeEvent();
    await startLiveState(fake.event, IP);
    return {
      ...fake,
      onSnapshot: startChannelStateSubscriptionMock.mock.calls[0][3] as (channels: unknown, readAt: number) => void,
      onFrame: startMeterSubscriptionMock.mock.calls[0][3] as (snapshot: unknown) => void,
      onHeartbeat: startConsoleHeartbeatMock.mock.calls[0][3] as (status: 'online' | 'offline') => void,
    };
  }

  const CHANNELS = [{ index: 1, name: 'Kick', faderDb: -10.5, on: true }];
  const FRAME = { inputs: [0.5], gateGainReduction: [1], dynamicsGainReduction: [0.9] };
  const EXPECTED = [
    { type: 'channels', ip: IP, channels: CHANNELS, readAt: 1234 },
    { type: 'meters', ip: IP, meters: FRAME },
    { type: 'link', ip: IP, link: { status: 'online', metersDegraded: false } },
  ];

  it('publishes channel snapshots, meter frames and link changes beside the renderer pushes', async () => {
    const watch = await startWatch();
    watch.onSnapshot(CHANNELS, 1234);
    watch.onFrame(FRAME);
    watch.onHeartbeat('online');
    watch.onHeartbeat('online'); // unchanged, so neither side hears it twice

    expect(tapped).toEqual(EXPECTED);
    expect(watch.sent).toHaveLength(EXPECTED.length);
  });

  it('keeps publishing when the renderer that started the watch is gone', async () => {
    const watch = await startWatch();
    watch.setDestroyed(true);
    watch.onSnapshot(CHANNELS, 1234);
    watch.onFrame(FRAME);
    watch.onHeartbeat('online');

    expect(watch.sent).toEqual([]);
    expect(tapped).toEqual(EXPECTED);
  });

  it('says the link is unknown once when the watch stops, so no listener holds a stale online', async () => {
    const watch = await startWatch();
    watch.onHeartbeat('online');
    tapped.length = 0;

    await stopLiveState();
    await stopLiveState();

    expect(tapped).toEqual([STOPPED]);
    expect(latestConsoleLiveTapLink()).toEqual(STOPPED);
  });

  it('announces the stop of a watch that sent channels before its link was known', async () => {
    const watch = await startWatch();
    watch.onSnapshot(CHANNELS, 1234);
    await stopLiveState();
    await stopLiveState();
    expect(tapped).toEqual([EXPECTED[0], STOPPED]);
  });
});
