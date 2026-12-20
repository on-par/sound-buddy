// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { ALL_FEATURE_FLAGS_OFF, DEFAULT_FEATURE_FLAGS, FEATURE_FLAG_IDS, FEATURE_FLAGS_ENV, resolveAppFeatureFlags, resolveFeatureFlags } from './feature-flags';

// ADR-0173: `session` is the one default-on flag; every other flag defaults off.
const DEFAULT_ON = new Set(['session']);

describe('resolveFeatureFlags', () => {
  it('resolves the defaults (only session on) when the env var is absent', () => {
    const flags = resolveFeatureFlags({});
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(DEFAULT_ON.has(id));
  });

  it('resolves the defaults (only session on) for an empty value', () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: '' });
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(DEFAULT_ON.has(id));
  });

  it('resolves the defaults (only session on) for a whitespace-only value', () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: '   ' });
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(DEFAULT_ON.has(id));
  });

  it("'all' turns every flag on", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'all' });
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(true);
  });

  it("'ALL' turns every flag on (case-insensitive)", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'ALL' });
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(true);
  });

  it("a comma-separated list turns on the named ids on top of the defaults", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console, ringOut' });
    expect(flags).toEqual({
      reportCard: false, directory: false, session: true,
      console: true, buildGuide: false, ringOut: true, mixer: false, mixerCloudAssistLogin: false, mixerListen: false, mixerDynamics: false, mixerAssistFeatures: false, record: false,
    });
  });

  it('a whitespace-separated, lowercase list turns on the named ids', () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'session buildguide' });
    expect(flags).toEqual({
      reportCard: false, directory: false, session: true,
      console: false, buildGuide: true, ringOut: false, mixer: false, mixerCloudAssistLogin: false, mixerListen: false, mixerDynamics: false, mixerAssistFeatures: false, record: false,
    });
  });

  it("'console,mixer' turns on mixer alongside console", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer' });
    expect(flags.mixer).toBe(true);
    expect(flags.console).toBe(true);
    expect(flags.session).toBe(true);
  });

  it("a '-id' token turns a default-on flag off (case-insensitive)", () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: '-session' }).session).toBe(false);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'record, -SESSION' })).toMatchObject({ record: true, session: false });
    // An explicit off wins over 'all' and over the same id turned on.
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'all -session' })).toMatchObject({ console: true, session: false });
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'session,-session' }).session).toBe(false);
  });

  it("'record' turns on only the Analyze record flag (case-insensitive), off by default", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'RECORD' });
    expect(flags.record).toBe(true);
    expect(flags.mixer).toBe(false);
    expect(flags.session).toBe(true);
    expect(resolveFeatureFlags({}).record).toBe(false);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'session,mixer' }).record).toBe(false);
    expect(ALL_FEATURE_FLAGS_OFF.record).toBe(false);
  });

  it('mixer stays off unless named, even with console on', () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console' }).mixer).toBe(false);
  });

  it("'mixerListen' turns on only the listen extractor flag (case-insensitive)", () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'MIXERLISTEN' });
    expect(flags.mixerListen).toBe(true);
    expect(flags.mixer).toBe(false);
    expect(flags.console).toBe(false);
    expect(flags.mixerCloudAssistLogin).toBe(false);
  });

  it('mixerListen stays off unless named, even with console and mixer on', () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer' }).mixerListen).toBe(false);
    expect(resolveFeatureFlags({}).mixerListen).toBe(false);
  });

  it('mixerCloudAssistLogin is off unless named, even with console and mixer on, and is not a mode tab', () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer' }).mixerCloudAssistLogin).toBe(false);
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer,mixerCloudAssistLogin' });
    expect([flags.console, flags.mixer, flags.mixerCloudAssistLogin]).toEqual([true, true, true]);
    expect(flags.mixerListen).toBe(false);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'mixercloudassistlogin' }).mixerCloudAssistLogin).toBe(true);
    expect(ALL_FEATURE_FLAGS_OFF.mixerCloudAssistLogin).toBe(false);
  });

  it('mixerDynamics is off unless named, even with console and mixer on, and is not a mode tab', () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer' }).mixerDynamics).toBe(false);
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer,mixerDynamics' });
    expect([flags.console, flags.mixer, flags.mixerDynamics, flags.mixerCloudAssistLogin]).toEqual([true, true, true, false]);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'mixerdynamics' }).mixerDynamics).toBe(true);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'all' }).mixerDynamics).toBe(true);
    expect(ALL_FEATURE_FLAGS_OFF.mixerDynamics).toBe(false);
    expect(FEATURE_FLAG_IDS).toContain('mixerDynamics');
  });

  it('mixerAssistFeatures is off unless named, even with console, mixer and the other mixer flags on, and is not a mode tab', () => {
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer,mixerDynamics,mixerListen,mixerCloudAssistLogin' }).mixerAssistFeatures).toBe(false);
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console,mixer,mixerAssistFeatures' });
    expect([flags.console, flags.mixer, flags.mixerAssistFeatures, flags.mixerDynamics, flags.mixerListen, flags.mixerCloudAssistLogin]).toEqual([true, true, true, false, false, false]);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'mixerassistfeatures' }).mixerAssistFeatures).toBe(true);
    expect(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'all' }).mixerAssistFeatures).toBe(true);
    expect(resolveFeatureFlags({}).mixerAssistFeatures).toBe(false);
    expect(ALL_FEATURE_FLAGS_OFF.mixerAssistFeatures).toBe(false);
    expect(FEATURE_FLAG_IDS).toContain('mixerAssistFeatures');
  });

  it('ignores unknown tokens', () => {
    const flags = resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'bogus -nope -' });
    for (const id of FEATURE_FLAG_IDS) expect(flags[id]).toBe(DEFAULT_ON.has(id));
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(resolveFeatureFlags({}))).toBe(true);
    expect(Object.isFrozen(resolveFeatureFlags({ [FEATURE_FLAGS_ENV]: 'all' }))).toBe(true);
  });

  it('returns a fresh object on every call, not a shared instance', () => {
    expect(resolveFeatureFlags({})).not.toBe(resolveFeatureFlags({}));
  });
});

describe('ALL_FEATURE_FLAGS_OFF', () => {
  it('has a false entry for every FEATURE_FLAG_IDS id', () => {
    for (const id of FEATURE_FLAG_IDS) expect(ALL_FEATURE_FLAGS_OFF[id]).toBe(false);
    expect(Object.keys(ALL_FEATURE_FLAGS_OFF).sort()).toEqual([...FEATURE_FLAG_IDS].sort());
  });

  it('is frozen', () => {
    expect(Object.isFrozen(ALL_FEATURE_FLAGS_OFF)).toBe(true);
  });
});

describe('resolveAppFeatureFlags — record from env OR the multitrackRecordEnabled setting', () => {
  it('turns record on from SOUND_BUDDY_FEATURES with the setting off', () => {
    expect(resolveAppFeatureFlags({ [FEATURE_FLAGS_ENV]: 'record' }, { multitrackRecordEnabled: false }).record).toBe(true);
  });

  it('turns record on from the setting with the env var unset, leaving every other flag at its default', () => {
    const flags = resolveAppFeatureFlags({}, { multitrackRecordEnabled: true });
    expect(flags).toEqual({ ...DEFAULT_FEATURE_FLAGS, record: true });
    expect(Object.isFrozen(flags)).toBe(true);
  });

  it('leaves record off when both the env var and the setting are off', () => {
    expect(resolveAppFeatureFlags({}, { multitrackRecordEnabled: false }).record).toBe(false);
    expect(resolveAppFeatureFlags({ [FEATURE_FLAGS_ENV]: 'console' }, {}).record).toBe(false);
  });
});

describe('DEFAULT_FEATURE_FLAGS', () => {
  it('turns on only session (promoted by ADR-0173) and is frozen', () => {
    expect(Object.keys(DEFAULT_FEATURE_FLAGS).sort()).toEqual([...FEATURE_FLAG_IDS].sort());
    for (const id of FEATURE_FLAG_IDS) expect(DEFAULT_FEATURE_FLAGS[id]).toBe(DEFAULT_ON.has(id));
    expect(Object.isFrozen(DEFAULT_FEATURE_FLAGS)).toBe(true);
  });
});
