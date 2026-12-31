// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The #mode-tabs bar (TD-001 slice 6e, #703) — portaled by App.tsx onto
// #mode-tabs, replacing inline-app.js's static button markup + its
// .mode-tab click listener with a component driven by
// liveCaptureStore.appMode. Renders the same top-level workspace buttons
// to define (same ids/data-mode/icons), then resolves + applies each click
// through mode-switch.ts's resolveModeSwitch/switchMode.

import { useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useSettingsStore } from './stores/settingsStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { resolveModeSwitch, switchMode, enterAnalyzeFromTab, type ModeSwitchRequest } from './mode-switch';
import { isModeFlagEnabled, isRecordTabAvailable, visibleTabModes } from './simple-mode';
import { iconSvg } from './report-card';

interface TabDef {
  mode: ModeSwitchRequest;
  id?: string;
  icon: string;
  label: string;
  lock?: boolean;
  isNew?: boolean;
}

export const SOUNDCHECK_TAB_LABEL = 'Soundcheck';

// Verbatim port of root-markup.html's 9 buttons, minus Report Card, which
// #1507 removed from the top bar. It stays reachable via
// switchMode('reportcard') / openReportCard() (see mode-switch.ts).
// Record is second (Analyze | Record | History | ...). It has no lock: Free
// users have the tab hidden by CSS (body.not-pro, app.css) instead.
const TABS: TabDef[] = [
  { mode: 'analyze', id: 'nav-analyze', icon: 'activity', label: 'Analyze' },
  { mode: 'record', id: 'nav-record', icon: 'circle', label: 'Record' },
  { mode: 'history', id: 'nav-history', icon: 'clock', label: 'History' },
  { mode: 'dir', icon: 'folder', label: 'Directory' },
  { mode: 'live', icon: 'radio', label: 'Session', lock: true },
  { mode: 'console', icon: 'sliders', label: 'Console' },
  { mode: 'mixer', icon: 'mixer', label: 'Mixer', isNew: true },
  { mode: 'soundcheck', icon: 'play', label: SOUNDCHECK_TAB_LABEL },
  { mode: 'recent', icon: 'clock', label: 'Recent' },
  { mode: 'guide', icon: 'clipboard-check', label: 'Build Guide' },
  { mode: 'ringout', icon: 'waves', label: 'Ring Out' },
];

// Decision F: the Record tab's accessible name while a take is starting,
// recording, or saving. The visible label stays "Record"; the red dot says
// the rest.
export const RECORD_TAB_RECORDING_LABEL = 'Record, recording now';

const REC_DOT_HTML = '<span class="tab-rec-dot" aria-hidden="true"></span>';

function tabHtml(tab: TabDef, rolling: boolean): string {
  return iconSvg(tab.icon, 16) + tab.label + (tab.lock ? `<span class="tab-lock">${iconSvg('lock', 11)}</span>` : '')
    + (tab.isNew ? '<span class="tab-new">NEW</span>' : '')
    + (rolling ? REC_DOT_HTML : '');
}

export default function ModeTabs(): JSX.Element {
  const appMode = useStoreShallow(useLiveCaptureStore, (s) => s.appMode);
  const settings = useStoreShallow(useSettingsStore, (s) => s.settings);
  const featureFlags = useStoreShallow(useSettingsStore, (s) => s.featureFlags);
  const takePhase = useStoreShallow(useRecordTakeStore, (s) => s.phase);
  const visibleModes = visibleTabModes(settings);
  // Decision C: the record flag OR a take in flight, so turning the setting
  // off mid take never hides Stop. Decision F: a take in flight also marks
  // the tab from every workspace.
  const recordAvailable = isRecordTabAvailable(featureFlags, takePhase);
  const rolling = takePhase !== 'idle';
  // Final nav consolidation quirk (#547, epic e17): History is a flag-only
  // entry that delegates to Recent's real switch but visually marks itself
  // active anyway (inline-app.js's old tab.classList.add('active') after the
  // delegated .click()) — local state since liveCaptureStore.appMode never
  // becomes 'history' itself. Cleared by any real (non-history) switch.
  const [historyActive, setHistoryActive] = useState(false);

  /* c8 ignore start -- click dispatch; needs a real DOM click event to
     exercise (no jsdom in this harness). Covered by e2e specs that drive the
     .mode-tab click idiom, notably tests/e2e/analyze-listen-live.spec.ts for
     the Analyze entry rule (#1485). resolveModeSwitch/switchMode and the
     Analyze teardown + entry (enterAnalyzeFromTab) are exhaustively
     unit-tested in mode-switch.test.ts. */
  function handleClick(mode: ModeSwitchRequest): void {
    const decision = resolveModeSwitch(mode, useLiveCaptureStore.getState().appMode);
    if (decision.type === 'noop') return;
    if (decision.type === 'analyzeEntry') { void enterAnalyzeFromTab(); return; }
    if (decision.type === 'redirect') {
      handleClick(decision.mode);
      setHistoryActive(true);
      return;
    }
    setHistoryActive(false);
    switchMode(decision.mode);
  }
  /* c8 ignore stop */

  return (
    <>
      {TABS.map((tab) => {
        const isRecord = tab.mode === 'record';
        const tabRolling = isRecord && rolling;
        return (
          <button
            key={tab.mode}
            type="button"
            className={`mode-tab${tab.mode === appMode || (tab.mode === 'history' && historyActive) ? ' active' : ''}`}
            id={tab.id}
            data-mode={tab.mode}
            data-recording={tabRolling ? 'true' : undefined}
            aria-label={tabRolling ? RECORD_TAB_RECORDING_LABEL : undefined}
            hidden={!visibleModes.includes(tab.mode) || !isModeFlagEnabled(tab.mode, featureFlags) || (isRecord && !recordAvailable)}
            /* c8 ignore next -- click dispatch, see handleClick's ignore note above */
            onClick={() => handleClick(tab.mode)}
            dangerouslySetInnerHTML={{ __html: tabHtml(tab, tabRolling) }}
          />
        );
      })}
    </>
  );
}
