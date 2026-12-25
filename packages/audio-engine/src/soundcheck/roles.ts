import type { SoundcheckRole, SoundcheckRoleProfile } from "./types.js";

/**
 * Whole words or phrases that name a role, in match order. Playback comes first
 * so "BGV Tracks" is not a vocal. Spoken and sung roles come before instruments
 * so "Keys Vox" is the player's vocal mic. Bass and keys come before the guitars
 * so "Acoustic Bass" and "Electric Piano" are not guitars. Words that only hint
 * at a role come last: "Rack Synth" is keys, and "Lead Gtr" and "WL Gtr" are guitars.
 */
const ROLE_KEYWORDS: ReadonlyArray<readonly [SoundcheckRole, readonly string[]]> = [
  ["playback", ["tracks", "trax", "playback", "click", "loop", "loops", "stems"]],
  ["speech", ["speech", "speaker", "pastor", "preacher", "sermon", "host", "mc", "lectern", "pulpit", "podium", "lav", "lapel", "headset", "announce", "announcer", "announcement", "announcements"]],
  ["backing-vocal", ["bgv", "bgvs", "bv", "bvs", "bvox", "bgvox", "bg vox", "bg voc", "bg vocal", "bg vocals", "back vox", "back vocal", "back vocals", "backup vox", "backup vocal", "backup vocals", "bkg", "backing", "background", "harmony", "choir"]],
  // "HH" beside the worship leader is a handheld mic, not a hi-hat.
  ["lead-vocal", ["vox", "vocal", "vocals", "vocalist", "voc", "singer", "singers", "lv", "wl hh"]],
  ["kick", ["kick", "kik", "kck", "kd", "bd", "bass drum", "kickdrum"]],
  ["snare", ["snare", "snr", "sn", "sd"]],
  ["tom", ["tom", "toms"]],
  ["hi-hat", ["hat", "hats", "hh", "hihat"]],
  ["overhead", ["overhead", "overheads", "oh", "ohs", "ohl", "ohr", "ovhd"]],
  ["percussion", ["percussion", "perc", "cajon", "conga", "congas", "bongo", "bongos", "shaker", "tambourine", "tamb", "djembe"]],
  ["bass", ["bass"]],
  ["keys", ["keys", "key", "keyboard", "keyboards", "kbd", "piano", "pno", "organ", "synth", "pad", "pads", "rhodes", "nord"]],
  ["acoustic-guitar", ["acoustic", "aco", "ac gtr", "ag", "agtr"]],
  ["electric-guitar", ["electric", "elec", "egtr", "eg", "gtr", "gtrs", "guitar", "guitars"]],
  ["tom", ["rack", "floor"]],
  ["lead-vocal", ["lead", "wl", "worship leader"]],
];

/** Balance only: no compressor, gate or FX suggestion. */
const BALANCE_ONLY = { compressor: null, gate: null, fx: null } as const;

/**
 * PROVISIONAL: every number in this table is a starting point that Patrick has
 * not signed off yet (plan decision 10). They must be signed before Apply leaves
 * Labs. Balance offsets are relative to the lead vocal. Hi-hat, overhead,
 * percussion and playback have no approved numbers, so they match "other".
 */
const ROLE_TABLE: Readonly<Record<SoundcheckRole, Omit<SoundcheckRoleProfile, "role">>> = {
  "lead-vocal": {
    percussive: false,
    balanceOffsetDb: 0, // provisional
    compressor: { targetReductionDb: 4, attackMs: 10, releaseMs: 120, knee: 2 }, // provisional
    gate: null,
    fx: { sendLevelDb: -12, returnLevelDb: -6 }, // provisional
  },
  "backing-vocal": {
    percussive: false,
    balanceOffsetDb: -5, // provisional
    compressor: { targetReductionDb: 4, attackMs: 10, releaseMs: 120, knee: 2 }, // provisional
    gate: null,
    fx: { sendLevelDb: -10, returnLevelDb: -6 }, // provisional
  },
  speech: {
    percussive: false,
    balanceOffsetDb: 0, // provisional
    compressor: { targetReductionDb: 4, attackMs: 10, releaseMs: 150, knee: 3 }, // provisional
    gate: null,
    fx: null,
  },
  kick: {
    percussive: true,
    balanceOffsetDb: -3, // provisional
    compressor: { targetReductionDb: 3, attackMs: 25, releaseMs: 100, knee: 1 }, // provisional
    gate: { rangeDb: 20, holdMs: 60, releaseMs: 120 }, // provisional
    fx: null,
  },
  snare: {
    percussive: true,
    balanceOffsetDb: -3, // provisional
    compressor: { targetReductionDb: 3, attackMs: 15, releaseMs: 120, knee: 1 }, // provisional
    gate: { rangeDb: 15, holdMs: 50, releaseMs: 150 }, // provisional
    fx: { sendLevelDb: -12, returnLevelDb: -8 }, // provisional
  },
  tom: {
    percussive: true,
    balanceOffsetDb: -5, // provisional
    compressor: { targetReductionDb: 3, attackMs: 20, releaseMs: 150, knee: 1 }, // provisional
    gate: { rangeDb: 20, holdMs: 80, releaseMs: 250 }, // provisional
    fx: { sendLevelDb: -12, returnLevelDb: -8 }, // provisional
  },
  "hi-hat": { percussive: true, balanceOffsetDb: -6, ...BALANCE_ONLY }, // provisional
  overhead: { percussive: true, balanceOffsetDb: -6, ...BALANCE_ONLY }, // provisional
  percussion: { percussive: true, balanceOffsetDb: -6, ...BALANCE_ONLY }, // provisional
  bass: {
    percussive: false,
    balanceOffsetDb: -4, // provisional
    compressor: { targetReductionDb: 4, attackMs: 30, releaseMs: 200, knee: 2 }, // provisional
    gate: null,
    fx: null,
  },
  "electric-guitar": {
    percussive: false,
    balanceOffsetDb: -7, // provisional
    compressor: { targetReductionDb: 2, attackMs: 30, releaseMs: 200, knee: 2 }, // provisional
    gate: null,
    fx: { sendLevelDb: -18, returnLevelDb: -8 }, // provisional
  },
  "acoustic-guitar": {
    percussive: false,
    balanceOffsetDb: -6, // provisional
    compressor: { targetReductionDb: 3, attackMs: 20, releaseMs: 150, knee: 2 }, // provisional
    gate: null,
    fx: { sendLevelDb: -15, returnLevelDb: -8 }, // provisional
  },
  keys: {
    percussive: false,
    balanceOffsetDb: -7, // provisional
    compressor: { targetReductionDb: 2, attackMs: 30, releaseMs: 250, knee: 3 }, // provisional
    gate: null,
    fx: { sendLevelDb: -18, returnLevelDb: -8 }, // provisional
  },
  playback: { percussive: false, balanceOffsetDb: -6, ...BALANCE_ONLY }, // provisional
  other: { percussive: false, balanceOffsetDb: -6, ...BALANCE_ONLY }, // provisional
};

/** "BassDI", "KICK1", "Hi-Hat" and "Cajón" become " bass di ", " kick 1 ", " hi hat " and " cajon ". */
function normalizeName(name: string): string {
  const words = name
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return ` ${words} `;
}

/** Guess a role from the console channel name; "other" when nothing matches. */
export function guessSoundcheckRole(channelName: string): SoundcheckRole {
  const name = normalizeName(channelName);
  const match = ROLE_KEYWORDS.find(([, words]) => words.some((word) => name.includes(` ${word} `)));
  return match ? match[0] : "other";
}

export function soundcheckRoleProfile(role: SoundcheckRole): SoundcheckRoleProfile {
  return { role, ...ROLE_TABLE[role] };
}
