// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import {
  SETTINGS_HELP_ENTRIES,
  SETTINGS_SECTION_HELP,
  settingsHelpNoteId,
  resolveSettingsHelp,
  settingsHelpHandlers,
} from './settings-help';
import { SETTINGS_SECTIONS, settingsSectionFor, type SettingsControl } from './SettingsPanel';

describe('resolveSettingsHelp', () => {
  it("returns the active row's entry text", () => {
    const entry = SETTINGS_HELP_ENTRIES.find((e) => e.control === 'usageSignal');
    expect(entry).toBeDefined();
    expect(entry!.text.length).toBeGreaterThan(0);
    const text = resolveSettingsHelp('usageSignal', 'privacy');
    expect(text).toBe(entry!.text);
  });

  it('returns the section description when nothing is active', () => {
    for (const section of SETTINGS_SECTIONS) {
      expect(resolveSettingsHelp(null, section)).toBe(SETTINGS_SECTION_HELP[section]);
    }
  });

  it('keys off the active row, not the current pane', () => {
    expect(resolveSettingsHelp('gradingProfile', 'privacy')).toBe(
      SETTINGS_HELP_ENTRIES.find((e) => e.control === 'gradingProfile')?.text
    );
  });

  it('falls back to the section description for a control with no help entry', () => {
    expect(resolveSettingsHelp('version', 'about')).toBe(SETTINGS_SECTION_HELP.about);
  });
});

describe('settingsHelpNoteId', () => {
  it('returns the note id for a control with a help entry', () => {
    expect(settingsHelpNoteId('crashReporting')).toBe('crash-reporting-note');
  });

  it('returns the note id for the Advanced features control', () => {
    expect(settingsHelpNoteId('advancedFeatures')).toBe('advanced-features-note');
  });

  it('throws an actionable error for a control with no help entry', () => {
    expect(() => settingsHelpNoteId('version')).toThrow(/SETTINGS_HELP_ENTRIES/);
  });
});

describe('settingsHelpHandlers', () => {
  it('onMouseEnter activates the control synchronously', () => {
    const setActive = vi.fn();
    const handlers = settingsHelpHandlers('usageSignal', setActive);
    handlers.onMouseEnter();
    expect(setActive).toHaveBeenCalledWith('usageSignal');
  });

  it('onMouseLeave clears the active control synchronously', () => {
    const setActive = vi.fn();
    const handlers = settingsHelpHandlers('usageSignal', setActive);
    handlers.onMouseLeave();
    expect(setActive).toHaveBeenCalledWith(null);
  });

  // onFocus/onBlur are deferred a tick (not called synchronously) — firing
  // setActive synchronously from a focus/blur handler races React's discrete
  // event flush against the browser's native checkbox-toggle default action,
  // which silently drops the click (reproduced against the built app with
  // Playwright: "locator.check: Clicking the checkbox did not change its
  // state" on #usage-signal-toggle once its label carried a synchronous
  // onFocus). Deferring past the current task avoids the race.
  it('onFocus activates the control on a deferred tick, not synchronously', () => {
    vi.useFakeTimers();
    const setActive = vi.fn();
    const handlers = settingsHelpHandlers('usageSignal', setActive);
    handlers.onFocus();
    expect(setActive).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(setActive).toHaveBeenCalledWith('usageSignal');
    vi.useRealTimers();
  });

  it('onBlur clears the active control on a deferred tick, not synchronously', () => {
    vi.useFakeTimers();
    const setActive = vi.fn();
    const handlers = settingsHelpHandlers('usageSignal', setActive);
    handlers.onBlur();
    expect(setActive).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(setActive).toHaveBeenCalledWith(null);
    vi.useRealTimers();
  });
});

describe('Listen live help copy (#1482)', () => {
  const entry = () => SETTINGS_HELP_ENTRIES.find((e) => e.control === 'secondaryMeasurementDevice');

  it('gives the room-mic row its own note id', () => {
    expect(settingsHelpNoteId('secondaryMeasurementDevice')).toBe('secondary-measurement-note');
  });

  it('names Advanced features and Listen live as the enabling condition', () => {
    const text = entry()?.text ?? '';
    expect(text).toContain('Advanced features');
    expect(text).toContain('Listen live');
  });

  it('shows that copy instead of the Audio section fallback when the row is active', () => {
    expect(resolveSettingsHelp('secondaryMeasurementDevice', 'audio')).toBe(entry()?.text);
    expect(resolveSettingsHelp('secondaryMeasurementDevice', 'audio')).not.toBe(SETTINGS_SECTION_HELP.audio);
  });

  it('leaves no Listen live copy implying a line-check calibration dependency', () => {
    for (const e of SETTINGS_HELP_ENTRIES) {
      if (!e.text.includes('Listen live')) continue;
      expect(e.text).not.toMatch(/line[- ]?check|calibrat/i);
    }
  });
});

describe('SETTINGS_HELP_ENTRIES table integrity', () => {
  it('has a unique noteId ending in -note for every entry', () => {
    const seen = new Set<string>();
    for (const entry of SETTINGS_HELP_ENTRIES) {
      expect(entry.noteId.endsWith('-note')).toBe(true);
      expect(seen.has(entry.noteId)).toBe(false);
      seen.add(entry.noteId);
    }
  });

  it('has exactly one Advanced features entry with a unique note id', () => {
    const entries = SETTINGS_HELP_ENTRIES.filter((entry) => entry.control === 'advancedFeatures');
    expect(entries).toHaveLength(1);
    expect(entries[0].noteId).toBe('advanced-features-note');
    expect(entries[0].text).toContain('Analyze, History, and Report Card');
  });

  it('maps every entry control to a real section', () => {
    for (const entry of SETTINGS_HELP_ENTRIES) {
      expect(() => settingsSectionFor(entry.control as SettingsControl)).not.toThrow();
    }
  });

  it('has non-empty text for every entry', () => {
    for (const entry of SETTINGS_HELP_ENTRIES) {
      expect(entry.text.length).toBeGreaterThan(0);
    }
  });

  it('has a non-empty SETTINGS_SECTION_HELP description for every section', () => {
    for (const section of SETTINGS_SECTIONS) {
      expect(SETTINGS_SECTION_HELP[section].length).toBeGreaterThan(0);
    }
  });
});
