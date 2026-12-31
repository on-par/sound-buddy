// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// registerIpcHandlers is a thin fan-out: it must call every domain's
// register*Handlers exactly once, and in a fixed order. This test mocks the
// eight ipc/ modules so a dropped handler registration fails loudly instead
// of silently leaving a channel unwired.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  registerAnalysisHandlers: vi.fn(),
  registerLiveCaptureHandlers: vi.fn(),
  registerMeasurementSourceHandlers: vi.fn(),
  registerInputLevelHandlers: vi.fn(),
  registerRecordTakeHandlers: vi.fn(),
  registerRecordMonitorHandlers: vi.fn(),
  registerPlaybackHandlers: vi.fn(),
  registerLicensingHandlers: vi.fn(),
  registerSettingsHandlers: vi.fn(),
  registerConsoleHandlers: vi.fn(),
  registerConsoleEqWriteHandlers: vi.fn(),
  registerMixerAssistHandlers: vi.fn(),
  registerMixEngineHandlers: vi.fn(),
  registerRecordPrintHandlers: vi.fn(),
  registerVirtualSoundcheckHandlers: vi.fn(),
}));

vi.mock('./ipc/analysis', () => ({
  registerAnalysisHandlers: mocks.registerAnalysisHandlers,
  runSox: vi.fn(),
  runFfprobe: vi.fn(),
  runSpectrum: vi.fn(),
  runEbur128: vi.fn(),
}));
vi.mock('./ipc/live-capture', () => ({
  registerLiveCaptureHandlers: mocks.registerLiveCaptureHandlers,
  enumerateDevices: vi.fn(),
}));
vi.mock('./ipc/measurement-source', () => ({
  registerMeasurementSourceHandlers: mocks.registerMeasurementSourceHandlers,
}));
vi.mock('./ipc/input-level', () => ({
  registerInputLevelHandlers: mocks.registerInputLevelHandlers,
}));
vi.mock('./ipc/record-take', () => ({
  registerRecordTakeHandlers: mocks.registerRecordTakeHandlers,
}));
vi.mock('./ipc/record-monitor', () => ({
  registerRecordMonitorHandlers: mocks.registerRecordMonitorHandlers,
}));
vi.mock('./ipc/playback', () => ({
  registerPlaybackHandlers: mocks.registerPlaybackHandlers,
}));
vi.mock('./ipc/licensing', () => ({
  registerLicensingHandlers: mocks.registerLicensingHandlers,
}));
vi.mock('./ipc/settings', () => ({
  registerSettingsHandlers: mocks.registerSettingsHandlers,
}));
vi.mock('./ipc/console', () => ({
  registerConsoleHandlers: mocks.registerConsoleHandlers,
}));
vi.mock('./ipc/console-eq-write-ipc', () => ({
  registerConsoleEqWriteHandlers: mocks.registerConsoleEqWriteHandlers,
}));
vi.mock('./ipc/mixer-assist', () => ({
  registerMixerAssistHandlers: mocks.registerMixerAssistHandlers,
}));
vi.mock('./ipc/mix-engine', () => ({
  registerMixEngineHandlers: mocks.registerMixEngineHandlers,
}));
vi.mock('./ipc/record-print', () => ({
  registerRecordPrintHandlers: mocks.registerRecordPrintHandlers,
}));

vi.mock('./ipc/virtual-soundcheck-ipc', () => ({
  registerVirtualSoundcheckHandlers: mocks.registerVirtualSoundcheckHandlers,
}));

import { registerIpcHandlers } from './ipc';

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('registerIpcHandlers', () => {
  it('calls every domain register*Handlers exactly once', () => {
    registerIpcHandlers();

    for (const [name, mock] of Object.entries(mocks)) {
      expect(mock, name).toHaveBeenCalledTimes(1);
    }
  });

  it('registers the eight domains in the same order the source lists them', () => {
    const callOrder: string[] = [];
    for (const mock of Object.values(mocks)) {
      mock.mockImplementation(() => callOrder.push(mock.getMockName()));
    }
    // Names make the order assertion readable rather than positional.
    mocks.registerAnalysisHandlers.mockName('registerAnalysisHandlers');
    mocks.registerLiveCaptureHandlers.mockName('registerLiveCaptureHandlers');
    mocks.registerMeasurementSourceHandlers.mockName('registerMeasurementSourceHandlers');
    mocks.registerInputLevelHandlers.mockName('registerInputLevelHandlers');
    mocks.registerRecordTakeHandlers.mockName('registerRecordTakeHandlers');
    mocks.registerRecordMonitorHandlers.mockName('registerRecordMonitorHandlers');
    mocks.registerPlaybackHandlers.mockName('registerPlaybackHandlers');
    mocks.registerLicensingHandlers.mockName('registerLicensingHandlers');
    mocks.registerSettingsHandlers.mockName('registerSettingsHandlers');
    mocks.registerConsoleHandlers.mockName('registerConsoleHandlers');
    mocks.registerConsoleEqWriteHandlers.mockName('registerConsoleEqWriteHandlers');
    mocks.registerMixerAssistHandlers.mockName('registerMixerAssistHandlers');
    mocks.registerMixEngineHandlers.mockName('registerMixEngineHandlers');
    mocks.registerRecordPrintHandlers.mockName('registerRecordPrintHandlers');
    mocks.registerVirtualSoundcheckHandlers.mockName('registerVirtualSoundcheckHandlers');

    registerIpcHandlers();

    expect(callOrder).toEqual([
      'registerAnalysisHandlers',
      'registerLiveCaptureHandlers',
      'registerMeasurementSourceHandlers',
      'registerInputLevelHandlers',
      'registerRecordTakeHandlers',
      'registerRecordMonitorHandlers',
      'registerPlaybackHandlers',
      'registerLicensingHandlers',
      'registerSettingsHandlers',
      'registerConsoleHandlers',
      'registerConsoleEqWriteHandlers',
      'registerMixerAssistHandlers',
      'registerMixEngineHandlers',
      'registerRecordPrintHandlers',
      'registerVirtualSoundcheckHandlers',
    ]);
  });
});
