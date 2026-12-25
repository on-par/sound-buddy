// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: { sender: unknown }, payload?: unknown) => Promise<unknown>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  power: new Map<string, () => void>(),
  userData: '',
  settings: vi.fn(),
  flags: vi.fn(),
  entitled: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  runWaveformPeaks: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => mocks.userData },
  ipcMain: { handle: (channel: string, handler: unknown) => mocks.handlers.set(channel, handler) },
  powerMonitor: {
    on: (event: string, listener: () => void) => mocks.power.set(event, listener),
    off: (event: string, listener: () => void) => mocks.power.get(event) === listener && mocks.power.delete(event),
  },
}));
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: mocks.logWarn, logError: mocks.logError }));
vi.mock('../settings', () => ({ getSettings: mocks.settings }));
vi.mock('../feature-flags', () => ({ resolveAppFeatureFlags: mocks.flags }));
vi.mock('../license', () => ({ isEntitled: mocks.entitled }));
vi.mock('./waveform-peaks', () => ({ peaksSlot: {}, runWaveformPeaks: mocks.runWaveformPeaks }));

import type { SoundcheckOrchestrator } from '../virtual-soundcheck/orchestrator';
import { SOUNDCHECK_COPY as COPY } from '../virtual-soundcheck/copy';
import {
  SOUNDCHECK_IPC,
  SOUNDCHECK_STATE_CHANNEL,
  VIRTUAL_SOUNDCHECK_APPLY_SETTING,
  VIRTUAL_SOUNDCHECK_FLAG_ID,
  type SoundcheckSessionState,
} from './virtual-soundcheck-contract';
import type { WaveformPeaksRunOptions } from './waveform-peaks';
import {
  createDefaultDeps,
  parseChannelRequest,
  parseRevertRequest,
  parseStartRequest,
  parseStepRequest,
  readPeaks,
  readPolicy,
  readRecording,
  registerVirtualSoundcheckHandlers,
} from './virtual-soundcheck-ipc';

const START = {
  sessionDir: '/recordings/sunday',
  mode: 'suggest',
  ip: '192.168.1.77',
  tracks: [{ trackIndex: 0, channel: 5, confirmed: true }],
};

beforeEach(() => {
  mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'soundcheck-ipc-'));
  mocks.settings.mockReturnValue({ consoleNetworkConsentGranted: true, [VIRTUAL_SOUNDCHECK_APPLY_SETTING]: true });
  mocks.flags.mockReturnValue({ [VIRTUAL_SOUNDCHECK_FLAG_ID]: true });
  mocks.entitled.mockReturnValue(true);
});
afterEach(() => {
  fs.rmSync(mocks.userData, { recursive: true, force: true });
  mocks.handlers.clear();
  vi.clearAllMocks();
});

describe('request checks', () => {
  it('rebuilds a start request without the fields nobody asked for', () => {
    const extra = { ...START, value: 3, address: '/ch/01/mix/fader', tracks: [{ ...START.tracks[0], gainDb: 12 }] };
    expect(parseStartRequest(extra)).toEqual(START);
    expect(parseStartRequest({ ...START, ip: null, mode: 'apply' })).toEqual({ ...START, ip: null, mode: 'apply' });
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a list', []],
    ['a relative folder', { ...START, sessionDir: 'recordings' }],
    ['no folder', { ...START, sessionDir: 7 }],
    ['an unknown mode', { ...START, mode: 'auto' }],
    ['an address that is not an IP', { ...START, ip: 'console.local' }],
    ['no ip field', { ...START, ip: undefined }],
    ['no track list', { ...START, tracks: null }],
    ['too many tracks', { ...START, tracks: Array.from({ length: 257 }, () => START.tracks[0]) }],
    ['a track that is not an object', { ...START, tracks: [5] }],
    ['channel 0', { ...START, tracks: [{ ...START.tracks[0], channel: 0 }] }],
    ['channel 33', { ...START, tracks: [{ ...START.tracks[0], channel: 33 }] }],
    ['a negative track', { ...START, tracks: [{ ...START.tracks[0], trackIndex: -1 }] }],
    ['a confirmation that is not true or false', { ...START, tracks: [{ ...START.tracks[0], confirmed: 'yes' }] }],
  ])('refuses a start request with %s', (_name, payload) => {
    expect(parseStartRequest(payload)).toBeNull();
  });

  it('takes whole channel numbers from 1 to 32', () => {
    expect([1, 32].map((channel) => parseChannelRequest({ channel }))).toEqual([1, 32]);
    for (const channel of [0, 33, 1.5, '5', NaN, null]) expect(parseChannelRequest({ channel })).toBeNull();
    expect(parseChannelRequest(5)).toBeNull();
  });

  it('takes a step id and nothing that comes with it', () => {
    expect(parseStepRequest({ stepId: 'a-step-1', value: -6, address: '/ch/01/eq/1/g' })).toBe('a-step-1');
    for (const stepId of ['', 'x'.repeat(129), 4, undefined]) expect(parseStepRequest({ stepId })).toBeNull();
    expect(parseStepRequest('a-step-1')).toBeNull();
  });

  it('takes exactly one strip to revert, because no strip would mean every strip', () => {
    expect(parseRevertRequest({ channel: 5, value: 1 })).toEqual({ channel: 5 });
    expect(parseRevertRequest({ fxReturn: 8 })).toEqual({ fxReturn: 8 });
    for (const bad of [undefined, null, {}, { channel: 5, fxReturn: 1 }, { channel: 33 }, { fxReturn: 9 }, { channel: null }]) {
      expect(parseRevertRequest(bad)).toBeNull();
    }
  });
});

describe('registerVirtualSoundcheckHandlers', () => {
  const STATE = { sessionId: 's1' } as SoundcheckSessionState;

  function setup() {
    const ok = { success: true as const };
    const machine = {
      startSession: vi.fn(async () => ok),
      stopSession: vi.fn(async () => ok),
      startChannel: vi.fn(async () => ok),
      stopChannel: vi.fn(async () => ok),
      arm: vi.fn(async () => ok),
      disarm: vi.fn(() => ok),
      applyStep: vi.fn(async () => ok),
      runAutoMix: vi.fn(async () => ok),
      revertChannel: vi.fn(async () => ok),
      revertSession: vi.fn(async () => ok),
      getState: vi.fn(() => STATE),
      settled: vi.fn(async () => undefined),
    } satisfies SoundcheckOrchestrator;
    let push!: (state: SoundcheckSessionState) => void;
    const create = vi.fn((onState: typeof push) => {
      push = onState;
      return machine;
    });
    registerVirtualSoundcheckHandlers(create);
    const makeWindow = () => {
      const onDestroyed: Array<() => void> = [];
      return {
        destroyed: false,
        isDestroyed(): boolean {
          return this.destroyed;
        },
        send: vi.fn(),
        once: (event: string, listener: () => void) => void (event === 'destroyed' && onDestroyed.push(listener)),
        close(): void {
          this.destroyed = true;
          for (const listener of onDestroyed.splice(0)) listener();
        },
      };
    };
    const window = makeWindow();
    const call = (channel: string, payload?: unknown, sender = window) => (mocks.handlers.get(channel) as Handler)({ sender }, payload);
    return { machine, create, call, window, makeWindow, push: (state: SoundcheckSessionState) => push(state) };
  }

  it('registers exactly the channels of the contract and builds nothing yet', () => {
    const { create } = setup();
    expect([...mocks.handlers.keys()].sort()).toEqual(Object.values(SOUNDCHECK_IPC).sort());
    expect(create).not.toHaveBeenCalled();
  });

  it.each<[keyof typeof SOUNDCHECK_IPC, unknown, keyof SoundcheckOrchestrator, unknown[]]>([
    ['startSession', { ...START, extra: 1 }, 'startSession', [START]],
    ['stopSession', undefined, 'stopSession', []],
    ['startChannel', { channel: 5, gainDb: 3 }, 'startChannel', [5]],
    ['stopChannel', { channel: 5 }, 'stopChannel', [5]],
    ['armApply', { ip: '10.0.0.9' }, 'arm', []],
    ['disarmApply', undefined, 'disarm', []],
    ['applyStep', { stepId: 'a', value: 9, address: '/x', ip: '10.0.0.9' }, 'applyStep', ['a']],
    ['runAutoMix', { channel: 9 }, 'runAutoMix', []],
    ['revertChannel', { channel: 5, value: 9 }, 'revertChannel', [{ channel: 5 }]],
    ['revertSession', undefined, 'revertSession', []],
  ])('%s passes on only what it checked', async (name, payload, method, args) => {
    const { machine, call } = setup();
    expect(await call(SOUNDCHECK_IPC[name], payload)).toEqual({ success: true });
    expect(machine[method].mock.calls).toEqual([args]);
  });

  it.each(['startSession', 'startChannel', 'stopChannel', 'applyStep', 'revertChannel'] as const)('%s refuses an incomplete request before the machine exists', async (name) => {
    const { create, call } = setup();
    expect(await call(SOUNDCHECK_IPC[name], {})).toEqual({ success: false, error: COPY.badRequest });
    expect(create).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledTimes(1);
  });

  it('answers with a plain message when the machine throws, and logs the cause', async () => {
    const { machine, call } = setup();
    const cause = new Error('boom');
    machine.arm.mockRejectedValueOnce(cause);
    expect(await call(SOUNDCHECK_IPC.armApply)).toEqual({ success: false, error: COPY.stoppedEarly });
    expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining(SOUNDCHECK_IPC.armApply), cause);
  });

  it('sends the whole state to every window that asked, until it closes', async () => {
    const { create, call, window, makeWindow, push } = setup();
    const second = makeWindow();
    expect(await call(SOUNDCHECK_IPC.getState)).toBe(STATE);
    await call(SOUNDCHECK_IPC.getState, undefined, second);
    expect(create).toHaveBeenCalledTimes(1);
    push(STATE);
    window.destroyed = true;
    push(STATE);
    expect(window.send.mock.calls).toEqual([[SOUNDCHECK_STATE_CHANNEL, STATE]]);
    expect(second.send).toHaveBeenCalledTimes(2);
  });

  it('ends the session when the last window that used it closes', async () => {
    const { machine, call, window, makeWindow } = setup();
    const second = makeWindow();
    await call(SOUNDCHECK_IPC.getState);
    await call(SOUNDCHECK_IPC.getState);
    await call(SOUNDCHECK_IPC.getState, undefined, second);
    window.close();
    expect(machine.stopSession).not.toHaveBeenCalled();
    second.close();
    expect(machine.stopSession).toHaveBeenCalledTimes(1);
  });

  it('logs a session that does not end with its window', async () => {
    const { machine, call, window } = setup();
    await call(SOUNDCHECK_IPC.getState);
    vi.mocked(machine.stopSession).mockRejectedValueOnce(new Error('stuck'));
    window.close();
    await vi.waitFor(() => expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining(SOUNDCHECK_IPC.stopSession), expect.any(Error)));
  });

  it('runs on the real machine by default, which refuses while the feature is off', async () => {
    mocks.flags.mockReturnValue({});
    registerVirtualSoundcheckHandlers();
    const sender = { isDestroyed: () => false, send: vi.fn(), once: vi.fn() };
    const start = mocks.handlers.get(SOUNDCHECK_IPC.startSession) as Handler;
    expect(await start({ sender }, START)).toEqual({ success: false, error: COPY.featureOff });
  });
});

describe('readPolicy', () => {
  it('opens a gate only for a value that is exactly on', () => {
    expect(readPolicy()).toEqual({ featureEnabled: true, entitled: true, consentGranted: true, applyEnabled: true });
    mocks.settings.mockReturnValue({ consoleNetworkConsentGranted: 1, [VIRTUAL_SOUNDCHECK_APPLY_SETTING]: 'true' });
    mocks.flags.mockReturnValue({});
    expect(readPolicy()).toEqual({ featureEnabled: false, entitled: true, consentGranted: false, applyEnabled: false });
  });

  it.each(['virtual-soundcheck', 'live-monitoring'])('needs the %s entitlement', (missing) => {
    mocks.entitled.mockImplementation((feature: string) => feature !== missing);
    expect(readPolicy().entitled).toBe(false);
  });

  it('closes every gate when the settings do not read', () => {
    mocks.settings.mockImplementation(() => {
      throw new Error('EACCES');
    });
    expect(readPolicy()).toEqual({ featureEnabled: false, entitled: false, consentGranted: false, applyEnabled: false });
    expect(mocks.logWarn).toHaveBeenCalledTimes(1);
  });
});

describe('the recording', () => {
  const write = (text: string) => fs.writeFileSync(path.join(mocks.userData, 'session.json'), text);

  it('reads the tracks of session.json', () => {
    write(JSON.stringify({ tracks: [{ kind: 'mono', sourceChannels: [4] }] }));
    expect(readRecording(mocks.userData)).toEqual([{ kind: 'mono', sourceChannels: [4] }]);
  });

  it.each([undefined, '{', 'null', '{"tracks":5}', '{"tracks":[1]}'])('gives null and a log line for %s', (text) => {
    if (text !== undefined) write(text);
    expect(readRecording(mocks.userData)).toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(path.basename(mocks.userData)));
  });

  it('makes the waveform peaks with a cache in the user data folder', async () => {
    const peaks = { bucketsPerSecond: 50, tracks: [] };
    mocks.runWaveformPeaks.mockResolvedValueOnce({ success: true, cached: false, peaks });
    expect(await readPeaks('/recordings/sunday')).toBe(peaks);
    const [dir, opts] = mocks.runWaveformPeaks.mock.calls[0] as [string, WaveformPeaksRunOptions];
    expect(dir).toBe('/recordings/sunday');
    opts.mkdir(opts.cacheDir);
    const file = path.join(opts.cacheDir, 'peaks.json');
    expect(opts.stat(file)).toBeNull();
    fs.writeFileSync(file, '{}');
    expect(opts.stat(file)).toBeGreaterThan(0);
    expect(opts.readFile(file)).toBe('{}');
    expect(path.dirname(opts.cacheDir)).toBe(mocks.userData);
  });

  it('gives null when the peaks were not made', async () => {
    mocks.runWaveformPeaks.mockResolvedValueOnce({ success: false, error: 'exit 3' });
    expect(await readPeaks('/recordings/sunday')).toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/sunday.*exit 3/));
  });
});

describe('createDefaultDeps', () => {
  it('passes suspend and lock on, and lets go of both', () => {
    const listener = vi.fn();
    const off = createDefaultDeps(vi.fn()).onPowerEvent(listener);
    mocks.power.get('suspend')!();
    mocks.power.get('lock-screen')!();
    expect(listener.mock.calls).toEqual([['suspend'], ['lock-screen']]);
    off();
    expect(mocks.power.size).toBe(0);
  });

  it('writes a snapshot into a folder that may not exist yet', async () => {
    const deps = createDefaultDeps(vi.fn());
    const file = path.join(deps.capturesDir, 'soundcheck-1.local.scn');
    await deps.writeFile(file, '#4.0#');
    expect(fs.readFileSync(file, 'utf8')).toBe('#4.0#');
    expect(path.dirname(deps.capturesDir)).toBe(mocks.userData);
  });

  it('keeps time, and drops a timer that was cancelled', async () => {
    const deps = createDefaultDeps(vi.fn());
    const [kept, cancelled] = [vi.fn(), vi.fn()];
    const before = deps.now();
    deps.startTimer(1, kept);
    deps.startTimer(1, cancelled)();
    await deps.sleep(20);
    expect(kept).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
    expect(deps.now()).toBeGreaterThan(before);
  });

  it('leaves the output device to the player and opens no socket until a query', () => {
    const deps = createDefaultDeps(vi.fn());
    expect(deps.playback.outputDevice()).toBeUndefined();
    const socket = deps.openSocket('192.168.1.77');
    socket.close();
    expect(() => socket.createSocket()).toThrow();
  });
});
