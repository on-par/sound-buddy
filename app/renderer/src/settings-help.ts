// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Single source of truth for Settings row help copy (#1007, epic #999 story
// 1). The Settings redesign collapses the per-row `.ai-dialog-note`
// paragraphs into a single footer help strip, but the guidance itself must
// survive: SettingsPanel.tsx renders both the always-in-DOM, visually-hidden
// note element and the footer strip from this same table, so the two
// surfaces can never drift apart. Any future Settings row that needs
// guidance adds an entry here — it does not add a prose paragraph to the
// JSX.

import type { SettingsControl, SettingsSection } from './SettingsPanel';

export interface SettingsHelpEntry {
  readonly control: SettingsControl;
  readonly noteId: string;
  readonly text: string;
}

export interface SettingsHelpHandlers {
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
}

export const SETTINGS_HELP_ENTRIES: readonly SettingsHelpEntry[] = [
  {
    control: 'advancedFeatures',
    noteId: 'advanced-features-note',
    text: 'On: every workspace tab - Directory, Session, Console, Recent, Build Guide, Ring Out. Off: Analyze, History, and Report Card. Nothing is removed either way; turn it back on anytime.',
  },
  {
    control: 'mixerTab',
    noteId: 'mixer-tab-note',
    text: "On by default. Shows the Mixer tab: a read-only view of your digital mixer's channels, so you can pick a channel and see its board settings while analysis keeps running. Sound Buddy reads the console and never changes it. Shown only while Advanced features is on.",
  },
  {
    control: 'gradingProfile',
    noteId: 'grading-profile-note',
    text: "Casual / volunteer grades against today's thresholds. Broadcast-ready tightens every level, dynamic-range, and balance target — the same recording may grade lower. The report card always shows which profile graded it.",
  },
  {
    control: 'gradingBaseline',
    noteId: 'grading-baseline-note',
    text: 'The ideal EQ curve every band rule grades against — Too Hot / Too Quiet, the band-balance deduction, cut recommendations, and tonal symptoms measure the mix against this shape, not a flat line. Auto picks Worship service for live capture and by content type for files. Capture your best mix as a curve, or edit one by band.',
  },
  {
    control: 'gradingRubric',
    noteId: 'grading-rubric-note',
    text: 'Each threshold shows the active strictness profile\'s default until you change it. Edited values are absolute and stay put when you switch profiles; clear a field or press Reset to defaults to return to the profile. Changes re-grade the report card on screen immediately.',
  },
  {
    control: 'weeklyReminder',
    noteId: 'weekly-reminder-note',
    text: 'Off unless you turn it on. Sound Buddy shows a local notification on this Mac the evening before your service day, reminding you to record and grade it.',
  },
  {
    control: 'shareChurchName',
    noteId: 'share-church-name-note',
    text: 'Optional. Leave blank (default) and shared images contain no identifying information.',
  },
  {
    control: 'recordingFolder',
    noteId: 'recording-folder-note',
    text: 'New multitrack takes are saved here. This is the same folder as Recording folder in Storage, so a change in either place changes both. Takes you already recorded stay where they are.',
  },
  {
    control: 'storageDir',
    noteId: 'storage-note',
    text: "Record and analyze as much as you want — no limits on any tier. New recordings are saved here; anything you've already recorded stays in its current folder.",
  },
  {
    control: 'usageSignal',
    noteId: 'usage-signal-note',
    text: 'On by default. Turn it off here anytime. Sound Buddy sends only anonymous usage counts: which features get used (app opened, analysis run, report viewed or exported, feedback sent, a live coaching card shown, an EQ change and which of seven frequency bands it was in, and whether that band then measured closer to its target) plus app version, macOS version, platform, an anonymous install/session id, and the hour it happened. The audio Sound Buddy analyzes stays on your computer.',
  },
  {
    control: 'crashReporting',
    noteId: 'crash-reporting-note',
    text: 'Off unless you turn it on. When enabled, a crash sends only: app version, macOS version, the error message and stack trace (emails, license keys, and folder paths removed, and file names reduced to their base name), which screen you were on, and the names of recent app actions. The audio Sound Buddy analyzes stays on your computer.',
  },
  {
    control: 'liveAdjustments',
    noteId: 'live-adjustments-note',
    text: 'Off unless you turn it on. An early, experimental area for mix suggestions while you monitor or record in Live Capture. Nothing is analyzed or sent anywhere — turn this off anytime to hide it.',
  },
  {
    control: 'vocalAutoEq',
    noteId: 'vocal-auto-eq-note',
    text: 'Off unless you turn it on. While Analyze listens to a vocal channel, Sound Buddy measures the singer and suggests up to four EQ moves and a high-pass toward a vocal target, or toward a saved singer profile. The math is plain statistics on your computer: no AI, nothing sent anywhere, and nothing changed on your console.',
  },
  {
    control: 'vocalAutoEqConsoleWrite',
    noteId: 'vocal-auto-eq-console-write-note',
    text: 'Off unless you turn it on. This changes the EQ on your live console. When on, the Vocal EQ coach shows an Apply to console button that sets one channel\'s high-pass and up to four EQ bands, and an Undo on console button that puts back what the channel had. It writes only when you press the button, needs console access granted, and never touches faders, mutes or routing. Use it at soundcheck, not during a service.',
  },
  {
    control: 'virtualSoundcheckApply',
    noteId: 'virtual-soundcheck-apply-note',
    text: 'Lets the Soundcheck tab change settings on your live console. The tab appears when you turn on Virtual soundcheck smart mixing under Feature flags. Allow console access, then arm each session before you apply changes. Sound Buddy saves a snapshot of the console when you arm, and Revert puts back the settings it changed. Use it during a soundcheck with an empty stage.',
  },
  {
    control: 'lineCheckCalibration',
    noteId: 'line-check-calibration-note',
    text: 'Off unless you turn it on. An early, experimental line check that measures each input against its own reference before the mix is graded. Nothing about grading changes while this is off. Shown only while Advanced features is on.',
  },
  {
    control: 'consoleNetworkConsent',
    noteId: 'console-network-consent-note',
    text: 'Granted only when you explicitly allow it from the prompt shown the first time a live-console feature is turned on — there is no toggle here to turn it on. Revoking takes effect immediately and blocks further console reads until you grant it again.',
  },
  {
    control: 'secondaryMeasurementDevice',
    noteId: 'secondary-measurement-note',
    text: 'The room mic Sound Buddy measures the house with. While this is None (use board channel), Analyze listens to your Board measurement channel on your Input Device. If either one is not set, Analyze listens to your Mac\'s default input.',
  },
  {
    control: 'splCalibration',
    noteId: 'spl-calibration-note',
    text: 'Optional. Hold a handheld SPL meter where the room is measured, read it while Sound Buddy shows its live room level, and enter the meter’s number. Sound Buddy stores the difference and shows estimated dB SPL from then on. This is an uncalibrated estimate with no A/C weighting — it drifts if you change input gain or move the microphone, so recalibrate when either changes. Reset returns the readout to relative dBFS.',
  },
];

export const SETTINGS_SECTION_HELP: Record<SettingsSection, string> = {
  general: 'Workspace tabs, grading strictness, weekly reminders, and what appears on shared images.',
  audio: 'Rig, input device, board measurement channel, and meter cadence for live capture.',
  console: 'Read-only network access to your digital mixer.',
  storage: 'Where recordings and reports are saved on this Mac.',
  privacy: 'What Sound Buddy sends off this machine. Everything here is off unless you turn it on.',
  labs: 'Experimental features. Off by default — turn any of them off again anytime.',
  about: 'Version and license information for this copy of Sound Buddy.',
};

export function settingsHelpNoteId(control: SettingsControl): string {
  const entry = SETTINGS_HELP_ENTRIES.find((e) => e.control === control);
  if (!entry) throw new Error(`No Settings help entry for ${control} — add one to SETTINGS_HELP_ENTRIES`);
  return entry.noteId;
}

export function resolveSettingsHelp(active: SettingsControl | null, section: SettingsSection): string {
  const entry = active ? SETTINGS_HELP_ENTRIES.find((e) => e.control === active) : undefined;
  return entry ? entry.text : SETTINGS_SECTION_HELP[section];
}

export function settingsHelpHandlers(
  control: SettingsControl,
  setActive: (control: SettingsControl | null) => void
): SettingsHelpHandlers {
  const activate = () => setActive(control);
  const clear = () => setActive(null);
  // onFocus/onBlur are deferred a tick: React flushes focus/blur as discrete
  // (synchronous) events, so calling setActive directly re-renders the
  // control mid-click, before the browser's own native checked-toggle has
  // landed — Playwright (and real users) then see "clicking the checkbox
  // did not change its state". Deferring past the click's native event
  // dispatch avoids the race; onMouseEnter/onMouseLeave aren't part of that
  // dispatch sequence and don't need it.
  return {
    onMouseEnter: activate,
    onMouseLeave: clear,
    onFocus: () => setTimeout(activate, 0),
    onBlur: () => setTimeout(clear, 0),
  };
}
