// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  deviceIndexForName,
  measurementDeviceArg,
  secondaryDeviceLabel,
  SYSTEM_DEFAULT_INPUT_LABEL,
  applyStartResult,
  applyStreamEnded,
  reconnectDecision,
  secondaryDeviceOptionsHTML,
  secondaryStatusHTML,
  alignmentWarningHTML,
  roomFeed,
  roomPaneOverride,
  measurementBadgeView,
  meterIntervalLabel,
  windowSecsLabel,
  captureOptsFromCadence,
  deviceInputCount,
  type SecondaryMeasurementState,
} from './measurement-device-state';
import type { LiveDevice, LiveEvent, StripConfig, ChannelWindowData } from './live-capture-panel';

function dev(index: number, name: string, channels = 2): LiveDevice {
  return { index, name, channels, default_sr: 48000 };
}

const DEVICES: LiveDevice[] = [dev(0, 'Built-in Microphone'), dev(2, 'USB Measurement Mic')];

function state(over: Partial<SecondaryMeasurementState> = {}): SecondaryMeasurementState {
  return { status: 'off', deviceName: '', ...over };
}

describe('deviceIndexForName', () => {
  it('resolves a present device name to its index string', () => {
    expect(deviceIndexForName(DEVICES, 'USB Measurement Mic')).toBe('2');
  });

  it('returns null for an absent device (no fallback)', () => {
    expect(deviceIndexForName(DEVICES, 'Ghost Interface')).toBeNull();
  });

  it('returns null for an empty preferred name', () => {
    expect(deviceIndexForName(DEVICES, '')).toBeNull();
  });
});

// #1646: Analyze listens on the system default input when no room mic has
// ever been chosen — stream.py's empty-device default — never Settings.
describe('measurementDeviceArg (#1646)', () => {
  it('resolves a present device name to its index string', () => {
    expect(measurementDeviceArg(DEVICES, 'USB Measurement Mic')).toBe('2');
  });

  it('resolves an empty name to the empty system-default-input device arg', () => {
    expect(measurementDeviceArg(DEVICES, '')).toBe('');
  });

  it('resolves an empty name to the system default even with no enumerated devices', () => {
    expect(measurementDeviceArg([], '')).toBe('');
  });

  it('returns null for a named device that is absent (still no fallback, ADR 0003)', () => {
    expect(measurementDeviceArg(DEVICES, 'Ghost Interface')).toBeNull();
  });
});

describe('secondaryDeviceLabel (#1646)', () => {
  it('is the device name when one is configured', () => {
    expect(secondaryDeviceLabel('USB Mic')).toBe('USB Mic');
  });

  it('names the system default input when none is configured', () => {
    expect(secondaryDeviceLabel('')).toBe(SYSTEM_DEFAULT_INPUT_LABEL);
    expect(SYSTEM_DEFAULT_INPUT_LABEL).toBe('System default input');
  });

  it('names the opened device after the system default input when stream.py reported it', () => {
    expect(secondaryDeviceLabel('', 'MacBook Pro Microphone')).toBe('System default input (MacBook Pro Microphone)');
  });

  it('keeps the plain system default label when no opened device was reported', () => {
    expect(secondaryDeviceLabel('', undefined)).toBe('System default input');
  });

  it('keeps the plain system default label when the reported name is empty', () => {
    expect(secondaryDeviceLabel('', '')).toBe('System default input');
  });

  it('keeps a configured device name as-is even when an opened name is reported', () => {
    expect(secondaryDeviceLabel('USB Mic', 'USB Mic (2)')).toBe('USB Mic');
  });
});

describe('applyStartResult', () => {
  it('moves to active on success, preserving the device name', () => {
    const next = applyStartResult(state({ status: 'starting', deviceName: 'USB Measurement Mic' }), {
      success: true,
    });
    expect(next).toEqual({ status: 'active', deviceName: 'USB Measurement Mic' });
  });

  it('keeps an opened device name that arrived before the start result', () => {
    const next = applyStartResult(
      state({ status: 'starting', deviceName: '', openedDeviceName: 'MacBook Pro Microphone' }),
      { success: true },
    );
    expect(next).toEqual({ status: 'active', deviceName: '', openedDeviceName: 'MacBook Pro Microphone' });
  });

  it('moves to blocked with the micAccess when the grant is missing', () => {
    const next = applyStartResult(state({ status: 'starting', deviceName: 'USB Measurement Mic' }), {
      success: false,
      micAccess: 'denied',
      error: 'Microphone access is not granted.',
    });
    expect(next).toEqual({ status: 'blocked', deviceName: 'USB Measurement Mic', micAccess: 'denied' });
  });

  it('moves to disconnected with the error text on any other failure', () => {
    const next = applyStartResult(state({ status: 'starting', deviceName: 'USB Measurement Mic' }), {
      success: false,
      error: 'stream.py exited with code 1',
    });
    expect(next).toEqual({
      status: 'disconnected',
      deviceName: 'USB Measurement Mic',
      error: 'stream.py exited with code 1',
    });
  });
});

describe('applyStreamEnded', () => {
  it('an expected stop moves to off', () => {
    expect(applyStreamEnded(state({ status: 'active', deviceName: 'Mic' }), true)).toEqual({
      status: 'off',
      deviceName: 'Mic',
    });
  });

  it('an unexpected end while active moves to disconnected', () => {
    expect(applyStreamEnded(state({ status: 'active', deviceName: 'Mic' }), false)).toEqual({
      status: 'disconnected',
      deviceName: 'Mic',
    });
  });

  it('an unexpected end while starting moves to disconnected', () => {
    expect(applyStreamEnded(state({ status: 'starting', deviceName: 'Mic' }), false)).toEqual({
      status: 'disconnected',
      deviceName: 'Mic',
    });
  });

  it('leaves an already-off/blocked state unchanged on an unexpected end', () => {
    const blocked = state({ status: 'blocked', deviceName: 'Mic', micAccess: 'denied' });
    expect(applyStreamEnded(blocked, false)).toBe(blocked);
  });
});

describe('reconnectDecision', () => {
  it('restarts and moves to starting when the remembered device reappears', () => {
    const result = reconnectDecision(
      state({ status: 'disconnected', deviceName: 'USB Measurement Mic' }),
      DEVICES,
    );
    expect(result).toEqual({
      state: { status: 'starting', deviceName: 'USB Measurement Mic' },
      shouldRestart: true,
    });
  });

  it('does not restart while the device is still absent', () => {
    const s = state({ status: 'disconnected', deviceName: 'USB Measurement Mic' });
    const result = reconnectDecision(s, [dev(0, 'Built-in Microphone')]);
    expect(result).toEqual({ state: s, shouldRestart: false });
  });

  it('does not act when not disconnected', () => {
    const s = state({ status: 'active', deviceName: 'USB Measurement Mic' });
    expect(reconnectDecision(s, DEVICES)).toEqual({ state: s, shouldRestart: false });
  });

  it('does not act when no device is remembered', () => {
    const s = state({ status: 'disconnected', deviceName: '' });
    expect(reconnectDecision(s, DEVICES)).toEqual({ state: s, shouldRestart: false });
  });
});

describe('secondaryDeviceOptionsHTML', () => {
  it('emits a None sentinel plus one option per device', () => {
    const html = secondaryDeviceOptionsHTML(DEVICES, '');
    expect(html).toContain('<option value="" selected>None (use board channel)</option>');
    expect(html).toContain('<option value="0">Built-in Microphone</option>');
    expect(html).toContain('<option value="2">USB Measurement Mic</option>');
  });

  it('marks the preferred device selected by name', () => {
    const html = secondaryDeviceOptionsHTML(DEVICES, 'USB Measurement Mic');
    expect(html).toContain('<option value="2" selected>USB Measurement Mic</option>');
    expect(html).not.toContain('value=""  selected');
    expect(html).toContain('<option value="">None (use board channel)</option>');
  });

  it('escapes device names', () => {
    const html = secondaryDeviceOptionsHTML([dev(1, '<Evil> & "Mic"')], '');
    expect(html).toContain('&lt;Evil&gt; &amp; &quot;Mic&quot;');
    expect(html).not.toContain('<Evil>');
  });
});

describe('secondaryStatusHTML', () => {
  it('blocked names the System Settings fix', () => {
    const html = secondaryStatusHTML(state({ status: 'blocked', deviceName: 'Mic', micAccess: 'denied' }));
    expect(html).toContain('System Settings');
    expect(html).toContain('Microphone');
  });

  it('disconnected names the device and tells the user to reconnect', () => {
    const html = secondaryStatusHTML(state({ status: 'disconnected', deviceName: 'USB Mic' }));
    expect(html).toContain('USB Mic');
    expect(html).toContain('reconnect the device to resume');
  });

  it('active names the room device', () => {
    expect(secondaryStatusHTML(state({ status: 'active', deviceName: 'USB Mic' }))).toContain(
      'Measuring room via ‘USB Mic’',
    );
  });

  it('active with no configured device names the system default input (#1646)', () => {
    expect(secondaryStatusHTML(state({ status: 'active', deviceName: '' }))).toContain(
      'Measuring room via ‘System default input’',
    );
  });

  it('active on the system default names the opened device, escaped', () => {
    const html = secondaryStatusHTML(state({ status: 'active', deviceName: '', openedDeviceName: '<b>Mic</b>' }));
    expect(html).toContain('Measuring room via ‘System default input (&lt;b&gt;Mic&lt;/b&gt;)’');
    expect(html).not.toContain('<b>');
  });

  it('escapes the device name in status text', () => {
    const html = secondaryStatusHTML(state({ status: 'active', deviceName: '<x>' }));
    expect(html).toContain('&lt;x&gt;');
  });

  it('returns an empty line when off', () => {
    expect(secondaryStatusHTML(state({ status: 'off', deviceName: '' }))).toBe('');
  });

  it('returns a neutral starting line', () => {
    expect(secondaryStatusHTML(state({ status: 'starting', deviceName: 'Mic' }))).toContain('Starting');
  });
});

describe('alignmentWarningHTML', () => {
  it('warns about time alignment and points at the Aggregate Device', () => {
    const html = alignmentWarningHTML();
    expect(html).toContain('not be time-aligned');
    expect(html).toContain('Aggregate Device');
    expect(html).toContain('Audio MIDI Setup');
  });
});

describe('roomFeed', () => {
  const board: LiveEvent[] = [{ window: 1 } as unknown as LiveEvent];
  const secondary: LiveEvent[] = [{ window: 9 } as unknown as LiveEvent];
  const config: StripConfig[] = [
    { kind: 'mono', a: 0, b: 0, label: 'Kick' },
    { kind: 'mono', a: 1, b: 1, label: 'Vox' },
  ];

  it('returns the board feed when the secondary source is inactive', () => {
    const feed = roomFeed(false, secondary, 'USB Mic', board, 1, config);
    expect(feed.windows).toBe(board);
    expect(feed.source).toBe(1);
    expect(feed.config).toBe(config);
    expect(feed.badge).toContain('Measuring:');
  });

  it('switches to the secondary channel-0 mono feed when active', () => {
    const feed = roomFeed(true, secondary, 'USB Mic', board, 1, config);
    expect(feed.windows).toBe(secondary);
    expect(feed.source).toBe(0);
    expect(feed.config).toEqual([{ kind: 'mono', a: 0, b: 0 }]);
    expect(feed.badge).toBe('Measuring: USB Mic (secondary — not time-aligned)');
  });
});

describe('measurementBadgeView (TD-001 slice 6h, #711)', () => {
  const config: StripConfig[] = [
    { kind: 'mono', a: 0, b: 0, label: 'Kick' },
    { kind: 'mono', a: 1, b: 1, label: 'Vox' },
  ];
  const secondaryWindows: LiveEvent[] = [{ window: 1 } as unknown as LiveEvent];

  it('is empty while idle (nothing capturing)', () => {
    expect(measurementBadgeView({
      isCapturing: false, secondaryStatus: 'off', secondaryWindows: [], secondaryDeviceName: '',
      measurementSource: null, channelConfig: config,
    })).toBe('');
  });

  it('names the measurement-source strip while capturing', () => {
    expect(measurementBadgeView({
      isCapturing: true, secondaryStatus: 'off', secondaryWindows: [], secondaryDeviceName: '',
      measurementSource: 1, channelConfig: config,
    })).toBe('Measuring: Vox');
  });

  it('flags the secondary device when the secondary source is active with windows', () => {
    expect(measurementBadgeView({
      isCapturing: true, secondaryStatus: 'active', secondaryWindows, secondaryDeviceName: 'USB Mic',
      measurementSource: 1, channelConfig: config,
    })).toBe('Measuring: USB Mic (secondary — not time-aligned)');
  });

  it('stays on the board strip when the secondary source is active but has no windows yet', () => {
    expect(measurementBadgeView({
      isCapturing: true, secondaryStatus: 'active', secondaryWindows: [], secondaryDeviceName: 'USB Mic',
      measurementSource: 0, channelConfig: config,
    })).toBe('Measuring: Kick');
  });
});

describe('roomPaneOverride (#460 EQ-pane visual swap)', () => {
  function ch(rms: number): ChannelWindowData {
    return {
      index: 0, name: 'Room', kind: 'mono', rms, peak: rms + 6, clipping: false,
      centroid: 900, rolloff: 8000,
      bands: { sub_bass: -44, bass: -36, low_mid: -30, mid: -26, high_mid: -34, presence: -46, brilliance: -62 },
    };
  }
  const windowTick = { window: 1, ts: 1, channels: [ch(-40)], masking: [] } as unknown as LiveEvent;

  it('returns null while the secondary source is inactive (board pane byte-identical)', () => {
    expect(roomPaneOverride(false, [windowTick], [ch(-20)], 'USB Mic')).toBeNull();
  });

  it('serves the latest meter-tick channel 0 with the device-name label when active', () => {
    const meter = [ch(-20)];
    expect(roomPaneOverride(true, [windowTick], meter, 'USB Mic')).toEqual({
      ch: meter[0],
      label: 'USB Mic',
    });
  });

  it('falls back to the last window tick before the first meter tick lands', () => {
    const override = roomPaneOverride(true, [windowTick], null, 'USB Mic');
    expect(override?.ch).toBe((windowTick as { channels: ChannelWindowData[] }).channels[0]);
    expect(override?.label).toBe('USB Mic');
  });

  it('labels the system default input when no device is configured (#1646)', () => {
    expect(roomPaneOverride(true, [windowTick], [ch(-20)], '')?.label).toBe('System default input');
  });

  it('names the opened device on the system default input label', () => {
    expect(roomPaneOverride(true, [windowTick], [ch(-20)], '', 'MacBook Pro Microphone')?.label)
      .toBe('System default input (MacBook Pro Microphone)');
  });

  it('returns null when active but no reading exists yet (defensive)', () => {
    expect(roomPaneOverride(true, [], null, 'USB Mic')).toBeNull();
  });
});

describe('meterIntervalLabel (#725)', () => {
  it('formats the ms + derived rate', () => {
    expect(meterIntervalLabel(100)).toBe('100 ms · 10/s');
    expect(meterIntervalLabel(200)).toBe('200 ms · 5/s');
  });
});

describe('windowSecsLabel (#725)', () => {
  it('formats seconds to one decimal place', () => {
    expect(windowSecsLabel(3)).toBe('3.0s');
    expect(windowSecsLabel(5.5)).toBe('5.5s');
  });
});

describe('captureOptsFromCadence (#725)', () => {
  it('converts the meter-interval ms to intervalSecs, passing windowSecs through', () => {
    expect(captureOptsFromCadence(5, 200)).toEqual({ windowSecs: 5, intervalSecs: 0.2 });
  });

  it('includes channel when given (#1524)', () => {
    expect(captureOptsFromCadence(5, 200, 3)).toEqual({ windowSecs: 5, intervalSecs: 0.2, channel: 3 });
  });

  it('has no channel key when omitted (#1524)', () => {
    const opts = captureOptsFromCadence(5, 200);
    expect(opts).not.toHaveProperty('channel');
  });
});

describe('deviceInputCount (#1524)', () => {
  it('returns the matching device\'s channel count', () => {
    expect(deviceInputCount(DEVICES, 'USB Measurement Mic')).toBe(2);
  });

  it('returns 1 for an unknown device name', () => {
    expect(deviceInputCount(DEVICES, 'Ghost Interface')).toBe(1);
  });

  it('returns 1 for an empty device name', () => {
    expect(deviceInputCount(DEVICES, '')).toBe(1);
  });

  it('returns 1 when the matching device reports 0 channels', () => {
    expect(deviceInputCount([dev(0, 'Silent Device', 0)], 'Silent Device')).toBe(1);
  });
});
