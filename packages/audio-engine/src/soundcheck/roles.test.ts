import { describe, it, expect } from "vitest";
import { guessSoundcheckRole, soundcheckRoleProfile } from "./roles.js";
import { SOUNDCHECK_ROLES, type SoundcheckRole } from "./types.js";

/** Console limits (X32 parameter ranges) every table value has to fit. */
const KNEE_MAX = 5;
const COMP_ATTACK_MAX_MS = 120;
const GATE_RANGE_MIN_DB = 3;
const GATE_RANGE_MAX_DB = 60;
const OVER_COMPRESSION_DB = 10;

describe("guessSoundcheckRole", () => {
  const cases: Array<[string, SoundcheckRole]> = [
    ["Lead Vox", "lead-vocal"],
    ["LdVox", "lead-vocal"],
    ["WL", "lead-vocal"],
    ["Vocal 1", "lead-vocal"],
    ["Lead", "lead-vocal"],
    ["Keys Vox", "lead-vocal"],
    ["BGV 2", "backing-vocal"],
    ["Backing Vocal", "backing-vocal"],
    ["Choir L", "backing-vocal"],
    ["Pastor", "speech"],
    ["Pastor Vox", "speech"],
    ["Lectern", "speech"],
    ["Kick In", "kick"],
    ["KICK1", "kick"],
    ["Bass Drum", "kick"],
    ["SN Top", "snare"],
    ["Snare Btm", "snare"],
    ["Rack 1", "tom"],
    ["Floor Tom", "tom"],
    ["HH", "hi-hat"],
    ["Hi-Hat", "hi-hat"],
    ["OH L", "overhead"],
    ["Cajon", "percussion"],
    ["Bass DI", "bass"],
    ["BassDI", "bass"],
    ["EGtr 1", "electric-guitar"],
    ["Lead Gtr", "electric-guitar"],
    ["Ac Gtr", "acoustic-guitar"],
    ["Acoustic", "acoustic-guitar"],
    ["Piano L", "keys"],
    ["Tracks L", "playback"],
    ["BGV Tracks", "playback"],
    ["BG Vox 1", "backing-vocal"],
    ["Back Vocal", "backing-vocal"],
    ["Backup Vox", "backing-vocal"],
    ["BVox", "backing-vocal"],
    ["Singers", "lead-vocal"],
    ["Vocalist", "lead-vocal"],
    ["WL Vox", "lead-vocal"],
    ["WL HH", "lead-vocal"],
    ["Worship Leader", "lead-vocal"],
    ["WL AG", "acoustic-guitar"],
    ["WL Keys", "keys"],
    ["Lapel", "speech"],
    ["Announcements", "speech"],
    ["Rack Synth", "keys"],
    ["Acoustic Piano", "keys"],
    ["Electric Piano", "keys"],
    ["Keyboards", "keys"],
    ["Acoustic Bass", "bass"],
    ["OHL", "overhead"],
    ["Caj\u00f3n", "percussion"],
  ];
  it.each(cases)("reads %s as %s", (name, role) => {
    expect(guessSoundcheckRole(name)).toBe(role);
  });

  it.each(["", "   ", "Ch 07", "Track 1", "Talkback", "Tommy", "Ghost"])("falls back to other for %j", (name) => {
    expect(guessSoundcheckRole(name)).toBe("other");
  });
});

describe("soundcheckRoleProfile", () => {
  it.each(SOUNDCHECK_ROLES)("gives %s a row whose values fit the console", (role) => {
    const row = soundcheckRoleProfile(role);
    expect(row.role).toBe(role);
    expect(Number.isFinite(row.balanceOffsetDb)).toBe(true);
    if (row.compressor) {
      expect(row.compressor.targetReductionDb).toBeGreaterThan(0);
      expect(row.compressor.targetReductionDb).toBeLessThan(OVER_COMPRESSION_DB);
      expect(row.compressor.attackMs).toBeLessThanOrEqual(COMP_ATTACK_MAX_MS);
      expect(row.compressor.releaseMs).toBeGreaterThan(row.compressor.attackMs);
      expect(row.compressor.knee).toBeLessThanOrEqual(KNEE_MAX);
    }
    if (row.gate) {
      expect(row.percussive).toBe(true);
      expect(row.gate.rangeDb).toBeGreaterThanOrEqual(GATE_RANGE_MIN_DB);
      expect(row.gate.rangeDb).toBeLessThanOrEqual(GATE_RANGE_MAX_DB);
    }
    if (row.fx) {
      // ADR-0176 §3 caps FX sends and returns at 0 dB.
      expect(row.fx.sendLevelDb).toBeLessThanOrEqual(0);
      expect(row.fx.returnLevelDb).toBeLessThanOrEqual(0);
    }
  });

  it("gates only kick, snare and tom", () => {
    expect(SOUNDCHECK_ROLES.filter((r) => soundcheckRoleProfile(r).gate !== null)).toEqual(["kick", "snare", "tom"]);
  });

  it("leaves roles without approved numbers at balance only, like other", () => {
    for (const role of ["other", "hi-hat", "overhead", "percussion", "playback"] as const) {
      expect(soundcheckRoleProfile(role)).toMatchObject({ compressor: null, gate: null, fx: null });
    }
  });

  it("measures offsets from the lead vocal", () => {
    expect(soundcheckRoleProfile("lead-vocal").balanceOffsetDb).toBe(0);
  });
});
