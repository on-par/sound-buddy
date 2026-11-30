// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The first-run onboarding welcome overlay (#69, TD-001 slice 6f, #704) —
// portaled by App.tsx onto #onboarding-island, replacing inline-app.js's
// initOnboarding. Markup is copied verbatim from the old static
// root-markup.html (same ids/classes) so tests/onboarding.spec.ts's
// selectors keep working unmodified. Icons render inline
// (dangerouslySetInnerHTML) rather than via data-icon — see
// CurveEditorDialog.tsx's identical note.

import { useEffect, type JSX } from 'react';
import { iconSvg } from './report-card';
import { isSimpleMode } from './simple-mode';
import { useStoreShallow } from './stores/useStoreShallow';
import { useOnboardingStore } from './stores/onboardingStore';
import { useSettingsStore } from './stores/settingsStore';
import { commitInstantSetting } from './settings-instant-apply';

const DEFAULT_COPY = 'Sound Buddy scores your mix and hands back a clear report card — an overall '
  + 'grade, level and dynamics readouts, and the EQ moves that matter. No setup, no settings, and no '
  + 'audio gear required to get started. Run your first analysis on a sample recording and see your '
  + 'report card in seconds.';
// v0.9.18: usage signals are on by default — say so on first run, plainly,
// with a one-click way out (the same setting as Settings → Privacy).
const USAGE_DISCLOSURE_COPY = 'Sound Buddy sends anonymous usage counts, like which features get used. '
  + 'Never audio, recordings, file names, or anything that identifies you or your church. '
  + 'You can turn this off here or anytime in Settings → Privacy.';
const SIMPLE_COPY = "Click Analyze and choose last Sunday's recording - Sound Buddy hands back a grade and the fixes to make.";

export default function OnboardingDialog(): JSX.Element {
  const { dialogOpen, phase, copyOverride, runButtonLabel } = useStoreShallow(useOnboardingStore, (s) => ({
    dialogOpen: s.dialogOpen,
    phase: s.phase,
    copyOverride: s.copyOverride,
    runButtonLabel: s.runButtonLabel,
  }));
  const settings = useStoreShallow(useSettingsStore, (s) => s.settings);
  const copy = copyOverride ?? (isSimpleMode(settings) ? SIMPLE_COPY : DEFAULT_COPY);
  const showUsageDisclosure = settings?.usageSignalEnabled === true;

  /* c8 ignore start -- document-level Escape close, no jsdom in this harness;
     covered by app/tests/onboarding.spec.ts's skip-flow test. */
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const s = useOnboardingStore.getState();
      if (e.key === 'Escape' && s.dialogOpen && s.phase !== 'progress') useOnboardingStore.getState().close();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  /* c8 ignore stop */

  return (
    <div
      id="onboarding-dialog"
      className="rig-dialog"
      style={{ display: dialogOpen ? 'flex' : 'none' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      /* c8 ignore next -- click dispatch, no jsdom */
      onClick={(e) => { if (e.target === e.currentTarget && phase !== 'progress') useOnboardingStore.getState().close(); }}
    >
      <div className="rig-dialog-card onboarding-card">
        <div className="onboarding-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: iconSvg('waveform', 16) }} />
        <h2 id="onboarding-title" className="onboarding-title">Welcome to Sound Buddy</h2>
        <p className="onboarding-copy" id="onboarding-copy">{copy}</p>
        <div className="onboarding-actions" id="onboarding-actions">
          <button
            type="button"
            id="onboarding-skip"
            className="btn btn-secondary"
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => useOnboardingStore.getState().close()}
          >
            Skip for now
          </button>
          <button
            type="button"
            id="onboarding-run"
            className="btn btn-primary"
            dangerouslySetInnerHTML={{ __html: iconSvg('waveform', 16) + runButtonLabel }}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => { void useOnboardingStore.getState().runFirstAnalysis(); }}
          />
        </div>
        {showUsageDisclosure && (
          <p className="onboarding-usage-disclosure" id="onboarding-usage-disclosure">
            {USAGE_DISCLOSURE_COPY}{' '}
            <button
              type="button"
              id="onboarding-usage-off"
              className="btn-link"
              /* c8 ignore next -- click dispatch, no jsdom; the setting write is covered by settings-instant-apply.test.ts */
              onClick={() => void commitInstantSetting(useSettingsStore, 'usageSignalEnabled', false)}
            >
              Turn off
            </button>
          </p>
        )}
        <div className="onboarding-progress" id="onboarding-progress" style={{ display: phase === 'progress' ? 'flex' : 'none' }}>
          <span className="spin" />
          <span id="onboarding-progress-text">Analyzing your first recording…</span>
        </div>
      </div>
    </div>
  );
}
