// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab rig bar: a picker over saved record rigs, Recall Rig, Save
// Rig (named through the shared window.rigDialog prompt) and Delete Rig
// (confirmed through the same prompt). Record rigs are their own list
// (recordTakeStore), separate from Session capture rigs. Disabled while a
// take runs. Rules: record-panel-view.ts rigBarView / promptSaveRig /
// confirmDeleteRig.

import { useState, type JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { iconSvg } from './report-card';
import {
  confirmDeleteRig,
  promptSaveRig,
  rigBarView,
  DELETE_RIG_LABEL,
  RECALL_RIG_LABEL,
  RIG_BAR_LABEL,
  RIG_SELECT_LABEL,
  SAVE_RIG_LABEL,
} from './record-panel-view';

const CARET_SIZE = 14;

export default function RecordRigBar(): JSX.Element {
  const take = useStoreShallow(useRecordTakeStore, (s) => ({
    phase: s.phase,
    rigs: s.rigs,
    rigId: s.rigId,
    armedCount: s.armed.length,
  }));
  const [choice, setChoice] = useState<string | null>(null);
  const view = rigBarView({ rigs: take.rigs, rigId: take.rigId, choice, takePhase: take.phase, armedCount: take.armedCount });

  /* c8 ignore start -- click dispatch, no jsdom; the prompt flows are
     promptSaveRig / confirmDeleteRig (record-panel-view.test.ts) and the store
     actions are recordTakeStore.test.ts */
  function onSave(): void {
    void promptSaveRig(window.rigDialog, view.activeName, (name) => useRecordTakeStore.getState().saveRig(name));
  }
  function onRecall(): void {
    void useRecordTakeStore.getState().recallRig(view.selected);
  }
  function onDelete(): void {
    const rig = take.rigs.find((r) => r.id === view.selected);
    void confirmDeleteRig(window.rigDialog, rig, (id) => useRecordTakeStore.getState().deleteRig(id));
  }
  /* c8 ignore stop */

  return (
    <div className="record-rig-bar" role="group" aria-label={RIG_BAR_LABEL}>
      <div className="select-wrap record-rig-select-wrap">
        <select
          id="record-rig-select"
          aria-label={RIG_SELECT_LABEL}
          value={view.selected}
          disabled={view.locked || !view.hasRigs}
          /* c8 ignore next -- change dispatch, no jsdom */
          onChange={(e) => setChoice(e.target.value)}
        >
          {view.hasRigs
            ? view.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)
            : <option value="">{RIG_SELECT_LABEL}</option>}
        </select>
        <span className="select-caret" dangerouslySetInnerHTML={{ __html: iconSvg('chevron-down', CARET_SIZE) }} />
      </div>
      <button type="button" id="record-rig-recall" className="btn btn-secondary sm" disabled={view.recallDisabled} onClick={onRecall}>
        {RECALL_RIG_LABEL}
      </button>
      <button
        type="button"
        id="record-rig-save"
        className="btn btn-secondary sm"
        disabled={view.saveDisabled}
        title={view.saveTitle ?? undefined}
        onClick={onSave}
      >
        {SAVE_RIG_LABEL}
      </button>
      <button type="button" id="record-rig-delete" className="btn btn-ghost sm" disabled={view.deleteDisabled} onClick={onDelete}>
        {DELETE_RIG_LABEL}
      </button>
    </div>
  );
}
