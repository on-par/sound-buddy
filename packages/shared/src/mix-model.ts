// Session mix model (ADR-0168): the serializable mixer state saved next to a
// captured session's session.json as mix.json. Every engine — the Python
// playback/bounce path and the native Swift mix engine — reads this one shape.
//
// Signal flow per track:
//   stem → inserts → (pre-fader sends tap here) → fader (gainDb) → pan
//        → (post-fader sends tap here) → destination (main or a group bus)
//   directOut, when set, also copies the post-fader, post-pan signal to
//   those device channels (virtual-soundcheck routing back to the console).
// Group buses sum their tracks and output to main or to device channels.
// Aux buses are fed only by sends and output to main or to device channels.
// Buses never feed other buses, so the graph is acyclic by construction.
// Mute/solo: solo-in-place — when any track is soloed, every unsoloed track
// is silenced (see effectiveTrackMutes).

export const MIX_MODEL_VERSION = 1;
export const MIX_FILENAME = 'mix.json';
export const MAIN_BUS_ID = 'main';

export const MIN_GAIN_DB = -144; // treated as silence
export const MAX_GAIN_DB = 12;
const MAX_OUTPUT_WIDTH = 2;
const AU_COMPONENT_ID = /^[^:\s]{4}:[^:\s]{4}:[^:\s]{4}$/;

export type MixSendTiming = 'pre' | 'post';
export type MixBusKind = 'group' | 'aux';
export type DeviceChannels = number[]; // 0-based device output channels, 1 (mono) or 2 (L, R)

export interface MixSend {
  busId: string;
  levelDb: number;
  timing: MixSendTiming;
}

/** An Audio Unit insert. `componentId` is "type:subtype:manufacturer" FourCCs
 *  (e.g. "aufx:dcmp:appl" = Apple's AUDynamicsProcessor). `state` is the
 *  plugin's opaque saved state (base64 of its ClassInfo plist), if any. */
export interface MixInsert {
  kind: 'au';
  componentId: string;
  name: string;
  bypass: boolean;
  state?: string;
}

export interface MixTrackStrip {
  trackId: string; // matches session.json tracks[].id
  gainDb: number;
  pan: number; // -1 (left) … 1 (right); balance for stereo tracks
  mute: boolean;
  solo: boolean;
  destination: string; // MAIN_BUS_ID or a group bus id
  sends: MixSend[];
  inserts: MixInsert[];
  directOut: DeviceChannels | null;
}

export interface MixBus {
  id: string;
  name: string;
  kind: MixBusKind;
  gainDb: number;
  mute: boolean;
  output: 'main' | DeviceChannels;
  inserts: MixInsert[];
  print: boolean; // bounce/record this bus as its own WAV
}

export interface MixMain {
  gainDb: number;
  mute: boolean;
  output: DeviceChannels;
  inserts: MixInsert[];
}

export interface SessionMix {
  version: typeof MIX_MODEL_VERSION;
  tracks: MixTrackStrip[];
  buses: MixBus[];
  main: MixMain;
}

export interface MixTrackRef {
  id: string;
  kind: 'mono' | 'stereo';
}

export function defaultSessionMix(tracks: readonly MixTrackRef[]): SessionMix {
  return {
    version: MIX_MODEL_VERSION,
    tracks: tracks.map((t) => ({
      trackId: t.id, gainDb: 0, pan: 0, mute: false, solo: false,
      destination: MAIN_BUS_ID, sends: [], inserts: [], directOut: null,
    })),
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

function gainInRange(db: unknown): boolean {
  return typeof db === 'number' && !Number.isNaN(db) && db >= MIN_GAIN_DB && db <= MAX_GAIN_DB;
}

function isDeviceChannels(v: unknown): v is DeviceChannels {
  return Array.isArray(v) && v.length >= 1 && v.length <= MAX_OUTPUT_WIDTH
    && v.every((c) => Number.isInteger(c) && c >= 0);
}

function validateInserts(owner: string, inserts: readonly MixInsert[], errs: string[]): void {
  inserts.forEach((ins, i) => {
    if (ins.kind !== 'au') {
      errs.push(`${owner} insert ${i + 1} kind must be "au".`);
    } else if (!AU_COMPONENT_ID.test(ins.componentId)) {
      errs.push(`${owner} insert "${ins.name}" has an invalid Audio Unit id "${ins.componentId}" — expected type:subtype:manufacturer.`);
    }
  });
}

/** Returns actionable error strings; empty means the mix is valid for `tracks`. */
export function validateSessionMix(raw: unknown, tracks: readonly MixTrackRef[]): string[] {
  const m = raw as Partial<SessionMix> | null;
  if (m === null || typeof m !== 'object' || m.version !== MIX_MODEL_VERSION) {
    return [`mix.json must be an object with "version": ${MIX_MODEL_VERSION} — re-save the mix from the Session tab.`];
  }
  if (!Array.isArray(m.tracks) || !Array.isArray(m.buses) || m.main === undefined) {
    return ['mix.json needs "tracks", "buses" and "main" — re-save the mix from the Session tab.'];
  }
  const errs: string[] = [];
  const buses = new Map<string, MixBus>();
  for (const bus of m.buses) {
    if (bus.id === MAIN_BUS_ID) errs.push(`Bus id "${MAIN_BUS_ID}" is reserved for the main mix — rename the bus.`);
    else if (buses.has(bus.id)) errs.push(`Bus id "${bus.id}" is used twice — rename one of them.`);
    buses.set(bus.id, bus);
    if (bus.kind !== 'group' && bus.kind !== 'aux') errs.push(`Bus "${bus.id}" kind must be "group" or "aux".`);
    if (!gainInRange(bus.gainDb)) errs.push(`Bus "${bus.id}" gain ${bus.gainDb} dB is outside ${MIN_GAIN_DB}…${MAX_GAIN_DB} dB — pull the fader into range.`);
    if (bus.output !== 'main' && !isDeviceChannels(bus.output)) {
      errs.push(`Bus "${bus.id}" output must be "main" or a list of 1–${MAX_OUTPUT_WIDTH} device channels (0-based).`);
    }
    validateInserts(`Bus "${bus.id}"`, bus.inserts, errs);
  }

  const known = new Set(tracks.map((t) => t.id));
  const stripIds = new Set(m.tracks.map((s) => s.trackId));
  for (const t of tracks) {
    if (!stripIds.has(t.id)) errs.push(`Track "${t.id}" has no mixer strip — add it or re-save the mix.`);
  }
  for (const s of m.tracks) {
    const who = `Track "${s.trackId}"`;
    if (!known.has(s.trackId)) {
      errs.push(`Mixer strip "${s.trackId}" does not match any track in the session — remove it.`);
      continue;
    }
    if (!gainInRange(s.gainDb)) errs.push(`${who} gain ${s.gainDb} dB is outside ${MIN_GAIN_DB}…${MAX_GAIN_DB} dB — pull the fader into range.`);
    if (typeof s.pan !== 'number' || Number.isNaN(s.pan) || s.pan < -1 || s.pan > 1) errs.push(`${who} pan ${s.pan} is outside -1…1 — re-centre the pan.`);
    if (s.destination !== MAIN_BUS_ID) {
      const dest = buses.get(s.destination);
      if (!dest) errs.push(`${who} feeds bus "${s.destination}", which does not exist — pick Main or a group.`);
      else if (dest.kind === 'aux') errs.push(`${who} feeds "${s.destination}", an aux bus — tracks feed Main or a group; reach an aux with a send.`);
    }
    for (const send of s.sends) {
      const target = buses.get(send.busId);
      if (!target) errs.push(`${who} sends to bus "${send.busId}", which does not exist — remove the send.`);
      else if (target.kind === 'group') errs.push(`${who} sends to "${send.busId}", a group — sends go to aux buses only.`);
      if (!gainInRange(send.levelDb)) errs.push(`${who} send to "${send.busId}" level ${send.levelDb} dB is outside ${MIN_GAIN_DB}…${MAX_GAIN_DB} dB.`);
      if (send.timing !== 'pre' && send.timing !== 'post') errs.push(`${who} send to "${send.busId}" timing must be "pre" or "post".`);
    }
    if (s.directOut !== null && !isDeviceChannels(s.directOut)) {
      errs.push(`${who} direct out must be 1–${MAX_OUTPUT_WIDTH} device channels (0-based).`);
    }
    validateInserts(who, s.inserts, errs);
  }
  if (!isDeviceChannels(m.main.output)) errs.push(`Main output must be 1–${MAX_OUTPUT_WIDTH} device channels (0-based).`);
  return errs;
}

/** Solo-in-place: with any solo engaged, every unsoloed track is muted. A
 *  muted track stays muted even when soloed. Index-aligned with `strips`. */
export function effectiveTrackMutes(strips: readonly Pick<MixTrackStrip, 'mute' | 'solo'>[]): boolean[] {
  const anySolo = strips.some((s) => s.solo);
  return strips.map((s) => s.mute || (anySolo && !s.solo));
}

export function dbToGain(db: number): number {
  return db <= MIN_GAIN_DB ? 0 : 10 ** (db / 20);
}

/** Constant-power (sin/cos) pan law: centre = -3 dB per side. Returns [L, R]. */
export function panGains(pan: number): [number, number] {
  const p = Math.min(1, Math.max(-1, pan));
  const theta = ((p + 1) * Math.PI) / 4;
  return [Math.cos(theta), Math.sin(theta)];
}
