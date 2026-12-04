import type { ChannelMode } from "../types.js";

export type { ChannelMode };

export interface ChannelActivityConfig {
  silentRmsDbfs: number;
  silentPeakDbfs: number;
  relativeFloorDb: number;
}

export const CHANNEL_ACTIVITY: ChannelActivityConfig = {
  silentRmsDbfs: -70,
  silentPeakDbfs: -60,
  relativeFloorDb: 40,
};

export interface ChannelLevel {
  index: number;
  rmsDbfs: number;
  peakDbfs: number;
}

export interface ChannelLevelWithActivity extends ChannelLevel {
  active: boolean;
}

export interface ChannelSelection {
  active: number[];
  mode: ChannelMode;
  perChannel: ChannelLevelWithActivity[];
}

const MONO_CHANNELS = 1;
const STEREO_CHANNELS = 2;

function modeFor(activeCount: number): ChannelMode {
  if (activeCount === 0) return "none";
  if (activeCount === MONO_CHANNELS) return "mono";
  if (activeCount === STEREO_CHANNELS) return "stereo";
  return "multichannel";
}

export function selectChannels(perChannel: ChannelLevel[], config: ChannelActivityConfig = CHANNEL_ACTIVITY): ChannelSelection {
  const loudest = Math.max(-Infinity, ...perChannel.map((c) => c.rmsDbfs));
  const flagged = perChannel.map((c) => {
    const belowFloor = c.rmsDbfs < config.silentRmsDbfs && c.peakDbfs < config.silentPeakDbfs;
    const farBelowLoudest = c.rmsDbfs < loudest - config.relativeFloorDb;
    return { ...c, active: !(belowFloor || farBelowLoudest) };
  });
  const active = flagged
    .filter((c) => c.active)
    .map((c) => c.index)
    .sort((a, b) => a - b);
  return { active, mode: modeFor(active.length), perChannel: flagged };
}

const CHANNEL_RE = /\]\s*Channel:\s*(\d+)/;
const PEAK_RE = /\]\s*Peak level dB:\s*(\S+)/;
const RMS_RE = /\]\s*RMS level dB:\s*(\S+)/;

function parseDb(token: string): number {
  if (token === "inf") return Infinity;
  if (token === "-inf" || token === "nan" || token === "-nan") return -Infinity;
  return parseFloat(token);
}

export function parseAstatsChannels(stderr: string): ChannelLevel[] {
  const out: ChannelLevel[] = [];
  let current: { index: number; peak?: number; rms?: number } | null = null;
  const flush = () => {
    if (current && current.peak !== undefined && current.rms !== undefined) {
      out.push({ index: current.index, peakDbfs: current.peak, rmsDbfs: current.rms });
    }
  };
  for (const line of stderr.split("\n")) {
    const ch = CHANNEL_RE.exec(line);
    if (ch) {
      flush();
      current = { index: parseInt(ch[1], 10) };
      continue;
    }
    if (!current) continue;
    const peak = PEAK_RE.exec(line);
    if (peak) current.peak = parseDb(peak[1]);
    const rms = RMS_RE.exec(line);
    if (rms) current.rms = parseDb(rms[1]);
  }
  flush();
  return out;
}
