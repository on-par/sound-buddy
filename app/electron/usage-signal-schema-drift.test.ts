// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';

// telemetry.ts imports Electron, settings, and the logger at module load; this
// test only needs its exported allowlist constants.
vi.mock('electron', () => ({ app: { getPath: () => '', getVersion: () => '0.0.0', isPackaged: false } }));
vi.mock('./logger', () => ({ logWarn: vi.fn() }));
vi.mock('./settings', () => ({ getSettings: vi.fn() }));

import { TELEMETRY_EVENTS, TELEMETRY_EVENT_PROPS } from './telemetry';
// The worker's allowlist module is dependency-free precisely so this guard
// can import it. The packaged main process cannot import worker code at
// runtime, so the app keeps its own copy; this test fails the moment either
// side adds, drops, or changes an event or prop.
import { TELEMETRY_EVENT_PROPS as WORKER_EVENT_PROPS } from '../../worker/src/usage-signals';

describe('usage-signal allowlist drift guard (app ↔ worker ingest)', () => {
  it('the app and the worker allow exactly the same event names', () => {
    expect([...TELEMETRY_EVENTS].sort()).toEqual(Object.keys(WORKER_EVENT_PROPS).sort());
  });

  it('every event allows exactly the same props, with the same rules', () => {
    for (const name of TELEMETRY_EVENTS) {
      expect({ name, props: TELEMETRY_EVENT_PROPS[name] }).toEqual({ name, props: WORKER_EVENT_PROPS[name] });
    }
  });
});
