// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  recordButtonView,
  recordButtonAction,
  recordButtonGlyph,
  sessionTabCaptureHTML,
  RECORD_START_ARIA_LABEL,
  RECORD_STOP_ARIA_LABEL,
  RECORD_STARTING_ARIA_LABEL,
  RECORD_STOPPING_ARIA_LABEL,
} from './record-transport';

const ARIA_LABELS = [RECORD_START_ARIA_LABEL, RECORD_STOP_ARIA_LABEL, RECORD_STARTING_ARIA_LABEL, RECORD_STOPPING_ARIA_LABEL];

describe('recordButtonView', () => {
  it('maps idle and monitoring to enabled Record controls', () => {
    const view = recordButtonView('idle');
    // The record button is a no-text red-circle toggle (#777): the view model
    // no longer carries a visible label, only the a11y label.
    expect(view).toEqual({
      phase: 'idle',
      disabled: false,
      ariaLabel: RECORD_START_ARIA_LABEL,
    });
    expect(recordButtonView('monitoring')).toEqual({
      phase: 'monitoring',
      disabled: false,
      ariaLabel: RECORD_START_ARIA_LABEL,
    });
  });

  it('maps starting-record to a disabled Record control', () => {
    const view = recordButtonView('starting-record');
    expect(view).toEqual({
      phase: 'starting-record',
      disabled: true,
      ariaLabel: RECORD_STARTING_ARIA_LABEL,
    });
  });

  it('maps recording to an enabled Stop control', () => {
    const view = recordButtonView('recording');
    expect(view).toEqual({
      phase: 'recording',
      disabled: false,
      ariaLabel: RECORD_STOP_ARIA_LABEL,
    });
  });

  it('maps stopping to a disabled pressed control', () => {
    const view = recordButtonView('stopping');
    expect(view).toEqual({
      phase: 'stopping',
      disabled: true,
      ariaLabel: RECORD_STOPPING_ARIA_LABEL,
    });
  });
});

describe('recordButtonAction', () => {
  it('returns record for enabled idle or monitoring phases', () => {
    expect(recordButtonAction('idle')).toBe('record');
    expect(recordButtonAction('monitoring')).toBe('record');
  });

  it('returns stop for recording', () => {
    expect(recordButtonAction('recording')).toBe('stop');
  });

  it('returns null for transitional phases', () => {
    expect(recordButtonAction('starting-record')).toBeNull();
    expect(recordButtonAction('stopping')).toBeNull();
  });
});

// #1650: the same control swaps its inner circle for a square (the standard
// stop glyph) while a take is pressed — recording, and the Saving/Stopping
// beat that follows it.
describe('recordButtonGlyph', () => {
  it('is the record circle when idle, monitoring, or starting', () => {
    expect(recordButtonGlyph('idle')).toBe('circle');
    expect(recordButtonGlyph('monitoring')).toBe('circle');
    expect(recordButtonGlyph('starting-record')).toBe('circle');
  });

  it('is the stop square while recording or stopping', () => {
    expect(recordButtonGlyph('recording')).toBe('square');
    expect(recordButtonGlyph('stopping')).toBe('square');
  });
});

describe('sessionTabCaptureHTML', () => {
  it('renders the shared Record view with stable, accessible markup', () => {
    expect(sessionTabCaptureHTML(recordButtonView('monitoring'))).toContain('id="daw-session-record"');
    expect(sessionTabCaptureHTML(recordButtonView('monitoring'))).toContain(`aria-label="${RECORD_START_ARIA_LABEL}"`);
    expect(sessionTabCaptureHTML(recordButtonView('monitoring'))).toContain('aria-pressed="false"');
  });

  it('renders pressed Stop and disabled transition states from the same view', () => {
    expect(sessionTabCaptureHTML(recordButtonView('recording'))).toContain('aria-pressed="true"');
    expect(sessionTabCaptureHTML(recordButtonView('recording'))).toContain('>Stop<');
    const stopping = sessionTabCaptureHTML(recordButtonView('stopping'));
    expect(stopping).toContain('daw-session-record--stopping');
    expect(stopping).toContain(`aria-label="${RECORD_STOPPING_ARIA_LABEL}"`);
    expect(stopping).toContain('aria-pressed="true"');
    expect(stopping).toContain(' disabled');

    const starting = sessionTabCaptureHTML(recordButtonView('starting-record'));
    expect(starting).toContain('daw-session-record--starting-record');
    expect(starting).toContain(`aria-label="${RECORD_STARTING_ARIA_LABEL}"`);
    expect(starting).toContain('aria-pressed="false"');
    expect(starting).toContain(' disabled');
  });
});

describe('Record control accessible names', () => {
  it('gives every phase its own name', () => {
    expect(new Set(ARIA_LABELS).size).toBe(ARIA_LABELS.length);
  });

  it('uses no dash in any name (copy rule)', () => {
    for (const label of ARIA_LABELS) expect(label).not.toMatch(/[-\u2013\u2014]/);
  });

  it('names the recording phase by what a press does, for the Session toolbar too', () => {
    expect(sessionTabCaptureHTML(recordButtonView('recording'))).toContain(`aria-label="${RECORD_STOP_ARIA_LABEL}"`);
  });
});
