// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Shared typed window helpers for the strip classic scripts (liveCaptureStore slice).

import type { StripConfig, ChannelGroup } from '../../live-capture-panel';

/* ── Typed `window.*` accessors for the pure helper classic-scripts ──
 * Mirrors ReportCardIsland.tsx's getGrading()/getPhaseDoublingState() style:
 * these modules are boot-injected once (App.tsx's BOOT_SCRIPTS) and read off
 * `window` rather than imported, so the store shares the exact same instance
 * inline-app.js reads. */
interface ArmStateApi {
  isArmed(strip: StripConfig | null | undefined): boolean;
  allTokens(cfg: StripConfig[]): string[];
  armedTokens(cfg: StripConfig[]): string[];
  setAllArmed(cfg: StripConfig[], armed: boolean): StripConfig[];
  stripToken(strip: StripConfig): string;
}
interface ChannelLabelsApi {
  applyLabels(
    cfg: StripConfig[] | null | undefined,
    tokens: string[] | null | undefined,
    savedForDevice: Record<string, string> | null | undefined,
  ): StripConfig[];
  recordLabel(
    all: Record<string, Record<string, string>> | null | undefined,
    deviceName: string,
    token: string,
    label: string,
  ): Record<string, Record<string, string>>;
}
interface GroupStateApi {
  groupOf(groups: ChannelGroup[], idx: number): number;
  assign(groups: ChannelGroup[], idx: number, g: number): ChannelGroup[];
  pruneStrip(groups: ChannelGroup[], idx: number): ChannelGroup[];
  addGroup(groups: ChannelGroup[], name: string): ChannelGroup[];
  removeGroup(groups: ChannelGroup[], g: number): ChannelGroup[];
  renameGroup(groups: ChannelGroup[], g: number, name: string): ChannelGroup[];
  moveGroup(groups: ChannelGroup[], from: number, to: number): ChannelGroup[];
  moveMember(groups: ChannelGroup[], g: number, from: number, to: number): ChannelGroup[];
  setGroupCollapsed(groups: ChannelGroup[], g: number, collapsed: boolean): ChannelGroup[];
  isGroupCollapsed(groups: ChannelGroup[], g: number): boolean;
}
interface RigKindApi {
  switchKind(strip: StripConfig, kind: string, maxChannels: number): StripConfig;
}
// #1403: addStrip's landing-channel pick — read via the same typed-accessor
// pattern as armState/groupState/rigKind above.
interface TrackWorkspaceApi {
  nextUnusedChannel(cfg: StripConfig[], total: number): number;
}
export function getArmState(): ArmStateApi {
  return (window as unknown as { armState: ArmStateApi }).armState;
}
export function getChannelLabels(): ChannelLabelsApi {
  return (window as unknown as { channelLabels: ChannelLabelsApi }).channelLabels;
}
export function getGroupState(): GroupStateApi {
  return (window as unknown as { groupState: GroupStateApi }).groupState;
}
export function getRigKind(): RigKindApi {
  return (window as unknown as { rigKind: RigKindApi }).rigKind;
}
export function getTrackWorkspace(): TrackWorkspaceApi {
  return (window as unknown as { trackWorkspace: TrackWorkspaceApi }).trackWorkspace;
}
