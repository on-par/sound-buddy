// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, expect, it } from 'vitest';
import type {
  SoundcheckChannelState,
  SoundcheckFxReturnState,
  SoundcheckRecommendationDto,
  SoundcheckSessionState,
} from '../../../electron/ipc/virtual-soundcheck-contract';
import * as copy from './copy';
import {
  REQUEST,
  confirmAllPicks,
  countdownText,
  formatValue,
  onlineConsoleIp,
  soundcheckView,
  startRequest,
  trackMappings,
  type SoundcheckViewInput,
} from './view';

const rec = (over: Partial<SoundcheckRecommendationDto> = {}): SoundcheckRecommendationDto => ({
  stepId: 's1', stage: 'eq', kind: 'eq', basis: 'measured', canApply: true, status: 'suggested', verdict: null,
  changes: [{ parameter: 'eq-gain', band: 2, unit: 'dB', before: 0, after: -3 }],
  ...over,
});
const channel = (over: Partial<SoundcheckChannelState> = {}): SoundcheckChannelState => ({
  channel: 1, name: 'Kick', role: 'kick', trackIndex: 0, mappingConfirmed: true, activity: 'idle', stage: 'eq',
  recommendations: [rec()], verdict: null, error: null, revertAvailable: true, keptDeskChanges: [], ...over,
});
const fxReturn = (over: Partial<SoundcheckFxReturnState> = {}): SoundcheckFxReturnState => ({
  fxReturn: 1, name: 'Plate', activity: 'idle', recommendations: [rec({ stepId: 'fx', kind: 'fx-return' })], error: null,
  revertAvailable: false, keptDeskChanges: [], ...over,
});
const session = (over: Partial<SoundcheckSessionState> = {}): SoundcheckSessionState => ({
  sessionId: 'S', sessionDir: '/rec', mode: 'apply', applyEnabled: true, arm: 'armed', relockAt: 61_000,
  autoMixRunning: false, channels: [channel()], fxReturns: [], systemResponse: null, error: null, ...over,
});
const input = (over: Partial<SoundcheckViewInput> = {}): SoundcheckViewInput => ({
  session: session(), modeChoice: 'suggest', sessionDir: '/rec', tracks: [{ kind: 'mono', label: 'Kick In' }], picks: {},
  consentGranted: true, selectedIp: '10.0.0.5', consoleName: 'FOH', liveStateStatus: 'watching', linkStatus: 'online',
  consoleChannels: [{ index: 1, name: 'Kick' }], pending: [], armDialogOpen: false, now: 1_000, ...over,
});
/** Before a session: main reports an inactive state. */
const idle = (over: Partial<SoundcheckViewInput> = {}, state: Partial<SoundcheckSessionState> = {}) =>
  input({ session: session({ sessionId: null, sessionDir: null, mode: 'suggest', arm: 'disarmed', relockAt: null, channels: [], ...state }), ...over });

const applyReason = (over: Partial<SoundcheckViewInput>) => soundcheckView(input(over)).channels[0].recommendations[0].applyDisabledReason;
const withRec = (r: Partial<SoundcheckRecommendationDto>) => ({ session: session({ channels: [channel({ recommendations: [rec(r)] })] }) });

describe('Apply', () => {
  it('is live in apply mode once every condition holds', () => {
    expect(applyReason({})).toBeNull();
    expect(applyReason(withRec({ status: 'reverted' }))).toBeNull();
  });

  it('is absent in suggest mode', () => {
    const view = soundcheckView(input({ session: session({ mode: 'suggest', arm: 'disarmed', relockAt: null }) }));
    expect(view.channels[0].recommendations[0].showApply).toBe(false);
    expect(view.arm.visible).toBe(false);
    expect(soundcheckView(input()).channels[0].recommendations[0].showApply).toBe(true);
  });

  it.each<[string, Partial<SoundcheckViewInput>, string]>([
    ['session ended', { session: session({ sessionId: null }) }, copy.NEEDS_SESSION],
    ['kind can only be suggested', withRec({ canApply: false }), copy.SUGGEST_ONLY_KIND],
    ['step was replaced', withRec({ status: 'stale' }), copy.STEP_STALE],
    ['step is applied', withRec({ status: 'applied' }), copy.STEP_APPLIED],
    ['step is unconfirmed', withRec({ status: 'unconfirmed' }), copy.STEP_UNCONFIRMED],
    ['step is applying', withRec({ status: 'applying' }), copy.BUSY],
    ['consent is off', { consentGranted: false }, copy.NEEDS_CONSENT],
    ['Labs setting is off', { session: session({ applyEnabled: false }) }, copy.NEEDS_LABS],
    ['link is offline', { linkStatus: 'offline' }, copy.NEEDS_CONNECTION],
    ['link has yet to answer', { linkStatus: 'unknown' }, copy.NEEDS_CONNECTION],
    ['watch is stopped', { liveStateStatus: 'idle' }, copy.NEEDS_CONNECTION],
    ['mapping is assumed', { session: session({ channels: [channel({ mappingConfirmed: false })] }) }, copy.NEEDS_CONFIRMED_MAPPING],
    ['another request is pending', { pending: [REQUEST.measure(4)] }, copy.BUSY],
    ['another strip is busy', { session: session({ channels: [channel(), channel({ channel: 2, activity: 'measuring' })] }) }, copy.BUSY],
    ['an FX return is busy', { session: session({ fxReturns: [fxReturn({ activity: 'reverting' })] }) }, copy.BUSY],
    ['auto mix runs', { session: session({ autoMixRunning: true }) }, copy.BUSY],
    ['snapshot is being saved', { session: session({ arm: 'arming' }) }, copy.BUSY],
    ['session is disarmed', { session: session({ arm: 'disarmed' }) }, copy.NEEDS_ARM],
  ])('waits when the %s', (_name, over, reason) => {
    expect(applyReason(over)).toBe(reason);
  });

  it('shows progress on the step being sent', () => {
    const view = soundcheckView(input({ pending: [REQUEST.apply('s1')] }));
    expect(view.channels[0].recommendations[0].applyLabel).toBe(copy.APPLYING_BUTTON);
  });

  it('needs no mapping for an FX return', () => {
    const view = soundcheckView(input({ session: session({ fxReturns: [fxReturn()] }) }));
    expect(view.fxReturns[0].recommendations[0].applyDisabledReason).toBeNull();
    expect(view.fxReturns[0]).toMatchObject({ target: { fxReturn: 1 }, showMeasure: false, showStop: false, stages: [] });
  });
});

describe('Revert and Stop stay one click away', () => {
  it('revert ignores the arm, the Labs setting, the connection, a busy strip, pending requests and an ended session', () => {
    const view = soundcheckView(input({
      session: session({ sessionId: null, arm: 'disarmed', applyEnabled: false, autoMixRunning: true, channels: [channel({ activity: 'applying' })] }),
      linkStatus: 'offline', pending: [REQUEST.apply('s1'), REQUEST.revertSession, REQUEST.revertChannel(1)],
    }));
    expect(view.revertSessionDisabledReason).toBeNull();
    expect(view.channels[0].revertDisabledReason).toBeNull();
  });

  it('revert needs a change to take back, then consent', () => {
    const clear = soundcheckView(input({ session: session({ channels: [channel({ revertAvailable: false })] }) }));
    expect(clear.revertSessionDisabledReason).toBe(copy.NEEDS_CHANGE);
    expect(clear.channels[0].revertDisabledReason).toBe(copy.NEEDS_CHANGE);
    const revoked = soundcheckView(input({ consentGranted: false }));
    expect(revoked.revertSessionDisabledReason).toBe(copy.NEEDS_CONSENT);
    expect(revoked.channels[0].revertDisabledReason).toBe(copy.NEEDS_CONSENT);
  });

  it('an FX return alone makes the session revertible', () => {
    const view = soundcheckView(input({ session: session({ channels: [], fxReturns: [fxReturn({ revertAvailable: true })] }) }));
    expect(view.revertSessionDisabledReason).toBeNull();
  });

  it('Stop is live from the moment a start is requested', () => {
    expect(soundcheckView(input({ session: session({ arm: 'arming' }), pending: [REQUEST.arm] })).stopDisabledReason).toBeNull();
    expect(soundcheckView(idle({ pending: [REQUEST.start] })).stopDisabledReason).toBeNull();
    expect(soundcheckView(idle()).stopDisabledReason).toBe(copy.NEEDS_SESSION);
  });

  it('Stop stays live while the state from main is unknown, because a session may be running', () => {
    expect(soundcheckView(input({ session: null })).stopDisabledReason).toBeNull();
  });

  it('a channel offers Stop while it is active or its start is pending', () => {
    expect(soundcheckView(input()).channels[0].showStop).toBe(false);
    expect(soundcheckView(input({ pending: [REQUEST.measure(1)] })).channels[0].showStop).toBe(true);
    expect(soundcheckView(input({ session: session({ channels: [channel({ activity: 'measuring' })] }) })).channels[0].showStop).toBe(true);
  });
});

describe('Measure', () => {
  const reason = (over: Partial<SoundcheckViewInput>) => soundcheckView(input(over)).channels[0].measureDisabledReason;
  it('works in both modes, disarmed and with an assumed mapping, because it never writes', () => {
    for (const mode of ['suggest', 'apply'] as const) {
      expect(reason({ session: session({ mode, arm: 'disarmed', channels: [channel({ mappingConfirmed: false })] }) })).toBeNull();
    }
  });
  it.each<[string, Partial<SoundcheckViewInput>, string]>([
    ['session', { session: session({ sessionId: null }) }, copy.NEEDS_SESSION],
    ['track', { session: session({ channels: [channel({ trackIndex: null })] }) }, copy.NEEDS_TRACK],
    ['quiet moment', { pending: [REQUEST.arm] }, copy.BUSY],
  ])('needs a %s', (_name, over, expected) => {
    expect(reason(over)).toBe(expected);
  });
});

describe('Arm', () => {
  const disarmed = (over: Partial<SoundcheckSessionState> = {}) => session({ arm: 'disarmed', relockAt: null, ...over });
  const reason = (over: Partial<SoundcheckViewInput>) => soundcheckView(input({ session: disarmed(), ...over })).arm.disabledReason;

  it('is live when a session can be armed', () => {
    expect(soundcheckView(input({ session: disarmed() })).arm).toMatchObject({ visible: true, disabledReason: null, showLock: false, armed: false, countdown: null });
  });
  it.each<[string, Partial<SoundcheckViewInput>, string]>([
    ['session', { session: disarmed({ sessionId: null }) }, copy.NEEDS_SESSION],
    ['state from main', { session: null }, copy.NEEDS_SESSION],
    ['consent', { consentGranted: false }, copy.NEEDS_CONSENT],
    ['Labs setting', { session: disarmed({ applyEnabled: false }) }, copy.NEEDS_LABS],
    ['connection', { linkStatus: 'offline' }, copy.NEEDS_CONNECTION],
    ['quiet moment', { pending: [REQUEST.arm] }, copy.BUSY],
  ])('needs a %s', (_name, over, expected) => {
    expect(reason(over)).toBe(expected);
  });

  it('shows the snapshot while arming, and Lock', () => {
    expect(soundcheckView(input({ session: session({ arm: 'arming', relockAt: null }) })).arm)
      .toMatchObject({ snapshotRunning: true, armed: false, showLock: true, countdown: null });
  });

  it('shows the armed state and the relock countdown, in either mode', () => {
    for (const mode of ['suggest', 'apply'] as const) {
      expect(soundcheckView(input({ session: session({ mode }) })).arm)
        .toMatchObject({ visible: true, armed: true, showLock: true, countdown: copy.relockCountdown('1:00') });
    }
    expect(soundcheckView(input({ now: 61_000 })).arm.countdown).toBe(copy.LOCKING_COPY);
    expect(soundcheckView(input({ session: session({ relockAt: null }) })).arm).toMatchObject({ armed: true, countdown: null });
  });

  it('keeps the dialog only while the session can still be armed', () => {
    const open = (s: SoundcheckSessionState) => soundcheckView(input({ session: s, armDialogOpen: true })).arm.dialogOpen;
    expect(open(disarmed())).toBe(true);
    expect(open(disarmed({ sessionId: null }))).toBe(false);
    expect(open(disarmed({ mode: 'suggest' }))).toBe(false);
    expect(open(session())).toBe(false);
  });
});

describe('Start and mode', () => {
  const reason = (over: Partial<SoundcheckViewInput>, state: Partial<SoundcheckSessionState> = {}) =>
    soundcheckView(idle(over, state)).startDisabledReason;

  it('suggest mode starts without a console, consent or the Labs setting', () => {
    expect(reason({ consentGranted: false, linkStatus: 'offline' }, { applyEnabled: false })).toBeNull();
    expect(soundcheckView(idle({ session: null })).startDisabledReason).toBeNull();
  });
  it('apply mode starts with all three', () => {
    expect(reason({ modeChoice: 'apply' })).toBeNull();
  });
  it('names each reason', () => {
    const two = [{ kind: 'mono' as const }, { kind: 'mono' as const }];
    expect(soundcheckView(input()).startDisabledReason).toBe(copy.SESSION_RUNNING);
    expect(reason({ sessionDir: null })).toBe(copy.NEEDS_RECORDING);
    expect(reason({ picks: { 0: null } })).toBe(copy.NEEDS_MAPPING);
    expect(reason({ tracks: two, picks: { 0: 5, 1: 5 } })).toBe(copy.DUPLICATE_MAPPING);
    expect(reason({ modeChoice: 'apply', consentGranted: false })).toBe(copy.NEEDS_CONSENT);
    expect(reason({ modeChoice: 'apply' }, { applyEnabled: false })).toBe(copy.NEEDS_LABS);
    expect(reason({ modeChoice: 'apply', linkStatus: 'offline' })).toBe(copy.NEEDS_CONNECTION);
    expect(reason({ pending: [REQUEST.stop] })).toBe(copy.BUSY);
  });
  it('waits for the state from main before it says anything about the Labs setting', () => {
    const view = soundcheckView(input({ session: null, modeChoice: 'apply' }));
    expect(view.applyModeDisabledReason).toBe(copy.NEEDS_STATE);
    expect(view.startDisabledReason).toBe(copy.NEEDS_STATE);
  });

  it('shows the running session mode and locks setup until Stop', () => {
    const view = soundcheckView(input({ modeChoice: 'suggest' }));
    expect(view).toMatchObject({ mode: 'apply', modeLockedReason: copy.MODE_LOCKED, applyModeDisabledReason: copy.MODE_LOCKED, setupLockedReason: copy.SETUP_LOCKED, canConfirmAll: false });
    expect(soundcheckView(idle())).toMatchObject({ mode: 'suggest', modeLockedReason: null, applyModeDisabledReason: null, setupLockedReason: null });
    expect(soundcheckView(idle({}, { applyEnabled: false })).applyModeDisabledReason).toBe(copy.NEEDS_LABS);
    expect(soundcheckView(idle({ pending: [REQUEST.start] }))).toMatchObject({ startLabel: copy.STARTING_SESSION_BUTTON, setupLockedReason: copy.SETUP_LOCKED });
  });
});

describe('Track mapping', () => {
  const tracks = [
    { kind: 'mono' as const, label: 'Kick In', sourceChannels: [8] },
    { kind: 'mono' as const },
    { kind: 'stereo' as const, sourceChannels: [32, 33] },
  ];

  it('assumes the recorded input, then the position, and leaves out of range tracks unmatched', () => {
    expect(trackMappings(tracks, {})).toEqual([
      { trackIndex: 0, channel: 9, confirmed: false },
      { trackIndex: 1, channel: 2, confirmed: false },
      { trackIndex: 2, channel: null, confirmed: false },
    ]);
  });

  it('flags assumed rows until they are confirmed', () => {
    const view = soundcheckView(idle({ tracks }));
    expect(view.mapping.map((m) => m.assumed)).toEqual([true, true, false]);
    expect(view.mapping.map((m) => m.matchLabel)).toEqual([copy.ASSUMED_BADGE, copy.ASSUMED_BADGE, copy.SKIPPED_BADGE]);
    expect(view.mapping.map((m) => m.trackLabel)).toEqual(['Kick In', copy.trackName(2), copy.trackName(3)]);
    expect(view.assumedNote).toBe(copy.assumedNote(2));
    expect(view.canConfirmAll).toBe(true);

    const picks = confirmAllPicks(tracks, {});
    expect(picks).toEqual({ 0: 9, 1: 2 });
    const confirmed = soundcheckView(idle({ tracks, picks }));
    expect(confirmed.mapping[0].matchLabel).toBe(copy.CONFIRMED_BADGE);
    expect(confirmed.assumedNote).toBeNull();
    expect(confirmed.canConfirmAll).toBe(false);
  });

  it('sends only matched tracks, with the flag, and the console only while it is online', () => {
    const start = idle({ tracks, picks: { 1: 4 }, modeChoice: 'apply' });
    expect(startRequest(start)).toEqual({
      sessionDir: '/rec', mode: 'apply', ip: '10.0.0.5',
      tracks: [{ trackIndex: 0, channel: 9, confirmed: false }, { trackIndex: 1, channel: 4, confirmed: true }],
    });
    expect(startRequest({ ...start, linkStatus: 'offline' })?.ip).toBeNull();
    expect(startRequest({ ...start, sessionDir: null })).toBeNull();
    expect(onlineConsoleIp({ ...start, consentGranted: false })).toBeNull();
  });

  it('shows the mapping and roles main holds while a session runs', () => {
    const s = session({ channels: [channel({ channel: 7, trackIndex: 0, mappingConfirmed: false }), channel({ channel: 8, trackIndex: null })] });
    const view = soundcheckView(input({ session: s, picks: { 0: 3 } }));
    expect(view.mapping).toEqual([{ trackIndex: 0, trackLabel: 'Kick In', channel: 7, assumed: true, matchLabel: copy.ASSUMED_BADGE, roleLabel: copy.ROLE_LABELS.kick }]);
    expect(soundcheckView(input({ session: s, sessionDir: '/other' })).mapping[0].trackLabel).toBe(copy.trackName(1));
  });

  it('offers every console channel by name', () => {
    const options = soundcheckView(input()).channelOptions;
    expect(options).toHaveLength(33);
    expect(options[1]).toEqual({ value: '1', label: copy.channelName(1, 'Kick') });
    expect(options[32]).toEqual({ value: '32', label: copy.channelName(32, '') });
  });
});

describe('Status', () => {
  it('describes the console', () => {
    const status = (over: Partial<SoundcheckViewInput>) => soundcheckView(input(over)).consoleStatus;
    expect(status({})).toBe(copy.consoleConnected('FOH'));
    expect(status({ consoleName: null })).toBe(copy.consoleConnected('10.0.0.5'));
    expect(status({ consentGranted: false })).toBe(copy.CONSOLE_NEEDS_CONSENT);
    expect(status({ linkStatus: 'unknown' })).toBe(copy.CONSOLE_CONNECTING);
    expect(status({ liveStateStatus: 'starting' })).toBe(copy.CONSOLE_CONNECTING);
    expect(status({ linkStatus: 'offline' })).toBe(copy.CONSOLE_DISCONNECTED);
  });

  it('describes the measurement', () => {
    const status = (s: SoundcheckSessionState | null) => soundcheckView(input({ session: s })).measurementStatus;
    expect(status(null)).toBe(copy.MEASURE_IDLE);
    expect(status(session())).toBe(copy.MEASURE_READY);
    expect(status(session({ channels: [channel({ activity: 'measuring' })] }))).toBe(copy.measuringStatus(copy.channelName(1, 'Kick')));
    expect(status(session({ systemResponse: { freqs: [], magnitudeDb: [], channelCount: 4 } }))).toBe(copy.systemResponseStatus(4));
  });

  it('tracks stages and claims an idle last stage is only the latest', () => {
    const progress = (over: Partial<SoundcheckChannelState>) =>
      soundcheckView(input({ session: session({ channels: [channel(over)] }) })).channels[0].stages.map((s) => s.progress);
    expect(progress({ stage: 'compressor', activity: 'measuring' })).toEqual(['done', 'done', 'active', 'waiting', 'waiting']);
    expect(progress({ stage: 'gate' })).toEqual(['done', 'reached', 'waiting', 'waiting', 'waiting']);
    expect(progress({ stage: null })).toEqual(Array(5).fill('waiting'));
  });

  it('passes on verdicts, predicted changes, kept desk changes and errors', () => {
    const view = soundcheckView(input({ session: session({
      error: 'session trouble',
      channels: [channel({
        verdict: 'improved', error: 'channel trouble', recommendations: [rec(), rec({ stepId: 's2', verdict: 'worse' })],
        keptDeskChanges: [{ parameter: 'fader-level', unit: 'dB', deskValue: -Infinity }],
      })],
    }) }));
    const [strip] = view.channels;
    expect(view.error).toBe('session trouble');
    expect(strip).toMatchObject({ verdict: copy.VERDICT_LABELS.improved, error: 'channel trouble' });
    expect(strip.recommendations[0].changes).toEqual([
      { label: copy.parameterLabel({ parameter: 'eq-gain', band: 2 }), value: copy.changeSentence(copy.decibelValue('0.0'), copy.decibelValue('−3.0')) },
    ]);
    expect(strip.recommendations.map((r) => r.measured)).toEqual([copy.MEASURED_PENDING, copy.VERDICT_LABELS.worse]);
    expect(strip.kept).toEqual([{ label: copy.parameterLabel({ parameter: 'fader-level' }), value: copy.LEVEL_DOWN }]);
  });
});

describe('formatValue', () => {
  it.each([
    [null, 'eq-gain', 'dB', copy.VALUE_UNKNOWN],
    [true, 'eq-on', 'switch', copy.SWITCH_ON],
    [false, 'eq-on', 'switch', copy.SWITCH_OFF],
    ['PEQ', 'eq-type', 'token', 'PEQ'],
    ['3.0', 'compressor-ratio', 'ratio', copy.ratioValue('3.0')],
    [2, 'compressor-ratio', 'ratio', copy.ratioValue('2.0')],
    [-Infinity, 'fader-level', 'dB', copy.LEVEL_DOWN],
    [2.5, 'eq-gain', 'dB', copy.decibelValue('+2.5')],
    [-0.01, 'eq-gain', 'dB', copy.decibelValue('0.0')],
    [0.01, 'eq-gain', 'dB', copy.decibelValue('0.0')],
    [2.5, 'fader-level', 'dB', copy.decibelValue('2.5')],
    [-18.25, 'gate-threshold', 'dB', copy.decibelValue('−18.3')],
    [95.2, 'hpf-freq', 'Hz', copy.hertzValue('95')],
    [3140, 'eq-freq', 'Hz', copy.kilohertzValue('3.14')],
    [120, 'gate-hold', 'ms', copy.millisecondValue('120')],
    [0.52, 'gate-hold', 'ms', copy.millisecondValue('0.5')],
    [18, 'hpf-slope', 'dB/oct', copy.slopeValue('18')],
    [1.44, 'eq-q', 'q', '1.4'],
    [3, 'compressor-knee', 'knee', '3'],
  ] as const)('formats %s for %s in %s', (value, parameter, unit, expected) => {
    expect(formatValue(value, { parameter, unit })).toBe(expected);
  });
});

describe('countdownText', () => {
  it('counts whole seconds and ends at zero', () => {
    expect(countdownText(120_000, 0)).toBe('2:00');
    expect(countdownText(9_001, 0)).toBe('0:10');
    expect(countdownText(1, 0)).toBe('0:01');
    expect(countdownText(0, 0)).toBeNull();
    expect(countdownText(0, 5_000)).toBeNull();
  });
});
