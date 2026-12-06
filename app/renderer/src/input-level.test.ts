// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import {
  inputLevelTarget,
  roomPeakDb,
  createInputLevelController,
  latestOnly,
  type InputLevelControllerDeps,
} from './input-level';
import { SYSTEM_DEFAULT_INPUT_LABEL } from './measurement-device-state';
import type { InputLevelResult, InputLevelSetting } from '../../electron/ipc/api';

const DEVICES = [
  { index: 3, name: 'Scarlett 18i20', channels: 18, default_sr: 48000 },
  { index: 5, name: 'USB Audio Device', channels: 1, default_sr: 48000 },
];

describe('inputLevelTarget', () => {
  it('targets the measurement stream device while the room mic is active', () => {
    expect(inputLevelTarget({
      secondaryStatus: 'active', secondaryDeviceName: 'USB Audio Device', selectedDevice: '3', devices: DEVICES,
    })).toEqual({ stream: 'measurement', deviceName: 'USB Audio Device' });
  });

  it('targets the board device otherwise, by name', () => {
    expect(inputLevelTarget({
      secondaryStatus: 'off', secondaryDeviceName: 'USB Audio Device', selectedDevice: '3', devices: DEVICES,
    })).toEqual({ stream: 'board', deviceName: 'Scarlett 18i20' });
  });

  it('targets the system default input when no board device is picked', () => {
    expect(inputLevelTarget({
      secondaryStatus: 'disconnected', secondaryDeviceName: '', selectedDevice: '', devices: DEVICES,
    })).toEqual({ stream: 'board', deviceName: '' });
  });
});

describe('roomPeakDb', () => {
  it('reads the measurement stream peak from its single channel', () => {
    expect(roomPeakDb('measurement', null, [{ peak: -4 } as never])).toBe(-4);
  });

  it('reads the hottest board channel peak', () => {
    expect(roomPeakDb('board', [{ peak: -20 }, { peak: -3 }, { peak: -9 }] as never, null)).toBe(-3);
  });

  it('is null before any meter tick arrives', () => {
    expect(roomPeakDb('board', null, null)).toBeNull();
    expect(roomPeakDb('board', [], null)).toBeNull();
    expect(roomPeakDb('measurement', null, [])).toBeNull();
  });
});

const usb = (volume: number): InputLevelResult => ({
  success: true, state: { name: 'USB Audio Device', id: 94, settable: true, volume },
});
const fixedMic: InputLevelResult = {
  success: true, state: { name: 'Fixed Gain Mic', id: 96, settable: false, volume: null },
};

/** A stubbed CoreAudio-backed api plus an in-memory settings map. */
function harness(initial: Record<string, InputLevelSetting> = {}, device: InputLevelResult = usb(0.8)) {
  let stored = { ...initial };
  let hardware = device;
  const api = {
    getInputLevel: vi.fn(async () => hardware),
    setInputLevel: vi.fn(async (_name: string, volume: number): Promise<InputLevelResult> => {
      if (!hardware.success || !hardware.state.settable) return { success: false, error: 'no control', id: 96 };
      hardware = { success: true, state: { ...hardware.state, volume } };
      return hardware;
    }),
    setInputTrim: vi.fn(async (_stream: string, db: number) => ({ success: true as const, db })),
  };
  const deps: InputLevelControllerDeps = {
    api,
    getRemembered: () => stored,
    remember: vi.fn(async (next) => { stored = next; }),
    logWarn: vi.fn(),
  };
  return {
    api, deps,
    stored: () => stored,
    setHardware: (r: InputLevelResult) => { hardware = r; },
    controller: createInputLevelController(deps),
  };
}

const BOARD = { stream: 'board' as const, deviceName: 'USB Audio Device' };

describe('createInputLevelController: hardware volume (stubbed CoreAudio)', () => {
  it('reads the device volume when the panel opens', async () => {
    const h = harness();
    const view = await h.controller.read(BOARD);
    expect(view).toMatchObject({ key: 'USB Audio Device', mode: 'hardware', volume: 0.8 });
    expect(h.api.getInputLevel).toHaveBeenCalledWith('USB Audio Device');
  });

  it('sets the device volume and remembers it for that device', async () => {
    const h = harness();
    const view = await h.controller.read(BOARD);
    const next = await h.controller.setVolume(view!, 0.4);
    expect(h.api.setInputLevel).toHaveBeenCalledWith('USB Audio Device', 0.4);
    expect(next.volume).toBe(0.4);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.4 } });
  });

  it('re-applies the remembered volume once per launch, then follows outside changes', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    const first = await h.controller.read(BOARD);
    expect(h.api.setInputLevel).toHaveBeenCalledWith('USB Audio Device', 0.3);
    expect(first?.volume).toBe(0.3);

    // The user moves the slider in System Settings: the next poll follows it
    // and remembers it, rather than fighting it.
    h.setHardware(usb(0.65));
    const polled = await h.controller.read(BOARD);
    expect(polled?.volume).toBe(0.65);
    expect(h.api.setInputLevel).toHaveBeenCalledTimes(1);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.65 } });
  });

  it('a second controller (a new launch) restores what the first one remembered', async () => {
    const h = harness();
    await h.controller.setVolume((await h.controller.read(BOARD))!, 0.2);
    h.setHardware(usb(0.9)); // changed while the app was closed
    const relaunched = createInputLevelController(h.deps);
    expect((await relaunched.read(BOARD))?.volume).toBe(0.2);
  });

  it('logs a failed restore with the device id and keeps the current volume', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'busy', status: -66 });
    const view = await h.controller.read(BOARD);
    expect(view?.volume).toBe(0.8);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/id=94 status=-66/));
  });

  it('logs and keeps the old view when a volume set fails', async () => {
    const h = harness();
    const view = await h.controller.read(BOARD);
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'CoreAudio said no', id: 94, status: -50 });
    const after = await h.controller.setVolume(view!, 0.1);
    expect(after.volume).toBe(0.8);
    expect(after.error).toBe('CoreAudio said no');
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('id=94'));
    expect(h.stored()).toEqual({});
  });

  it('drops a poll that overlapped a slider set instead of remembering the stale level', async () => {
    const h = harness();
    const view = await h.controller.read(BOARD);
    // The poll reads 0.8 from CoreAudio, then the user's set to 0.3 lands
    // before the poll result is handled.
    let releaseGet: (r: InputLevelResult) => void = () => {};
    h.api.getInputLevel.mockImplementationOnce(() => new Promise((r) => { releaseGet = r; }));
    const poll = h.controller.read(BOARD);
    await h.controller.setVolume(view!, 0.3);
    releaseGet(usb(0.8));
    expect(await poll).toBeNull();
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
  });

  it('drops a poll that started while a slider set was still in flight', async () => {
    const h = harness();
    const view = await h.controller.read(BOARD);
    let releaseSet: (r: InputLevelResult) => void = () => {};
    h.api.setInputLevel.mockImplementationOnce(() => new Promise((r) => { releaseSet = r; }));
    const set = h.controller.setVolume(view!, 0.3);
    expect(await h.controller.read(BOARD)).toBeNull();
    releaseSet(usb(0.3));
    expect((await set).volume).toBe(0.3);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
  });

  it('keys a device CoreAudio reports with no name by the requested name', async () => {
    const h = harness({}, { success: true, state: { name: '', id: 94, settable: true, volume: 0.5 } });
    const view = await h.controller.read(BOARD);
    expect(view?.key).toBe('USB Audio Device');
    const def = await h.controller.read({ stream: 'board', deviceName: '' });
    expect(def?.key).toBe(SYSTEM_DEFAULT_INPUT_LABEL);
  });

  it('a failed restore does not overwrite the remembered level on the next poll', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'busy', id: 94, status: -66 });
    await h.controller.read(BOARD);
    await h.controller.read(BOARD); // hardware still at 0.8, unchanged since the failed restore
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
    h.setHardware(usb(0.5)); // now it really moved outside the app
    await h.controller.read(BOARD);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.5 } });
  });

  it('never saves while settings are not loaded, so it cannot erase other devices', async () => {
    const h = harness();
    const deps = { ...h.deps, getRemembered: () => null };
    const c = createInputLevelController(deps);
    const view = await c.read(BOARD);
    await c.setVolume(view!, 0.4);
    expect(h.deps.remember).not.toHaveBeenCalled();
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('device="USB Audio Device"'));
  });

  it('serializes saves so two in flight do not drop each other', async () => {
    let stored: Record<string, InputLevelSetting> = {};
    const releases: Array<() => void> = [];
    const h = harness();
    const deps: InputLevelControllerDeps = {
      ...h.deps,
      getRemembered: () => stored,
      // The settings store only updates once the IPC round trip resolves.
      remember: vi.fn((next) => new Promise<void>((r) => { releases.push(() => { stored = next; r(); }); })),
    };
    const c = createInputLevelController(deps);
    const view = await c.read(BOARD);
    const a = c.setTrim(BOARD, view!, -3);
    const b = c.setVolume(view!, 0.4);
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()!();
    await Promise.all([a, b]);
    expect(stored).toEqual({ 'USB Audio Device': { trimDb: -3, volume: 0.4 } });
  });

  it('pushes a zero trim to the stream on the hardware path', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.8, trimDb: -6 } });
    const view = await h.controller.read(BOARD);
    await h.controller.applyTrim(BOARD, view!);
    expect(h.api.setInputTrim).toHaveBeenCalledWith('board', 0);
    expect(h.api.setInputTrim).toHaveBeenCalledWith('measurement', 0);
  });
});

describe('createInputLevelController: software trim fallback', () => {
  const MIC = { stream: 'measurement' as const, deviceName: 'Fixed Gain Mic' };

  it('a device with no settable volume uses the trim path with its remembered trim', async () => {
    const h = harness({ 'Fixed Gain Mic': { trimDb: -9 } }, fixedMic);
    const view = await h.controller.read(MIC);
    expect(view).toMatchObject({ key: 'Fixed Gain Mic', mode: 'trim', trimDb: -9 });
    await h.controller.applyTrim(MIC, view!);
    expect(h.api.setInputTrim).toHaveBeenCalledWith('measurement', -9);
    expect(h.api.setInputTrim).toHaveBeenCalledWith('board', 0);
    expect(h.api.setInputLevel).not.toHaveBeenCalled();
  });

  it('sets, clamps, and remembers the trim for that device', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    const next = await h.controller.setTrim(MIC, view!, -40);
    expect(next.trimDb).toBe(-24);
    expect(h.api.setInputTrim).toHaveBeenCalledWith('measurement', -24);
    expect(h.stored()).toEqual({ 'Fixed Gain Mic': { trimDb: -24 } });
  });

  it('treats a trim that is not a number as 0 dB, logged', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    const next = await h.controller.setTrim(MIC, view!, Number.NaN);
    expect(next.trimDb).toBe(0);
    expect(h.stored()).toEqual({ 'Fixed Gain Mic': { trimDb: 0 } });
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('device="Fixed Gain Mic"'));
  });

  it('logs a failed trim push', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    h.api.setInputTrim.mockResolvedValueOnce({ success: false, error: 'Pro only' } as never);
    await h.controller.setTrim(MIC, view!, -3);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('Pro only'));
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('device="Fixed Gain Mic"'));
  });

  it('falls back to the trim path, logged, when the device volume cannot be read', async () => {
    const h = harness({ [SYSTEM_DEFAULT_INPUT_LABEL]: { trimDb: 3 } }, { success: false, error: 'not found' });
    const view = await h.controller.read({ stream: 'board', deviceName: '' });
    expect(view).toMatchObject({ key: SYSTEM_DEFAULT_INPUT_LABEL, mode: 'trim', trimDb: 3 });
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });
});

describe('latestOnly', () => {
  it('runs at most one call at a time and then only the newest queued value', async () => {
    const seen: number[] = [];
    let release: () => void = () => {};
    const fn = vi.fn((v: number) => new Promise<void>((r) => { seen.push(v); release = r; }));
    const run = latestOnly(fn);
    void run(1);
    void run(2);
    const last = run(3);
    expect(seen).toEqual([1]);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual([1, 3]);
    release();
    await last;
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
