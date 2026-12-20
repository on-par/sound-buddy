// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import {
  roomPeakDb,
  createInputLevelController,
  latestOnly,
  errorCode,
  shouldPoll,
  mergeReadView,
  needsTrimApply,
  meterPercent,
  isClipPeak,
  nextPeakHold,
  nextAnnouncement,
  sliderPercent,
  sliderKeyValue,
  sliderResetValue,
  stopEscapeAtPopover,
  nextPopoverOpen,
  popoverDelayMs,
  peakSettleMs,
  announceSettleMs,
  POPOVER_HOVER_MS,
  POPOVER_LEAVE_GRACE_MS,
  METER_FLOOR_DB,
  CLIP_DB,
  PEAK_HOLD_MS,
  PEAK_ANNOUNCE_MS,
  TRIM_STEP_DB,
  TRIM_FINE_STEP_DB,
  TRIM_PAGE_STEP_DB,
  type InputLevelControllerDeps,
  type InputLevelView,
} from './input-level';
import { SYSTEM_DEFAULT_INPUT_LABEL } from './measurement-device-state';
import { TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';
import type { InputLevelResult, InputLevelSetting } from '../../electron/ipc/api';

describe('roomPeakDb', () => {
  it('reads the room stream peak from its single channel', () => {
    expect(roomPeakDb([{ peak: -4 } as never])).toBe(-4);
  });

  it('rounds to the meter step so the meter does not re-render on every tiny change', () => {
    expect(roomPeakDb([{ peak: -4.07 } as never])).toBe(-4);
    expect(roomPeakDb([{ peak: -4.3 } as never])).toBe(-4.5);
  });

  it('is null before any meter tick arrives', () => {
    expect(roomPeakDb(null)).toBeNull();
    expect(roomPeakDb([])).toBeNull();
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
      if (!hardware.success) return hardware;
      // A device with no settable volume reports its state (settable false),
      // as input_volume.py does, rather than an error.
      if (!hardware.state.settable) return hardware;
      hardware = { success: true, state: { ...hardware.state, volume } };
      return hardware;
    }),
    setInputTrim: vi.fn(async (db: number) => ({ success: true as const, db })),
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

const USB = 'USB Audio Device';

describe('createInputLevelController: hardware volume (stubbed CoreAudio)', () => {
  it('reads the device volume when the panel opens', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    expect(view).toMatchObject({ key: 'USB Audio Device', mode: 'hardware', volume: 0.8 });
    expect(h.api.getInputLevel).toHaveBeenCalledWith('USB Audio Device');
  });

  it('sets the device volume and remembers it for that device', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    const next = await h.controller.setVolume(view!, 0.4);
    expect(h.api.setInputLevel).toHaveBeenCalledWith('USB Audio Device', 0.4);
    expect(next.volume).toBe(0.4);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.4 } });
  });

  it('re-applies the remembered volume once per launch, then follows outside changes', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    const first = await h.controller.read(USB);
    expect(h.api.setInputLevel).toHaveBeenCalledWith('USB Audio Device', 0.3);
    expect(first?.volume).toBe(0.3);

    // The user moves the slider in System Settings: the next poll follows it
    // and remembers it, rather than fighting it.
    h.setHardware(usb(0.65));
    const polled = await h.controller.read(USB);
    expect(polled?.volume).toBe(0.65);
    expect(h.api.setInputLevel).toHaveBeenCalledTimes(1);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.65 } });
  });

  it('a second controller (a new launch) restores what the first one remembered', async () => {
    const h = harness();
    await h.controller.setVolume((await h.controller.read(USB))!, 0.2);
    h.setHardware(usb(0.9)); // changed while the app was closed
    const relaunched = createInputLevelController(h.deps);
    expect((await relaunched.read(USB))?.volume).toBe(0.2);
  });

  it('logs a failed restore with the device id and keeps the current volume', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'busy', status: -66 });
    const view = await h.controller.read(USB);
    expect(view?.volume).toBe(0.8);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/id=94 status=-66/));
  });

  it('logs and keeps the old view when a volume set fails', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'CoreAudio said no', id: 94, status: -50 });
    const after = await h.controller.setVolume(view!, 0.1);
    expect(after.volume).toBe(0.8);
    expect(after.error).toBe('CoreAudio said no');
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('id=94'));
    expect(h.stored()).toEqual({});
  });

  it('a set that finds no hardware level control moves to the software trim, with a warn and no error', async () => {
    const h = harness({ 'USB Audio Device': { trimDb: -4 } });
    const view = await h.controller.read(USB);
    h.setHardware({ success: true, state: { name: 'USB Audio Device', id: 94, settable: false, volume: null } });
    h.api.setInputTrim.mockClear();
    const after = await h.controller.setVolume(view!, 0.1);
    expect(after).toMatchObject({ key: 'USB Audio Device', mode: 'trim', trimDb: -4 });
    expect(after.error).toBeUndefined();
    expect(h.api.setInputTrim).toHaveBeenCalledWith(-4);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/device="USB Audio Device" id=94 .*not-settable/));
    expect(h.stored()).toEqual({ 'USB Audio Device': { trimDb: -4 } });
  });

  it('drops a poll that overlapped a slider set instead of remembering the stale level', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    // The poll reads 0.8 from CoreAudio, then the user's set to 0.3 lands
    // before the poll result is handled.
    let releaseGet: (r: InputLevelResult) => void = () => {};
    h.api.getInputLevel.mockImplementationOnce(() => new Promise((r) => { releaseGet = r; }));
    const poll = h.controller.read(USB);
    await h.controller.setVolume(view!, 0.3);
    releaseGet(usb(0.8));
    expect(await poll).toBeNull();
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
  });

  it('drops a poll that started while a slider set was still in flight', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    let releaseSet: (r: InputLevelResult) => void = () => {};
    h.api.setInputLevel.mockImplementationOnce(() => new Promise((r) => { releaseSet = r; }));
    const set = h.controller.setVolume(view!, 0.3);
    expect(await h.controller.read(USB)).toBeNull();
    releaseSet(usb(0.3));
    expect((await set).volume).toBe(0.3);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
  });

  it('keys a device CoreAudio reports with no name by the requested name', async () => {
    const h = harness({}, { success: true, state: { name: '', id: 94, settable: true, volume: 0.5 } });
    const view = await h.controller.read(USB);
    expect(view?.key).toBe('USB Audio Device');
    const def = await h.controller.read('');
    expect(def?.key).toBe(SYSTEM_DEFAULT_INPUT_LABEL);
  });

  it('a failed restore does not overwrite the remembered level on the next poll', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    h.api.setInputLevel.mockResolvedValueOnce({ success: false, error: 'busy', id: 94, status: -66 });
    await h.controller.read(USB);
    await h.controller.read(USB); // hardware still at 0.8, unchanged since the failed restore
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
    h.setHardware(usb(0.5)); // now it really moved outside the app
    await h.controller.read(USB);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.5 } });
  });

  it('never saves while settings are not loaded, so it cannot erase other devices', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    const deps = { ...h.deps, getRemembered: () => null };
    const c = createInputLevelController(deps);
    await c.setVolume(view!, 0.4);
    expect(h.deps.remember).not.toHaveBeenCalled();
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('device="USB Audio Device"'));
  });

  it('defers the first read until settings load, so the remembered volume is restored, not lost', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    let loaded = false;
    const c = createInputLevelController({ ...h.deps, getRemembered: () => (loaded ? h.stored() : null) });
    expect(await c.read(USB)).toBeNull();
    expect(h.api.setInputLevel).not.toHaveBeenCalled();
    expect(h.deps.logWarn).toHaveBeenCalledWith('input-level: read deferred device="USB Audio Device" code=settings-not-loaded');
    loaded = true;
    expect((await c.read(USB))?.volume).toBe(0.3);
    expect(h.api.setInputLevel).toHaveBeenCalledWith('USB Audio Device', 0.3);
  });

  it('defers a trim path read until settings load, so a 0 dB trim is never pushed over the remembered one', async () => {
    const h = harness({ 'Fixed Gain Mic': { trimDb: -9 } }, fixedMic);
    let loaded = false;
    const c = createInputLevelController({ ...h.deps, getRemembered: () => (loaded ? h.stored() : null) });
    const mic = 'Fixed Gain Mic';
    expect(await c.read(mic)).toBeNull();
    loaded = true;
    expect(await c.read(mic)).toMatchObject({ mode: 'trim', trimDb: -9 });
  });

  it('drops the first read when a slider set lands during its restore', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.3 } });
    let releaseRestore: (r: InputLevelResult) => void = () => {};
    h.api.setInputLevel.mockImplementationOnce(() => new Promise((r) => { releaseRestore = r; }));
    const first = h.controller.read(USB);
    await new Promise((r) => setTimeout(r, 0));
    const view = { key: 'USB Audio Device', mode: 'hardware' as const, volume: 0.8, trimDb: 0 };
    await h.controller.setVolume(view, 0.6);
    releaseRestore(usb(0.3));
    expect(await first).toBeNull();
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.6 } });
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
    const view = await c.read(USB);
    const a = c.setTrim(view!, -3);
    const b = c.setVolume(view!, 0.4);
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()!();
    await Promise.all([a, b]);
    expect(stored).toEqual({ 'USB Audio Device': { trimDb: -3, volume: 0.4 } });
  });

  it('a failed save is logged and does not block later saves', async () => {
    const h = harness();
    const view = await h.controller.read(USB);
    vi.mocked(h.deps.remember).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(h.controller.setVolume(view!, 0.5)).resolves.toMatchObject({ volume: 0.5 });
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/save failed device="USB Audio Device" code=ENOSPC$/));
    await h.controller.setVolume(view!, 0.3);
    expect(h.stored()).toEqual({ 'USB Audio Device': { volume: 0.3 } });
  });

  it('pushes a zero trim to the stream on the hardware path', async () => {
    const h = harness({ 'USB Audio Device': { volume: 0.8, trimDb: -6 } });
    const view = await h.controller.read(USB);
    await h.controller.applyTrim(view!);
    expect(h.api.setInputTrim).toHaveBeenCalledTimes(1);
    expect(h.api.setInputTrim).toHaveBeenCalledWith(0);
  });
});

describe('createInputLevelController: software trim fallback', () => {
  const MIC = 'Fixed Gain Mic';

  it('a device with no settable volume uses the trim path with its remembered trim', async () => {
    const h = harness({ 'Fixed Gain Mic': { trimDb: -9 } }, fixedMic);
    const view = await h.controller.read(MIC);
    expect(view).toMatchObject({ key: 'Fixed Gain Mic', mode: 'trim', trimDb: -9 });
    // The fallback is logged once, with the device id and the reason code.
    expect(h.deps.logWarn).toHaveBeenCalledTimes(1);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/device="Fixed Gain Mic" id=96 status=not-settable/));
    await h.controller.applyTrim(view!);
    expect(h.api.setInputTrim).toHaveBeenCalledTimes(1);
    expect(h.api.setInputTrim).toHaveBeenCalledWith(-9);
    expect(h.api.setInputLevel).not.toHaveBeenCalled();
  });

  it('sets, clamps, and remembers the trim for that device', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    const next = await h.controller.setTrim(view!, -40);
    expect(next.trimDb).toBe(-24);
    expect(h.api.setInputTrim).toHaveBeenCalledWith(-24);
    expect(h.stored()).toEqual({ 'Fixed Gain Mic': { trimDb: -24 } });
  });

  it('treats a trim that is not a number as 0 dB, logged', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    const next = await h.controller.setTrim(view!, Number.NaN);
    expect(next.trimDb).toBe(0);
    expect(h.stored()).toEqual({ 'Fixed Gain Mic': { trimDb: 0 } });
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('device="Fixed Gain Mic"'));
  });

  it('logs a failed trim push', async () => {
    const h = harness({}, fixedMic);
    const view = await h.controller.read(MIC);
    h.api.setInputTrim.mockResolvedValueOnce({ success: false, error: 'Pro only' } as never);
    await h.controller.setTrim(view!, -3);
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringMatching(/device="Fixed Gain Mic" code=trim-refused: Pro only/));
  });

  it('falls back to the trim path, logged, when the device volume cannot be read', async () => {
    const h = harness({ [SYSTEM_DEFAULT_INPUT_LABEL]: { trimDb: 3 } }, { success: false, error: 'not found' });
    const view = await h.controller.read('');
    expect(view).toMatchObject({ key: SYSTEM_DEFAULT_INPUT_LABEL, mode: 'trim', trimDb: 3, readFailed: true });
    expect(h.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('logs a repeated failed read once per device and error code, not on every poll', async () => {
    const h = harness({}, { success: false, error: 'timed out', status: 2 });
    await h.controller.read('');
    await h.controller.read('');
    await h.controller.read('');
    expect(h.deps.logWarn).toHaveBeenCalledTimes(1);
    // A different error code logs once.
    h.setHardware({ success: false, error: 'not found', status: 3 });
    await h.controller.read('');
    await h.controller.read('');
    expect(h.deps.logWarn).toHaveBeenCalledTimes(2);
    expect(h.deps.logWarn).toHaveBeenLastCalledWith(expect.stringMatching(/device="" .*status=3/));
    // A different device logs once.
    await h.controller.read(MIC);
    await h.controller.read(MIC);
    expect(h.deps.logWarn).toHaveBeenCalledTimes(3);
    expect(h.deps.logWarn).toHaveBeenLastCalledWith(expect.stringContaining(`device="${MIC}"`));
  });

  it('logs the same failure again after a read succeeds in between', async () => {
    const h = harness({}, { success: false, error: 'timed out', status: 2 });
    await h.controller.read('');
    h.setHardware(usb(0.8));
    await h.controller.read('');
    h.setHardware({ success: false, error: 'timed out', status: 2 });
    await h.controller.read('');
    expect(h.deps.logWarn).toHaveBeenCalledTimes(2);
  });

  it('logs a thrown read error once per device and error code, with the code and no message', () => {
    const h = harness();
    const err = Object.assign(new Error('secret body'), { code: 'ETIMEDOUT' });
    h.controller.readError(USB, err);
    h.controller.readError(USB, err);
    expect(h.deps.logWarn).toHaveBeenCalledTimes(1);
    expect(h.deps.logWarn).toHaveBeenCalledWith(`input-level: read failed device="${USB}" code=ETIMEDOUT`);
    h.controller.readError(USB, new TypeError('x'));
    h.controller.readError(MIC, new TypeError('x'));
    expect(h.deps.logWarn).toHaveBeenCalledTimes(3);
    expect(h.deps.logWarn).not.toHaveBeenCalledWith(expect.stringContaining('secret body'));
  });

  it('logs the same thrown read error again after a read succeeds in between', async () => {
    const h = harness();
    const err = Object.assign(new Error('x'), { code: 'ETIMEDOUT' });
    h.controller.readError(USB, err);
    expect((await h.controller.read(USB))?.mode).toBe('hardware');
    h.controller.readError(USB, err);
    expect(h.deps.logWarn).toHaveBeenCalledTimes(2);
  });

  it('marks only a failed read, not a device with no settable volume', async () => {
    const h = harness({}, fixedMic);
    expect((await h.controller.read(MIC))?.readFailed).toBeUndefined();
  });
});

const hw: InputLevelView = { key: 'USB Audio Device', mode: 'hardware', volume: 0.8, trimDb: 0 };
const trimView: InputLevelView = { key: 'Fixed Gain Mic', mode: 'trim', volume: null, trimDb: -6 };

describe('shouldPoll', () => {
  it('keeps reading until the first read lands', () => {
    expect(shouldPoll(null)).toBe(true);
  });

  it('polls the hardware path to follow System Settings', () => {
    expect(shouldPoll(hw)).toBe(true);
  });

  it('stops on a device with no settable volume', () => {
    expect(shouldPoll(trimView)).toBe(false);
  });

  it('keeps reading after a failed read, so one helper hiccup does not leave a hardware input on the trim path', () => {
    expect(shouldPoll({ ...trimView, readFailed: true })).toBe(true);
  });
});

describe('mergeReadView', () => {
  it('takes the fresh read on the hardware path', () => {
    expect(mergeReadView({ ...hw, volume: 0.2 }, hw)).toBe(hw);
  });

  it('keeps the trim the user set on the same trim path device', () => {
    expect(mergeReadView({ ...trimView, trimDb: -12 }, { ...trimView, trimDb: 0 })).toEqual({ ...trimView, trimDb: -12 });
  });

  it('takes the fresh read when the device or path changed', () => {
    expect(mergeReadView(trimView, hw)).toBe(hw);
    const other = { ...trimView, key: 'Other Mic', trimDb: 3 };
    expect(mergeReadView(trimView, other)).toBe(other);
  });

  it('takes the first read', () => {
    expect(mergeReadView(null, hw)).toBe(hw);
  });
});

describe('needsTrimApply', () => {
  it('applies on the first read', () => {
    expect(needsTrimApply(null, hw)).toBe(true);
  });

  it('does not re-push on a poll of the same device and path', () => {
    expect(needsTrimApply(hw, { ...hw, volume: 0.4 })).toBe(false);
  });

  it('re-applies when a read recovers from the trim fallback to the hardware path', () => {
    expect(needsTrimApply({ ...trimView, key: 'USB Audio Device', readFailed: true }, hw)).toBe(true);
  });

  it('re-applies when the device changed', () => {
    expect(needsTrimApply(trimView, { ...trimView, key: 'Other Mic' })).toBe(true);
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

describe('errorCode', () => {
  it('names a thrown IPC error by its code, else its name, never its message', () => {
    expect(errorCode(Object.assign(new Error('secret body'), { code: 'EPIPE' }))).toBe('EPIPE');
    expect(errorCode({ code: 13 })).toBe('13');
    expect(errorCode(new TypeError('secret body'))).toBe('TypeError');
    expect(errorCode('boom')).toBe('unknown');
    expect(errorCode(null)).toBe('unknown');
  });
});

describe('meterPercent', () => {
  it('maps the peak onto a -80 to 0 dBFS scale', () => {
    expect(meterPercent(-65)).toBeCloseTo(18.75, 6);
    expect(meterPercent(0)).toBeCloseTo(100, 6);
    expect(meterPercent(METER_FLOOR_DB / 2)).toBeCloseTo(50, 6);
  });

  it('a very quiet signal is a sliver, not empty', () => {
    const sliver = meterPercent(-76.5);
    expect(sliver).toBeGreaterThan(0);
    expect(sliver).toBeLessThan(5);
  });

  it('is empty below the floor or with no reading, and never overfills', () => {
    expect(meterPercent(METER_FLOOR_DB - 10)).toBe(0);
    expect(meterPercent(null)).toBe(0);
    expect(meterPercent(3)).toBe(100);
  });
});

describe('isClipPeak', () => {
  it('flags a displayed peak at or above the clip threshold', () => {
    expect(isClipPeak(CLIP_DB)).toBe(true);
    expect(isClipPeak(0)).toBe(true);
    expect(isClipPeak(CLIP_DB - 0.2)).toBe(false);
    expect(isClipPeak(null)).toBe(false);
  });
});

describe('nextPeakHold', () => {
  it('holds the highest peak for the hold time, then follows the signal down', () => {
    const held = nextPeakHold(null, -10, 0);
    expect(held).toEqual({ db: -10, at: 0 });
    expect(nextPeakHold(held, -30, PEAK_HOLD_MS - 1)).toBe(held);
    expect(nextPeakHold(held, -30, PEAK_HOLD_MS)).toEqual({ db: -30, at: PEAK_HOLD_MS });
  });

  it('a louder peak replaces the hold at once', () => {
    expect(nextPeakHold({ db: -20, at: 0 }, -5, 10)).toEqual({ db: -5, at: 10 });
  });

  it('clears with no reading', () => {
    expect(nextPeakHold({ db: -20, at: 0 }, null, 10)).toBeNull();
  });
});

describe('nextAnnouncement', () => {
  it('announces the first reading, then at most once per interval', () => {
    const first = nextAnnouncement(null, 'a', 0);
    expect(first).toEqual({ text: 'a', at: 0 });
    expect(nextAnnouncement(first, 'b', PEAK_ANNOUNCE_MS - 1)).toBe(first);
    expect(nextAnnouncement(first, 'b', PEAK_ANNOUNCE_MS)).toEqual({ text: 'b', at: PEAK_ANNOUNCE_MS });
  });

  it('keeps the previous announcement when the text is unchanged', () => {
    const prev = { text: 'a', at: 0 };
    expect(nextAnnouncement(prev, 'a', PEAK_ANNOUNCE_MS * 2)).toBe(prev);
  });
});

describe('sliderPercent', () => {
  it('positions the hardware value directly and the trim over its dB range', () => {
    expect(sliderPercent('hardware', 78)).toBeCloseTo(78, 6);
    expect(sliderPercent('trim', TRIM_MIN_DB)).toBeCloseTo(0, 6);
    expect(sliderPercent('trim', TRIM_MAX_DB)).toBeCloseTo(100, 6);
    expect(sliderPercent('trim', 0)).toBeCloseTo((0 - TRIM_MIN_DB) / (TRIM_MAX_DB - TRIM_MIN_DB) * 100, 6);
  });
});

describe('sliderKeyValue', () => {
  it('hardware: arrows step 1%, page keys 10%, Home/End to the ends', () => {
    expect(sliderKeyValue('hardware', 50, 'ArrowRight', false)).toBe(51);
    expect(sliderKeyValue('hardware', 50, 'ArrowDown', true)).toBe(49);
    expect(sliderKeyValue('hardware', 50, 'PageUp', false)).toBe(60);
    expect(sliderKeyValue('hardware', 5, 'PageDown', false)).toBe(0);
    expect(sliderKeyValue('hardware', 50, 'Home', false)).toBe(0);
    expect(sliderKeyValue('hardware', 50, 'End', false)).toBe(100);
  });

  it('trim: arrows step the trim step, shift the fine step, page keys the page step', () => {
    expect(sliderKeyValue('trim', 0, 'ArrowUp', false)).toBeCloseTo(TRIM_STEP_DB, 6);
    expect(sliderKeyValue('trim', 0, 'ArrowLeft', true)).toBeCloseTo(-TRIM_FINE_STEP_DB, 6);
    expect(sliderKeyValue('trim', -12, 'PageUp', false)).toBeCloseTo(-12 + TRIM_PAGE_STEP_DB, 6);
    expect(sliderKeyValue('trim', 0, 'Home', false)).toBe(TRIM_MIN_DB);
    expect(sliderKeyValue('trim', 0, 'End', false)).toBe(TRIM_MAX_DB);
  });

  it('trim: clamps to the range and lands on the fine step without float drift', () => {
    expect(sliderKeyValue('trim', TRIM_MAX_DB, 'PageUp', false)).toBe(TRIM_MAX_DB);
    expect(sliderKeyValue('trim', 0.2, 'ArrowRight', true)).toBe(0.3);
  });

  it('leaves other keys to the browser', () => {
    expect(sliderKeyValue('trim', 0, 'Tab', false)).toBeNull();
  });
});

describe('sliderResetValue', () => {
  it('resets the trim to 0 dB', () => {
    expect(sliderResetValue('trim')).toBe(0);
  });

  it('leaves the hardware volume alone (no reset value)', () => {
    expect(sliderResetValue('hardware')).toBeNull();
  });
});

describe('stopEscapeAtPopover', () => {
  const key = (k: string) => ({ key: k, stopPropagation: vi.fn() });

  it('an open popover takes Escape and stops it from reaching other layers', () => {
    const e = key('Escape');
    expect(stopEscapeAtPopover(true, e)).toBe(true);
    expect(e.stopPropagation).toHaveBeenCalledTimes(1);
  });

  it('a closed popover lets Escape pass through', () => {
    const e = key('Escape');
    expect(stopEscapeAtPopover(false, e)).toBe(false);
    expect(e.stopPropagation).not.toHaveBeenCalled();
  });

  it('an open popover lets other keys pass through', () => {
    const e = key('Enter');
    expect(stopEscapeAtPopover(true, e)).toBe(false);
    expect(e.stopPropagation).not.toHaveBeenCalled();
  });
});

describe('nextPopoverOpen', () => {
  it('hover opens it, and leaving closes a hover-opened note', () => {
    expect(nextPopoverOpen('closed', 'hover')).toBe('hover');
    expect(nextPopoverOpen('hover', 'leave')).toBe('closed');
    expect(nextPopoverOpen('closed', 'leave')).toBe('closed');
  });

  it('a click pins it open, even when hover already opened it, and a second click closes it', () => {
    expect(nextPopoverOpen('closed', 'click')).toBe('pinned');
    expect(nextPopoverOpen('hover', 'click')).toBe('pinned');
    expect(nextPopoverOpen('pinned', 'click')).toBe('closed');
  });

  it('a pinned note survives hover and leave', () => {
    expect(nextPopoverOpen('pinned', 'hover')).toBe('pinned');
    expect(nextPopoverOpen('pinned', 'leave')).toBe('pinned');
  });

  it('Escape or an outside click closes it from any state', () => {
    for (const state of ['closed', 'hover', 'pinned'] as const) {
      expect(nextPopoverOpen(state, 'escape')).toBe('closed');
      expect(nextPopoverOpen(state, 'outside')).toBe('closed');
    }
  });
});

describe('popoverDelayMs', () => {
  it('waits before a hover opens a closed note, and gives a leave its grace', () => {
    expect(popoverDelayMs('closed', 'hover')).toBe(POPOVER_HOVER_MS);
    expect(popoverDelayMs('hover', 'leave')).toBe(POPOVER_LEAVE_GRACE_MS);
  });

  it('applies hover on an open note, clicks, Escape, and outside clicks at once', () => {
    expect(popoverDelayMs('hover', 'hover')).toBe(0);
    expect(popoverDelayMs('closed', 'click')).toBe(0);
    expect(popoverDelayMs('hover', 'escape')).toBe(0);
    expect(popoverDelayMs('pinned', 'outside')).toBe(0);
  });
});

describe('peakSettleMs', () => {
  it('is the time left until a hold above the current peak expires', () => {
    expect(peakSettleMs({ db: -3, at: 0 }, -20, 400, PEAK_HOLD_MS)).toBe(PEAK_HOLD_MS - 400);
  });

  it('is null when nothing is waiting to settle', () => {
    expect(peakSettleMs(null, -20, 0, PEAK_HOLD_MS)).toBeNull();
    expect(peakSettleMs({ db: -20, at: 0 }, -20, 0, PEAK_HOLD_MS)).toBeNull();
    expect(peakSettleMs({ db: -3, at: 0 }, null, 0, PEAK_HOLD_MS)).toBeNull();
  });

  it('never schedules in the past', () => {
    expect(peakSettleMs({ db: -3, at: 0 }, -20, PEAK_HOLD_MS * 2, PEAK_HOLD_MS)).toBe(0);
  });
});

describe('announceSettleMs', () => {
  it('is the time left in the throttle window when a newer text is waiting', () => {
    expect(announceSettleMs({ text: 'a', at: 0 }, 'b', 1000)).toBe(PEAK_ANNOUNCE_MS - 1000);
  });

  it('is null when the latest text is already announced or there is none', () => {
    expect(announceSettleMs({ text: 'a', at: 0 }, 'a', 1000)).toBeNull();
    expect(announceSettleMs(null, 'a', 0)).toBeNull();
    expect(announceSettleMs({ text: 'a', at: 0 }, null, 0)).toBeNull();
  });
});
