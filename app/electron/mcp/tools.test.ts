// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { AnalysisSummary, ConsoleChannelStateDto } from '../ipc/api';
import { emptyStripDetail } from '../ipc/console-strip-detail';
import {
  BAD_IP_ERROR, CONSENT_NEEDED_ERROR, createMcpToolset, DEFAULT_SCORE_LIMIT, MCP_TOOLS, NO_CONSOLE_ERROR, NO_SCORES_ERROR, toToolJson, type McpToolDeps,
} from './tools';

const IP = '192.168.1.50';
const SCORE: AnalysisSummary = {
  date: '2026-12-20T16:00:00Z', sourceFilename: 'sunday.wav', gradeLetter: 'B', score: 84, recordingType: 'full-mix', topFixes: ['Lower the low mids'],
};
const CHANNEL: ConsoleChannelStateDto = {
  index: 3, name: 'Pastor', faderDb: -Infinity, on: true, color: { base: 'red', inverted: false }, icon: 1,
  dynamics: { on: true, mode: 'COMP', thr: -20, ratio: 3, knee: 1, mgain: 0 },
};

function setup(over: Partial<McpToolDeps> = {}) {
  const deps = {
    getSettings: vi.fn(() => ({ consoleNetworkConsentGranted: true })),
    listScores: vi.fn(async () => [SCORE]),
    findConsoles: vi.fn(async () => [{ ip: IP, name: 'FOH', model: 'M32', firmware: '4.0' }]),
    isLocalConsoleIp: (ip: unknown): ip is string => ip === IP,
    readChannels: vi.fn(async () => [CHANNEL]),
    readChannel: vi.fn(async () => ({ state: CHANNEL, detail: { ...emptyStripDetail(3), gate: { value: { on: true }, readAt: 1 } } })),
    log: vi.fn(),
    ...over,
  } as unknown as McpToolDeps & Record<string, ReturnType<typeof vi.fn>>;
  const toolset = createMcpToolset(deps);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError } = await toolset.call(name, args);
    return isError ? { error: content[0].text } : JSON.parse(content[0].text);
  };
  return { deps, call };
}

describe('MCP tools', () => {
  it('offers exactly these tools, all marked read-only', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual(['get_latest_score', 'list_scores', 'find_consoles', 'list_channels', 'get_channel']);
    expect(MCP_TOOLS.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it('reads the latest score without console consent', async () => {
    const { deps, call } = setup({ getSettings: () => ({ consoleNetworkConsentGranted: false }) });
    expect(await call('get_latest_score')).toEqual(SCORE);
    expect(deps.listScores).toHaveBeenCalledWith(1);
  });

  it('says what to do when there is no score', async () => {
    expect(await setup({ listScores: async () => [] }).call('get_latest_score')).toEqual({ error: NO_SCORES_ERROR });
  });

  it('lists scores with a bounded limit', async () => {
    const { deps, call } = setup();
    expect(await call('list_scores')).toEqual({ scores: [SCORE] });
    expect(deps.listScores).toHaveBeenLastCalledWith(DEFAULT_SCORE_LIMIT);
    for (const limit of [0, 51, 2.5, '3']) expect((await call('list_scores', { limit })).error).toMatch(/"limit" must be a whole number from 1 to 50/);
    expect(deps.listScores).toHaveBeenCalledTimes(1);
  });

  it.each(['find_consoles', 'list_channels', 'get_channel'])('%s sends nothing to the network without consent', async (name) => {
    const { deps, call } = setup({ getSettings: () => ({ consoleNetworkConsentGranted: false }) });
    expect(await call(name, { ...(name === 'get_channel' ? { channel: 1 } : {}) })).toEqual({ error: CONSENT_NEEDED_ERROR });
    expect(deps.findConsoles).not.toHaveBeenCalled();
    expect(deps.readChannels).not.toHaveBeenCalled();
    expect(deps.readChannel).not.toHaveBeenCalled();
  });

  it('finds the console once, then remembers it, and shows a closed fader as -inf', async () => {
    const { deps, call } = setup();
    expect(await call('list_channels')).toEqual({ ip: IP, channels: [{ channel: 3, name: 'Pastor', on: true, faderDb: '-inf', compressor: CHANNEL.dynamics }] });
    await call('list_channels');
    expect(deps.findConsoles).toHaveBeenCalledTimes(1);
  });

  it('looks for the console again after a failed read', async () => {
    const { deps, call } = setup();
    await call('list_channels');
    deps.readChannels.mockRejectedValueOnce(new Error('Console did not answer.'));
    expect(await call('list_channels')).toEqual({ error: 'Console did not answer.' });
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('list_channels failed'));
    await call('list_channels');
    expect(deps.findConsoles).toHaveBeenCalledTimes(2);
  });

  it('explains no console, several consoles and an address outside the local network', async () => {
    expect(await setup({ findConsoles: async () => [] }).call('list_channels')).toEqual({ error: NO_CONSOLE_ERROR });
    const two = [{ ip: IP, name: 'A', model: 'M32', firmware: '4' }, { ip: '192.168.1.51', name: 'B', model: 'X32', firmware: '4' }];
    expect((await setup({ findConsoles: async () => two }).call('list_channels')).error).toContain('M32 at 192.168.1.50, X32 at 192.168.1.51');
    const { deps, call } = setup();
    expect(await call('list_channels', { ip: '8.8.8.8' })).toEqual({ error: BAD_IP_ERROR });
    expect(deps.readChannels).not.toHaveBeenCalled();
  });

  it('reads one channel at a given address; unanswered sections are null', async () => {
    const { deps, call } = setup();
    expect(await call('get_channel', { channel: 3, ip: IP })).toMatchObject({ ip: IP, channel: 3, name: 'Pastor', gate: { on: true }, preamp: null, eq: null, busSends: null });
    expect(deps.readChannel).toHaveBeenCalledWith(IP, 3);
    expect(deps.findConsoles).not.toHaveBeenCalled();
    expect((await call('get_channel', { channel: 33 })).error).toMatch(/from 1 to 32/);
  });

  it('sends one console read at a time', async () => {
    let active = 0;
    let most = 0;
    const readChannels = async () => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 1));
      active -= 1;
      return [CHANNEL];
    };
    const { call } = setup({ readChannels });
    await Promise.all([call('list_channels'), call('list_channels'), call('list_channels')]);
    expect(most).toBe(1);
  });

  it('reports an unknown tool and a failure that is not an Error', async () => {
    expect((await setup().call('nope')).error).toMatch(/Unknown tool/);
    expect(await setup({ findConsoles: () => Promise.reject('no socket') }).call('find_consoles')).toEqual({ error: 'no socket' });
  });

  it('lists found consoles, and keeps other values as they are', async () => {
    expect((await setup().call('find_consoles')).consoles).toHaveLength(1);
    expect(toToolJson({ a: null, b: 0 })).toBe('{"a":null,"b":0}');
  });
});
