// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import MixerPanel, {
  MIXER_CHANGE_CONSOLE,
  MIXER_CHOOSE_ANOTHER,
  MIXER_IDENTITY_LOADING,
  MIXER_MANUAL_IP_LABEL,
  MIXER_NO_CONSOLE_BODY,
  MIXER_NO_CONSOLE_TITLE,
  MIXER_NOT_SUPPORTED_TAG,
  MIXER_RANKED_COPY,
  MIXER_SCAN_EMPTY,
  MIXER_SCAN_LABEL,
  MIXER_UNSUPPORTED_TITLE,
  mixerScreen,
  mixerUnsupportedBody,
} from './MixerPanel';
import { LOCKED_WRITES_COPY, type ProposedMove } from './mixer/proposed-moves';
import { useConsoleStore } from './stores/consoleStore';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useMixerStore, INITIAL_MIXER_STATE } from './stores/mixerStore';
import { useSettingsStore } from './stores/settingsStore';
import { useMixerAssistStore } from './stores/mixerAssistStore';
import { issueKey, type MixerIssue } from './mixer/attention';
import type { AppSettings, ConsoleChannelStateDto } from '../../electron/ipc/api';
import { ALL_FEATURE_FLAGS_OFF } from '../../electron/feature-flags';
import { INVALID_CONSOLE_IP_ERROR } from '../../electron/ipc/console-ip';
import { appendPeakAvgFrame, EMPTY_PEAK_AVG, PEAK_AVG_COLLECTING, PEAK_AVG_LABEL, PEAK_AVG_MIN_SPAN_MS, type PeakAvgHistory } from './mixer/peak-average';

const NOW = 500_000;

function channel(index: number, name = `Ch${index}`): ConsoleChannelStateDto {
  return {
    index, name, faderDb: -5, on: true, icon: 1,
    color: { base: 'green', inverted: false },
    dynamics: { on: true, mode: 'COMP', thr: -20, ratio: 4, knee: 1, mgain: 0 },
  };
}

function clip(ch: number, magnitude: number): MixerIssue {
  return { key: issueKey('clipping', ch), kind: 'clipping', channel: ch, severity: 'issue', magnitude, activeSince: NOW - 40_000, diagnosis: `clip ${ch}` };
}

function render(): string {
  return renderToString(createElement(MixerPanel, { now: NOW }));
}

// The pre-#1843 Mixer always ran with console+mixer on; those flags now gate
// only the smart mixing parts (rail, Apply, proposed moves, assist). Tests below that
// exercise the rail keep them on; the '#1843' blocks override per-test.
const SMART_MIXING_FLAGS_ON = { ...ALL_FEATURE_FLAGS_OFF, console: true, mixer: true };

beforeEach(() => {
  useLiveCaptureStore.setState({ appMode: 'mixer' });
  useSettingsStore.setState({ featureFlags: SMART_MIXING_FLAGS_ON });
});

afterEach(() => {
  useLiveCaptureStore.setState({ appMode: 'reportcard' });
  useConsoleStore.setState({
    selectedIp: null,
    identity: null,
    identityStatus: 'idle',
    identityError: null,
    scanStatus: 'idle',
    scanError: null,
    found: [],
    manualIp: '',
    manualIpError: null,
    liveStateStatus: 'idle',
    liveStateError: null,
    liveChannels: [],
    liveMeters: [],
    liveChannelsReadAt: null,
    liveStripDetail: [],
    liveSurfaces: null,
    link: { status: 'unknown', metersDegraded: false },
  });
  useMixerStore.setState({ ...INITIAL_MIXER_STATE });
  useSettingsStore.setState({ settings: null, featureFlags: ALL_FEATURE_FLAGS_OFF });
});

describe('MixerPanel shell', () => {
  it('renders nothing outside the mixer workspace', () => {
    useLiveCaptureStore.setState({ appMode: 'console' });
    expect(render()).toBe('');
  });

  it('offers its own connect path when no console is selected, never a Console-tab hop (#1843)', () => {
    const html = render();
    expect(html).toContain(MIXER_NO_CONSOLE_TITLE);
    expect(html).toContain('id="mixer-scan"');
    expect(html).toContain(MIXER_SCAN_LABEL);
    expect(html).toContain('id="mixer-manual-ip"');
    expect(html).toContain('id="mixer-manual-submit"');
    expect(html).not.toContain('id="mixer-goto-console"');
    expect(html).not.toContain('Console tab');
    expect(html).not.toContain('id="mixer-root"');
  });

  it('renders the board once a supported console is selected, with no scan picker on it', () => {
    useConsoleStore.setState({ selectedIp: '10.0.0.5' });
    const html = renderToString(createElement(MixerPanel));
    expect(html).toContain('id="mixer-root"');
    expect(html).not.toContain('id="mixer-scan"');
    expect(html).not.toContain('console-scan');
    expect(html).not.toContain('console-manual-ip');
  });
});

describe('mixerScreen (#1843)', () => {
  it('connect while nothing is selected, or while the identity read is loading or failed', () => {
    expect(mixerScreen({ selectedIp: null, identityStatus: 'idle', identity: null })).toBe('connect');
    expect(mixerScreen({ selectedIp: '10.0.0.5', identityStatus: 'loading', identity: null })).toBe('connect');
    expect(mixerScreen({ selectedIp: '10.0.0.5', identityStatus: 'error', identity: null })).toBe('connect');
  });

  it('unsupported when the console names a model the Mixer cannot read', () => {
    expect(mixerScreen({ selectedIp: '10.0.0.9', identityStatus: 'loaded', identity: { model: 'WING' } })).toBe('unsupported');
  });

  it('board for a supported model, or a selection whose identity was never read', () => {
    expect(mixerScreen({ selectedIp: '10.0.0.5', identityStatus: 'loaded', identity: { model: 'M32R' } })).toBe('board');
    expect(mixerScreen({ selectedIp: '10.0.0.5', identityStatus: 'idle', identity: null })).toBe('board');
  });
});

describe('MixerPanel connect path without the Console tab (#1843)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
  });

  it('lists scan results by the model each console reported, and tags one it cannot read yet', () => {
    useConsoleStore.setState({
      scanStatus: 'done',
      found: [
        { ip: '10.0.0.5', model: 'M32R', firmware: '4.0' },
        { ip: '10.0.0.9', model: 'WING', firmware: '3.0' },
      ],
    });
    const html = render();
    expect(html).toContain('id="mixer-found"');
    expect(html).toContain(`WING · 10.0.0.9 · ${MIXER_NOT_SUPPORTED_TAG}`);
    expect(html).toMatch(/data-console-ip="10\.0\.0\.5"[^>]*>M32R · 10\.0\.0\.5<\/button>/);
  });

  it('says plainly when the scan found nothing', () => {
    useConsoleStore.setState({ scanStatus: 'done', found: [] });
    const html = render();
    expect(html).toContain(MIXER_SCAN_EMPTY);
    expect(html).not.toContain('id="mixer-found"');
  });

  it('shows a scanning state, then a scan error, from the shared console store', () => {
    useConsoleStore.setState({ scanStatus: 'scanning' });
    expect(render()).toMatch(/id="mixer-scan"[^>]*disabled=""[^>]*>Scanning…/);
    useConsoleStore.setState({ scanStatus: 'error', scanError: 'Check this Mac is on the same network as the console.' });
    expect(render()).toContain('id="mixer-scan-error" role="alert">Check this Mac is on the same network as the console.');
  });

  it('shows the identity read in progress, then its error, on the connect screen', () => {
    useConsoleStore.setState({ selectedIp: '10.0.0.5', identityStatus: 'loading' });
    expect(render()).toContain(MIXER_IDENTITY_LOADING);
    useConsoleStore.setState({ identityStatus: 'error', identityError: 'No reply from 10.0.0.5.' });
    const html = render();
    expect(html).toContain('id="mixer-identity-error" role="alert">No reply from 10.0.0.5.');
    expect(html).not.toContain('id="mixer-root"');
  });

  it('disables Connect until an IP is typed', () => {
    expect(render()).toMatch(/id="mixer-manual-submit"[^>]*disabled=""/);
    useConsoleStore.setState({ manualIp: '10.0.0.5' });
    expect(render()).not.toMatch(/id="mixer-manual-submit"[^>]*disabled=""/);
  });

  it('submits the manual IP from a form, so Return works as well as Connect', () => {
    const html = render();
    expect(html).toMatch(/<form[^>]*id="mixer-manual-form"/);
    expect(html).toMatch(/<button type="submit" id="mixer-manual-submit"/);
  });

  it('shows the manual IP error beside the field and marks the field invalid', () => {
    expect(render()).not.toContain('id="mixer-manual-error"');
    useConsoleStore.setState({ manualIp: '10.0.0', manualIpError: INVALID_CONSOLE_IP_ERROR });
    const html = render();
    expect(html).toContain(`id="mixer-manual-error" role="alert">${INVALID_CONSOLE_IP_ERROR}`);
    expect(html).toMatch(/id="mixer-manual-ip"[^>]*aria-invalid="true"/);
  });

  it('a watch error is shown on the board, and gives way to the offline notice', () => {
    useConsoleStore.setState({ selectedIp: '10.0.0.5', liveStateStatus: 'watching', liveStateError: 'No answer to /ch/01/config.' });
    expect(render()).toContain('id="mixer-live-error" role="alert">No answer to /ch/01/config.');
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false } });
    const html = render();
    expect(html).toContain('id="mixer-link-notice"');
    expect(html).not.toContain('id="mixer-live-error"');
  });

  it('a watch error replaces the meters notice, which would claim channel state is still being read', () => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      liveStateStatus: 'watching',
      liveStateError: 'No answer to /ch/01/config.',
      link: { status: 'online', metersDegraded: true },
    });
    const html = render();
    expect(html).toContain('id="mixer-live-error" role="alert">No answer to /ch/01/config.');
    expect(html).not.toContain('id="mixer-link-notice"');
  });

  it('unsupported model: names what was detected, says it is not supported yet, never shows the board', () => {
    useConsoleStore.setState({ selectedIp: '10.0.0.9', identityStatus: 'loaded', identity: { ip: '10.0.0.9', model: 'WING', firmware: '3.0' } });
    const html = render();
    expect(html).toContain(MIXER_UNSUPPORTED_TITLE);
    expect(html).toContain(mixerUnsupportedBody('WING'));
    expect(html).toContain('id="mixer-choose-another"');
    expect(html).not.toContain('id="mixer-root"');
    expect(html).not.toContain('id="mixer-start-watching"');
  });

  it('connected to a supported console: the board names the model the app detected', () => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      identityStatus: 'loaded',
      identity: { ip: '10.0.0.5', model: 'M32R', firmware: '4.0', name: 'FOH' },
      liveStateStatus: 'watching',
      liveChannels: [1, 2].map((i) => channel(i)),
      link: { status: 'online', metersDegraded: false },
    });
    const html = render();
    expect(html).toContain('Connected: M32R · 2 ch');
    expect(html).not.toContain('X32');
    expect(html).toContain('id="mixer-change-console"');
    expect(html).toContain(MIXER_CHANGE_CONSOLE);
  });

  it('connect and unsupported copy talks about a digital mixer / console, not an X32', () => {
    expect(MIXER_NO_CONSOLE_BODY).toMatch(/digital mixer/);
    for (const copy of [
      MIXER_NO_CONSOLE_TITLE,
      MIXER_NO_CONSOLE_BODY,
      MIXER_SCAN_LABEL,
      MIXER_SCAN_EMPTY,
      MIXER_MANUAL_IP_LABEL,
      MIXER_IDENTITY_LOADING,
      MIXER_NOT_SUPPORTED_TAG,
      MIXER_UNSUPPORTED_TITLE,
      MIXER_CHOOSE_ANOTHER,
      MIXER_CHANGE_CONSOLE,
    ]) {
      expect(copy).not.toMatch(/X32|M32|Midas|Behringer|Console tab/i);
    }
    expect(render()).not.toMatch(/X32|M32/);
  });

  it('the unsupported body leads with the detected model and never calls it an X32', () => {
    const body = mixerUnsupportedBody('SQ-5');
    expect(body.startsWith('Sound Buddy found a SQ-5')).toBe(true);
    expect(body).not.toMatch(/SQ-5 (is|as) an? X32/i);
  });
});

describe('MixerPanel smart mixing features stay behind their flags (#1843)', () => {
  const MOVE: ProposedMove = {
    key: 'over-compression:1:comp-ratio', issueKey: 'over-compression:1', channel: 1, parameter: 'comp-ratio',
    from: 8, to: 4, why: 'why', expected: 'expected', status: 'pending',
  };

  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      identityStatus: 'loaded',
      identity: { ip: '10.0.0.5', model: 'M32R', firmware: '4.0' },
      liveStateStatus: 'watching',
      liveChannels: [1, 2].map((i) => channel(i)),
      link: { status: 'online', metersDegraded: false },
    });
    useMixerStore.setState({ issues: [], view: 'all', inspected: 1, moves: { [MOVE.key]: MOVE } });
  });

  it('with no SOUND_BUDDY_FEATURES: board and inspector only — no rail, no Apply, no proposed moves, no assist', () => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
    const html = render();
    expect(html).toContain('id="mixer-root"');
    expect(html).toContain('id="mixer-inspector"');
    expect(html).not.toContain('id="mixer-rail"');
    expect(html).not.toContain('Apply to Board');
    expect(html).not.toContain('Suggest &amp; Approve');
    expect(html).not.toContain('id="mixer-assist"');
    expect(html).not.toContain('mx-step-proposed');
    expect(html).not.toContain('1 proposed');
  });

  it('assist-only flags without console+mixer still show no rail or Apply', () => {
    useSettingsStore.setState({ featureFlags: { ...ALL_FEATURE_FLAGS_OFF, mixerAssistFeatures: true, mixerCloudAssistLogin: true } });
    const html = render();
    expect(html).not.toContain('id="mixer-rail"');
    expect(html).not.toContain('Apply to Board');
  });

  it('with console+mixer on: the rail and proposed move come back, and Apply still says writes are locked', () => {
    useSettingsStore.setState({ featureFlags: SMART_MIXING_FLAGS_ON });
    const html = render();
    expect(html).toContain('id="mixer-rail"');
    expect(html).toContain('mx-step-proposed');
    expect(html).toMatch(/class="btn btn-primary mx-apply" disabled=""[^>]*>Apply to Board/);
    expect(html).toContain(LOCKED_WRITES_COPY);
  });
});

describe('MixerPanel assist rail', () => {
  afterEach(() => {
    useMixerAssistStore.setState({ status: null, answers: [], pending: null, lastFailure: null });
  });

  it('feeds the rail from the assist store: rules-only when off, answers labelled with their source when healthy', () => {
    useConsoleStore.setState({ selectedIp: '10.0.0.5' });
    expect(render()).toContain('placeholder="Rules only. Turn on an assist in Settings"');
    useSettingsStore.setState({ settings: { mixerLocalAssistModel: 'qwen2.5' } as AppSettings });
    useMixerAssistStore.setState({
      status: {
        cloud: { enabled: false, binaryFound: false, tokenSaved: false, encryptionAvailable: true, lastFailure: null },
        local: { enabled: true, endpoint: 'ok', modelSet: true, lastFailure: null },
        inFlight: false,
      },
      answers: [{ id: 1, source: 'local', text: 'Pull the trim down on 02.', about: 'What next?' }],
    });
    const html = render();
    expect(html).toContain('Local · qwen2.5');
    expect(html).toContain('Pull the trim down on 02.');
    expect(html).toContain('placeholder="Ask about the mix…"');
  });
});

describe('MixerPanel attention and dock', () => {
  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      liveChannels: [1, 2, 3, 4, 5].map((i) => channel(i)),
      liveMeters: [1.2, 1.1, 1.05, 1.02, 0.1],
      link: { status: 'online', metersDegraded: false },
    });
    useMixerStore.setState({ issues: [clip(1, 4), clip(2, 3), clip(3, 2), clip(4, 1)] });
  });

  it('shows three cards ranked by severity with a +N queued pill, and the rest in the dock', () => {
    const html = render();
    expect(html.match(/<article class="mx-card/g)).toHaveLength(3);
    expect(html).toContain(MIXER_RANKED_COPY);
    expect(html).not.toContain('impact on the room');
    expect(html).toContain('+1 queued · 04 Ch4 (Issue)');
    expect(html).toContain('2 channels · 1 queued');
    expect(html).toContain('mx-card mx-sev-issue mx-card-sel');
  });

  it('honours the persisted cap of 2', () => {
    useSettingsStore.setState({ settings: { mixerAttentionCap: 2 } as AppSettings });
    const html = render();
    expect(html.match(/<article class="mx-card/g)).toHaveLength(2);
    expect(html).toContain('+2 queued');
    expect(html).toContain('aria-pressed="true">2<');
  });

  it('inspects the operator-picked channel instead of the first card', () => {
    useMixerStore.setState({ inspected: 2 });
    const html = render();
    expect(html.indexOf('mx-card-sel')).toBeGreaterThan(html.indexOf('data-card-key="clipping:1"'));
  });

  it('shows the frozen snapshot while offline', () => {
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false } });
    useMixerStore.setState({ frozenIssues: [clip(5, 9)] });
    const html = render();
    expect(html).toContain('data-card-key="clipping:5"');
    expect(html).not.toContain('data-card-key="clipping:1"');
    expect(html).toContain('mx-card-dismiss" disabled=""');
  });

  it('shows the live cards while offline when no snapshot was taken', () => {
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false } });
    expect(render()).toContain('data-card-key="clipping:1"');
  });

  it('marks meters unavailable on cards and tiles while meters are degraded', () => {
    useConsoleStore.setState({ link: { status: 'online', metersDegraded: true } });
    expect(render()).toContain('Meters unavailable');
  });

  it('renders the rules-only rail beside the main column, naming the console model it reads', () => {
    useConsoleStore.setState({ identity: { ip: '10.0.0.5', model: 'X32', firmware: '4.0' } });
    useMixerStore.setState({ roomCurve: { freqs: [20, 2000, 20000], db: [-40, -30, -50] } });
    const html = render();
    expect(html).toContain('id="mixer-rail"');
    expect(html).toContain('Reading: X32 channel poll · input meters · room mic RTA');
    expect(html).toContain('lower the input gain');
    useConsoleStore.setState({ identity: null });
  });

  it('opens the inspector on the first card with every no-source panel unavailable', () => {
    const html = render();
    expect(html).toContain('id="mixer-inspector"');
    expect(html).toContain('Channel spectrum unavailable');
    expect(html).toContain('Masking unavailable');
    expect(html).toContain('Share of Main LR unavailable');
  });

  it('draws the room RTA in the inspector while the room mic is listening', () => {
    useMixerStore.setState({ roomCurve: { freqs: [20, 2000, 20000], db: [-40, -30, -50] } });
    expect(render()).toContain('id="mixer-room-rta"');
  });

  it('falls back to the first channel, or to the pick prompt, when no card names a channel', () => {
    useMixerStore.setState({ issues: [], view: 'all' });
    expect(render()).toMatch(/id="mixer-inspector"[^>]*><div class="mx-spec">/);
    useConsoleStore.setState({ liveChannels: [] });
    useMixerStore.setState({ issues: [], view: 'all' });
    expect(render()).toContain('mx-insp mx-insp-empty');
  });

  it('shows no queued pill when every issue fits', () => {
    useMixerStore.setState({ issues: [clip(1, 4)] });
    expect(render()).not.toContain('id="mixer-queued"');
  });
});

describe('MixerPanel meter peak-to-average (flag mixerDynamics)', () => {
  const STEP_MS = 250;
  const DYNAMICS_ON = { ...ALL_FEATURE_FLAGS_OFF, console: true, mixer: true, mixerDynamics: true };

  function history(): PeakAvgHistory {
    let h = EMPTY_PEAK_AVG;
    for (let t = NOW - PEAK_AVG_MIN_SPAN_MS; t <= NOW; t += STEP_MS) {
      h = appendPeakAvgFrame(h, [(t / STEP_MS) % 2 === 0 ? 0.8 : 0.2, 0.1], t);
    }
    return h;
  }

  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      liveStateStatus: 'watching',
      liveChannels: [1, 2].map((i) => channel(i)),
      liveMeters: [0.2, 0.1],
      link: { status: 'online', metersDegraded: false },
    });
    useMixerStore.setState({ issues: [], view: 'all', inspected: 1, peakAvg: history() });
  });

  afterEach(() => {
    useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
  });

  it('flag off: no peak-to-average chrome and today\'s calm copy, even with history in the store', () => {
    const html = render();
    expect(html).not.toContain('id="mixer-peak-avg"');
    expect(html).not.toContain(PEAK_AVG_LABEL);
    useMixerStore.setState({ view: 'attention' });
    const calm = render();
    expect(calm).toContain('Over-compression: off until the GR meter scale is established');
    expect(calm).not.toContain('peak-to-average');
  });

  it('flag on: the inspector shows the labelled figure for the inspected channel, and GR stays unavailable on cards', () => {
    useSettingsStore.setState({ featureFlags: DYNAMICS_ON });
    const html = render();
    expect(html).toContain('id="mixer-peak-avg"');
    expect(html).toContain(PEAK_AVG_LABEL);
    expect(html).toMatch(/\d+ dB within a 3 s window/);
    useMixerStore.setState({ view: 'attention', issues: [clip(1, 3)] });
    const cards = render();
    expect(cards).toContain('GR unavailable');
    expect(cards).not.toContain('Over-compression');
  });

  it('flag on: unavailable while collecting history or while meters are degraded', () => {
    useSettingsStore.setState({ featureFlags: DYNAMICS_ON });
    useMixerStore.setState({ peakAvg: EMPTY_PEAK_AVG });
    expect(render()).toContain(PEAK_AVG_COLLECTING);
    useMixerStore.setState({ peakAvg: history() });
    useConsoleStore.setState({ link: { status: 'online', metersDegraded: true } });
    expect(render()).toMatch(/id="mixer-peak-avg"[\s\S]*Meters unavailable/);
  });

  it('flag on: the calm checks keep over-compression off and name the meter-based figure', () => {
    useSettingsStore.setState({ featureFlags: DYNAMICS_ON });
    useMixerStore.setState({ view: 'attention' });
    const html = render();
    expect(html).toContain('Over-compression: off until a desk capture proves the GR meter direction');
    expect(html).toContain('Input meter peak-to-average: shown per channel in the inspector, not gain reduction');
  });
});

describe('MixerPanel views', () => {
  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      identity: { ip: '10.0.0.5', model: 'X32', firmware: '4.0' },
      liveStateStatus: 'watching',
      liveChannels: [1, 2, 3].map((i) => channel(i)),
      liveMeters: [0.1, 0.1, 0.1],
      link: { status: 'online', metersDegraded: false },
    });
    useMixerStore.setState({ issues: [] });
  });

  it('shows the calm state, the board and the routing overview when no card is visible', () => {
    const html = render();
    expect(html).toContain('No urgent issues detected');
    expect(html).toContain('Clipping: watching 3 inputs on the console meters');
    expect(html).toContain('id="mixer-board"');
    expect(html).toContain('Board · 3 channels');
    expect(html).toContain('id="mixer-routing"');
    expect(html).not.toContain('id="mixer-cards"');
    expect(html).toContain('Connected: X32 · 3 ch');
  });

  it('does not show the calm banner while any card is visible', () => {
    useMixerStore.setState({ issues: [clip(1, 2)] });
    expect(render()).not.toContain('No urgent issues detected');
  });

  it('shows the Console view: bank bar, strips with the inspected channel selected, Main and the detail deck', () => {
    useMixerStore.setState({ view: 'console', inspected: 2, consoleBand: 3 });
    const html = render();
    expect(html).toContain('id="mixer-console"');
    expect(html).toContain('data-bank="inputs-1"');
    expect(html.match(/data-strip="ch-\d+"/g)).toHaveLength(3);
    expect(html).toMatch(/mxc-sel" data-strip="ch-2"/);
    expect(html).toContain('data-strip="main"');
    expect(html).toMatch(/id="mixer-console-detail"[^>]*data-channel="2"/);
    expect(html).toContain('mxc-band mxc-b3 mxc-band-sel');
    expect(html).not.toContain('id="mixer-board"');
  });

  it('the Console view logs an EQ band it cannot read once, with a reason code', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bands = [{ type: 'Odd', freq: '80', gain: 0, q: 1 }];
    useConsoleStore.setState({ liveStripDetail: [{ index: 2, preamp: null, gate: null, eq: { value: { on: true, bands }, readAt: NOW - 1000 }, sends: null }] });
    useMixerStore.setState({ view: 'console', inspected: 2 });
    render();
    render();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('console-surface:'));
    warn.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ch=2 band=1 code=unknown-type$/);
  });

  it('shows the All Channels board with the inspector', () => {
    useMixerStore.setState({ view: 'all' });
    const html = render();
    expect(html).toContain('All channels · 3');
    expect(html).toContain('id="mixer-inspector"');
  });

  it('shows the Buses view built from parsed sends and surfaces', () => {
    useConsoleStore.setState({
      liveSurfaces: {
        buses: [{ kind: 'bus', index: 1, name: { value: 'IEM1', readAt: NOW - 1000 }, mix: { value: { on: true, faderDb: -3 }, readAt: NOW - 1000 } }],
        main: { kind: 'main', index: null, name: null, mix: null },
      },
      liveStripDetail: [{ index: 2, preamp: null, gate: null, eq: null, sends: { value: [{ bus: 1, on: true, level: -6 }], readAt: NOW - 2000 } }],
    });
    useMixerStore.setState({ view: 'buses' });
    const html = render();
    expect(html).toContain('id="mixer-buses"');
    expect(html).toContain('IEM1');
    expect(html).toContain('02 Ch2');
    expect(html).toContain('Buses<span class="mx-seg-n">1</span>');
  });
});

describe('MixerPanel Sermon Quiet and room ring', () => {
  const ROOM_CURVE = { freqs: [20, 2000, 20000], db: [-40, -30, -50] };
  const RING_ISSUE: MixerIssue = { key: 'feedback-risk:room', kind: 'feedback-risk', channel: null, severity: 'issue', magnitude: 12, activeSince: NOW - 8000, diagnosis: 'Room ring near 2.5 kHz' };

  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      identity: { ip: '10.0.0.5', model: 'X32', firmware: '4.0' },
      liveStateStatus: 'watching',
      liveChannels: [1, 5].map((i) => channel(i, i === 5 ? 'Pastor HH' : 'Lead Vox')),
      liveMeters: [0.1, 0.1],
      link: { status: 'online', metersDegraded: false },
    });
  });

  it('with the watch live: gold banner, only the room feedback card, watched mic in gold, others dimmed, rail held line', () => {
    useMixerStore.setState({
      sermonQuiet: true,
      watched: 5,
      roomCurve: ROOM_CURVE,
      ring: { freq: 2500, prominence: 12, since: NOW - 8000 },
      issues: [RING_ISSUE, clip(1, 3), clip(5, 2)],
    });
    const html = render();
    expect(html).toContain('Sermon Quiet active — feedback watch only');
    expect(html).toContain('Watching 05 Pastor HH');
    expect(html).toContain('2 alerts held for later');
    expect(html).toContain('data-card-key="feedback-risk:room"');
    expect(html).not.toContain('data-card-key="clipping:1"');
    expect(html).toContain('Room ring near 2.5 kHz');
    expect(html).toContain('Open channels (candidates, not confirmed): 05 Pastor HH, 01 Lead Vox');
    expect(html).toContain('mx-tile-watch');
    expect(html).toContain('mx-tile-dim');
    expect(html).toContain('Only feedback risk will interrupt · 2 held');
    expect(html).toContain('Sermon Quiet · Feedback only');
    expect(html).not.toMatch(/margin/i);
  });

  it('with no room spectrum: the banner says the feedback watch is unavailable', () => {
    useMixerStore.setState({ sermonQuiet: true, issues: [clip(1, 3)] });
    const html = render();
    expect(html).toContain('Sermon Quiet active — feedback watch unavailable — room mic is not listening');
    expect(html).not.toContain('id="mixer-cards"');
    expect(html).toContain('room mic not listening');
  });

  it('outside Sermon Quiet the room ring shows as a normal card and marks the inspector RTA', () => {
    useMixerStore.setState({ roomCurve: ROOM_CURVE, ring: { freq: 2500, prominence: 12, since: NOW - 8000 }, issues: [RING_ISSUE, clip(1, 3)], inspected: 1 });
    const html = render();
    expect(html).toContain('data-card-key="feedback-risk:room"');
    expect(html).toContain('Ring near 2.5 kHz');
    expect(html).toContain('Room ring near 2.5 kHz: bring down the open mic');
  });
});

describe('MixerPanel degraded link', () => {
  beforeEach(() => {
    useConsoleStore.setState({
      selectedIp: '10.0.0.5',
      identity: { ip: '10.0.0.5', model: 'X32', firmware: '4.0' },
      liveStateStatus: 'watching',
      liveChannels: [1, 2].map((i) => channel(i)),
      liveMeters: [0.1, 0.1],
      link: { status: 'online', metersDegraded: false },
    });
  });

  it('offline: red chip, Reconnect, frozen cards, disabled moves, and an explanatory notice', () => {
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false } });
    useMixerStore.setState({ frozenIssues: [clip(2, 3)], frozenAt: NOW - 30_000 });
    const html = render();
    expect(html).toContain('mx-conn mx-conn-offline');
    expect(html).toContain('Offline: X32');
    expect(html).toContain('id="mixer-reconnect"');
    expect(html).toContain('Cards are frozen for 0:30 and moves are disabled');
    expect(html).toContain('Reading: X32 offline');
    expect(html).toContain('data-card-key="clipping:2"');
    expect(html).toContain('mx-card-dismiss" disabled=""');
  });

  it('offline: the inspector Comp row shows the last read age instead of live, and the rail lists no input meters', () => {
    useConsoleStore.setState({ link: { status: 'offline', metersDegraded: false }, liveChannelsReadAt: NOW - 42_000 });
    useMixerStore.setState({ frozenIssues: [clip(2, 3)], frozenAt: NOW - 30_000 });
    const html = render();
    expect(html).toMatch(/<span class="mx-step-nm">Comp<\/span><span class="mx-step-vv" title="4.0:1 · thr -20.0 dB">4.0:1 · thr -20.0 dB<\/span><span class="mx-step-age">read 42 s ago<\/span>/);
    expect(html).not.toContain('<span class="mx-step-age">live</span>');
    expect(html).toContain('Reading: X32 offline · room mic not listening');
    expect(html).not.toContain('input meters');
  });

  it('online: the inspector Comp row reads live from the 1 Hz fast tier', () => {
    useConsoleStore.setState({ liveChannelsReadAt: NOW - 1000 });
    useMixerStore.setState({ issues: [clip(2, 3)] });
    expect(render()).toContain('<span class="mx-step-age">live</span>');
  });

  it('recovers: back online, the notice and Reconnect go away', () => {
    useMixerStore.setState({ issues: [clip(1, 3)] });
    const html = render();
    expect(html).not.toContain('id="mixer-link-notice"');
    expect(html).not.toContain('id="mixer-reconnect"');
    expect(html).toContain('Connected: X32 · 2 ch');
  });

  it('meters degraded: Meters unavailable, meter checks paused, /node data still shown', () => {
    useConsoleStore.setState({ link: { status: 'online', metersDegraded: true } });
    useMixerStore.setState({ issues: [] });
    const html = render();
    expect(html).toContain('Meters unavailable. Meter checks are paused; channel state is still being read from the console.');
    expect(html).toContain('Clipping: paused while console meters are unavailable');
    expect(html).toContain('Connected: X32 · 2 ch');
    expect(html).toContain('Reading: X32 channel poll · input meters unavailable');
  });

  it('not watching: offers Start watching instead of a picker', () => {
    useConsoleStore.setState({ liveStateStatus: 'idle', link: { status: 'unknown', metersDegraded: false } });
    const html = render();
    expect(html).toContain('Not watching: X32');
    expect(html).toContain('id="mixer-start-watching"');
  });
});
