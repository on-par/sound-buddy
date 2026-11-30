// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import type { AppSettings } from '../../electron/ipc/api';
import type { FeatureFlagId, FeatureFlags } from '../../electron/feature-flags';
import type { ModeSwitchRequest } from './mode-switch';

export const ALL_TAB_MODES: readonly ModeSwitchRequest[] = ['analyze', 'history', 'dir', 'live', 'console', 'mixer', 'recent', 'guide', 'ringout'];
const SIMPLE_TAB_MODES: readonly ModeSwitchRequest[] = ['analyze', 'history'];
const ADVANCED_TAB_MODES_WITHOUT_MIXER: readonly ModeSwitchRequest[] = ALL_TAB_MODES.filter((m) => m !== 'mixer');

export function isSimpleMode(settings: AppSettings | null): boolean {
  return settings !== null
    && settings.advancedFeaturesEnabled === false;
}

// #1843: the settings layer of the Mixer tab (the read-only digital-mixer
// channel view): the persisted mixerTabEnabled setting (default on) and Simple
// mode. The tab also needs the SOUND_BUDDY_FEATURES `mixer` flag (MODE_FLAGS
// below), which is off by default, so a default build never shows Mixer; with
// the flag on, this setting can still hide it. A null settings object (store
// still loading) reads as Advanced with the default, like every other tab here.
export function isMixerTabEnabled(settings: AppSettings | null): boolean {
  return !isSimpleMode(settings) && settings?.mixerTabEnabled !== false;
}

export function visibleTabModes(settings: AppSettings | null): readonly ModeSwitchRequest[] {
  if (isSimpleMode(settings)) return SIMPLE_TAB_MODES;
  return isMixerTabEnabled(settings) ? ALL_TAB_MODES : ADVANCED_TAB_MODES_WITHOUT_MIXER;
}

// #1510: the fallback used to be 'reportcard', but Report Card is no longer
// a visible tab in any mode (#1512 Simple, #1507 Advanced) and its results
// now live in Analyze's results rail (#1505) — mode-switch.ts's
// showAnalyzeStage() is what actually paints the 'analyze' fallback onto the
// screen.
export function clampBootMode(mode: string, settings: AppSettings | null): string {
  return visibleTabModes(settings).includes(mode as ModeSwitchRequest) ? mode : 'analyze';
}

// #1520: the non-hedgehog workspace gate. 'analyze', 'history' and 'recent'
// are hedgehog/unflagged and deliberately absent from this map — in
// particular 'recent' backs Simple-mode History (resolveModeSwitch's
// 'history' -> 'recent' redirect above), so it must never be flagged, or the
// hedgehog History path would break.
const MODE_FLAGS: Readonly<Partial<Record<ModeSwitchRequest, FeatureFlagId>>> = {
  reportcard: 'reportCard',
  dir: 'directory',
  live: 'session',
  console: 'console',
  // The Mixer tab is env-flagged again (default off); the persisted
  // mixerTabEnabled setting (isMixerTabEnabled above) only matters with it on.
  mixer: 'mixer',
  guide: 'buildGuide',
  ringout: 'ringOut',
};

export function isModeFlagEnabled(mode: string, flags: FeatureFlags): boolean {
  const flag = MODE_FLAGS[mode as ModeSwitchRequest];
  return flag === undefined || flags[flag];
}

// #1843: what used to gate the whole Mixer tab now gates only the smart mixing parts
// inside it: the Suggest & Approve rail (with its locked Apply to Board),
// proposed moves, and the Mixer assist settings. Both env flags, as before.
export function isSmartMixingEnabled(flags: FeatureFlags): boolean {
  return flags.mixer && flags.console;
}
