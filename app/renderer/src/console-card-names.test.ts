// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { ConsoleCardChannelDto } from '../../electron/ipc/api';
import {
  consoleNameForChannels,
  consoleNameForStrip,
  consoleNameFills,
  isConsoleCardDevice,
  consoleNameMarkTitle,
  armedLabelWithConsoleName,
  consoleNamingView,
  cardMapToLoad,
  nameFromConsole,
  consoleNameForDevice,
} from './console-card-names';

function entry(cardChannel: number, label: string, kind: ConsoleCardChannelDto['kind'] = 'channel', resolution: ConsoleCardChannelDto['resolution'] = 'routed'): ConsoleCardChannelDto {
  return { cardChannel, label, kind, resolution };
}

// Card 1-30 = strips, 31/32 = Main L/R (the owner's layout, #1942).
const MAP: ConsoleCardChannelDto[] = [
  ...Array.from({ length: 30 }, (_, i) => entry(i + 1, `Strip ${i + 1}`)),
  entry(31, 'Main L', 'main-l'),
  entry(32, 'Main R', 'main-r'),
];

describe('consoleNameForChannels', () => {
  it('names a mono device channel (0-based) from its card channel', () => {
    expect(consoleNameForChannels(MAP, [0])).toEqual({ label: 'Strip 1', resolution: 'routed' });
  });

  it('labels a Main L/R pair as one stereo label', () => {
    expect(consoleNameForChannels(MAP, [30, 31])).toEqual({ label: 'Main L/R', resolution: 'routed' });
  });

  it('joins two different labels and keeps one shared label once', () => {
    expect(consoleNameForChannels(MAP, [2, 3])?.label).toBe('Strip 3 / Strip 4');
    expect(consoleNameForChannels([entry(1, 'Keys'), entry(2, 'Keys')], [0, 1])?.label).toBe('Keys');
  });

  it('is assumed when either side is assumed', () => {
    const map = [entry(1, 'A'), entry(2, 'B', 'channel', 'assumed')];
    expect(consoleNameForChannels(map, [0, 1])?.resolution).toBe('assumed');
  });

  it('returns null with no map, no channels, or a channel past the card', () => {
    expect(consoleNameForChannels(null, [0])).toBeNull();
    expect(consoleNameForChannels(MAP, [])).toBeNull();
    expect(consoleNameForChannels(MAP, [40])).toBeNull();
    expect(consoleNameForChannels(MAP, [0, 40])).toBeNull();
  });

  it('gives no name for an Off card channel', () => {
    expect(consoleNameForChannels([entry(1, 'Off', 'off')], [0])).toBeNull();
  });
});

describe('consoleNameForStrip', () => {
  it('reads a mono strip from a and a stereo strip from a+b', () => {
    expect(consoleNameForStrip(MAP, { kind: 'mono', a: 4, b: 5 })?.label).toBe('Strip 5');
    expect(consoleNameForStrip(MAP, { kind: 'stereo', a: 30, b: 31 })?.label).toBe('Main L/R');
  });
});

describe('consoleNameFills', () => {
  const strips = [
    { kind: 'mono' as const, a: 0, b: 1 },
    { kind: 'mono' as const, a: 1, b: 2, label: 'Pastor (hand typed)' },
    { kind: 'stereo' as const, a: 30, b: 31, label: '' },
    { kind: 'mono' as const, a: 45, b: 46 },
  ];

  it('fills only blank labels by default, never a hand-edited one', () => {
    expect(consoleNameFills(strips, MAP, { onlyBlank: true })).toEqual([
      { index: 0, label: 'Strip 1', resolution: 'routed' },
      { index: 2, label: 'Main L/R', resolution: 'routed' },
    ]);
  });

  it('fills every strip it can name when asked explicitly', () => {
    expect(consoleNameFills(strips, MAP, { onlyBlank: false }).map((f) => f.index)).toEqual([0, 1, 2]);
  });

  it('refreshes a label it named itself, even when not blank', () => {
    const named = [{ kind: 'mono' as const, a: 0, b: 1, label: 'Old', labelFrom: 'console-routed' as const }];
    expect(consoleNameFills(named, MAP, { onlyBlank: true })).toEqual([{ index: 0, label: 'Strip 1', resolution: 'routed' }]);
  });

  it('skips a strip whose console name already matches', () => {
    const named = [{ kind: 'mono' as const, a: 0, b: 1, label: 'Strip 1', labelFrom: 'console-routed' as const }];
    expect(consoleNameFills(named, MAP, { onlyBlank: true })).toEqual([]);
  });
});

describe('isConsoleCardDevice', () => {
  it.each(['X32 USB', 'X-USB', 'M32R', 'Midas M32 Live', 'DN32-LIVE', 'X-LIVE'])('accepts %s', (name) => {
    expect(isConsoleCardDevice(name)).toBe(true);
  });
  it.each(['MacBook Pro Microphone', 'Focusrite Scarlett 18i20', ''])('rejects %s', (name) => {
    expect(isConsoleCardDevice(name)).toBe(false);
  });
});

describe('consoleNameMarkTitle', () => {
  it('says how the name was found', () => {
    expect(consoleNameMarkTitle('routed')).toMatch(/console's routing/);
    expect(consoleNameMarkTitle('assumed')).toMatch(/assumed/i);
  });
});

describe('armedLabelWithConsoleName', () => {
  it('prefixes the console name to the device label', () => {
    expect(armedLabelWithConsoleName('X32 USB Ch 31–32', { label: 'Main L/R', resolution: 'routed' })).toBe('Main L/R (X32 USB Ch 31–32)');
  });
  it('keeps the device label when there is no console name', () => {
    expect(armedLabelWithConsoleName('X32 USB Ch 3', null)).toBe('X32 USB Ch 3');
  });
});

describe('consoleNamingView / cardMapToLoad', () => {
  const connected = { selectedIp: '10.0.0.5', identityStatus: 'loaded' as const };
  const idleMap = { ip: null, status: 'idle' as const, error: null };

  it('offers nothing until a console is selected and answered', () => {
    expect(consoleNamingView({ selectedIp: null, identityStatus: 'idle' }, idleMap)).toBeNull();
    expect(consoleNamingView({ selectedIp: '10.0.0.5', identityStatus: 'loading' }, idleMap)).toBeNull();
    expect(cardMapToLoad({ selectedIp: '10.0.0.5', identityStatus: 'error' }, idleMap)).toBeNull();
  });

  it('reflects the map read for the connected console only', () => {
    expect(consoleNamingView(connected, idleMap)).toEqual({ status: 'idle', error: null });
    expect(consoleNamingView(connected, { ip: '10.0.0.5', status: 'error', error: 'x' })).toEqual({ status: 'error', error: 'x' });
    expect(consoleNamingView(connected, { ip: '10.0.0.9', status: 'ready', error: null })).toEqual({ status: 'idle', error: null });
  });

  it('loads the map once per connected console, never re-reading after a result', () => {
    expect(cardMapToLoad(connected, idleMap)).toBe('10.0.0.5');
    expect(cardMapToLoad(connected, { ip: '10.0.0.9', status: 'ready', error: null })).toBe('10.0.0.5');
    expect(cardMapToLoad(connected, { ip: '10.0.0.5', status: 'error', error: 'x' })).toBeNull();
  });
});

describe('nameFromConsole', () => {
  it('re-reads the routing, then applies every name it can (explicit action)', async () => {
    const calls: string[] = [];
    const applied = await nameFromConsole({
      selectedIp: () => '10.0.0.5',
      load: async (ip) => { calls.push(`load ${ip}`); },
      channels: () => MAP,
      apply: (map, opts) => { calls.push(`apply ${map.length} ${opts.onlyBlank}`); return 3; },
    });
    expect(applied).toBe(3);
    expect(calls).toEqual(['load 10.0.0.5', 'apply 32 false']);
  });

  it('does nothing without a console, and applies nothing when the read failed', async () => {
    const apply = vi.fn(() => 0);
    expect(await nameFromConsole({ selectedIp: () => null, load: vi.fn(), channels: () => MAP, apply })).toBe(0);
    expect(await nameFromConsole({ selectedIp: () => '10.0.0.5', load: async () => {}, channels: () => null, apply })).toBe(0);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('consoleNameForDevice', () => {
  it("names a channel token on the console's own card", () => {
    expect(consoleNameForDevice(MAP, 'X32 USB', '30-31')).toEqual({ label: 'Main L/R', resolution: 'routed' });
    expect(consoleNameForDevice(MAP, 'X32 USB', '2')?.label).toBe('Strip 3');
  });
  it('never names another interface', () => {
    expect(consoleNameForDevice(MAP, 'Focusrite Scarlett 18i20', '0')).toBeNull();
  });
});
