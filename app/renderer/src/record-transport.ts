// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure phase/view/action derivation for the Session toolbar Record control
// (#daw-session-record, sessionTabCaptureHTML below) and the Session capture
// phase routing in LiveCapturePanel. CapturePhase remains owned by the
// classic live-transition-state model; no render target reads raw store
// flags or derives capture eligibility itself.

import type { CapturePhase } from './LiveControls';
import { RECORD_START_LABEL, RECORD_STARTING_LABEL, RECORD_STOP_LABEL, RECORD_STOPPING_LABEL } from './record-take';

export type RecordButtonPhase = CapturePhase;
export type RecordButtonAction = 'record' | 'stop' | null;

// The ariaLabel carries the state for screen readers, named by what a press
// does; the recording phase's pressed state is aria-pressed.
export interface RecordButtonViewModel {
  phase: RecordButtonPhase;
  disabled: boolean;
  ariaLabel: string;
}

// The same words as the Record tab transport (record-take.ts).
export const RECORD_START_ARIA_LABEL = RECORD_START_LABEL;
export const RECORD_STOP_ARIA_LABEL = RECORD_STOP_LABEL;
export const RECORD_STARTING_ARIA_LABEL = RECORD_STARTING_LABEL;
export const RECORD_STOPPING_ARIA_LABEL = RECORD_STOPPING_LABEL;

export function recordButtonView(phase: CapturePhase): RecordButtonViewModel {
  if (phase === 'starting-record') {
    return { phase, disabled: true, ariaLabel: RECORD_STARTING_ARIA_LABEL };
  }
  if (phase === 'recording') {
    return { phase, disabled: false, ariaLabel: RECORD_STOP_ARIA_LABEL };
  }
  if (phase === 'stopping') {
    return { phase, disabled: true, ariaLabel: RECORD_STOPPING_ARIA_LABEL };
  }
  return {
    phase,
    disabled: false,
    ariaLabel: RECORD_START_ARIA_LABEL,
  };
}

// #1650: the control's inner glyph: the record circle, swapped for a square
// (the standard stop glyph) while pressed, so the same button reads as Stop.
// The Record tab transport draws it (record-panel-view.ts transportView).
export type RecordButtonGlyph = 'circle' | 'square';

export function recordButtonGlyph(phase: RecordButtonPhase): RecordButtonGlyph {
  return phase === 'recording' || phase === 'stopping' ? 'square' : 'circle';
}

export function recordButtonAction(phase: RecordButtonPhase): RecordButtonAction {
  if (phase === 'idle' || phase === 'monitoring') return 'record';
  if (phase === 'recording') return 'stop';
  return null;
}

/** Raw Session-toolbar adapter over the shared record-control view. */
export function sessionTabCaptureHTML(view: RecordButtonViewModel): string {
  const pressed = view.phase === 'recording' || view.phase === 'stopping';
  const label = view.phase === 'recording' ? 'Stop' : 'Record';
  return `<button type="button" class="daw-session-record daw-session-record--${view.phase}" id="daw-session-record" aria-label="${view.ariaLabel}" aria-pressed="${pressed}"${view.disabled ? ' disabled' : ''}>${label}</button>`;
}
