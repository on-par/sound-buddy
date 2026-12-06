// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import InputLevelControl, { InputLevelPanel, formatTrimDb, errorCode } from './InputLevelControl';
import { TRIM_MIN_DB, TRIM_MAX_DB, type InputLevelView } from './input-level';
import { useLiveCaptureStore } from './stores/liveCaptureStore';

const noop = () => {};

function render(view: InputLevelView, peakDb: number | null = null): string {
  return renderToString(createElement(InputLevelPanel, { view, peakDb, onVolume: noop, onTrim: noop }));
}

const hardware: InputLevelView = { key: 'USB Audio Device', mode: 'hardware', volume: 0.42, trimDb: 0 };
const trim: InputLevelView = { key: 'Fixed Gain Mic', mode: 'trim', volume: null, trimDb: -7.5 };

function sliderAttrs(html: string): Record<string, string> {
  const tag = /<input[^>]*id="input-level-slider"[^>]*>/.exec(html)![0];
  return Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

describe('InputLevelPanel', () => {
  it('drives the hardware volume as a 0 to 100 percent slider', () => {
    const html = render(hardware);
    expect(sliderAttrs(html)).toMatchObject({ min: '0', max: '100', value: '42' });
    expect(html).toContain('id="input-level-volume"');
    expect(html).toContain('>42%<');
    expect(html).not.toContain('id="input-level-trim-note"');
    expect(html).not.toContain('id="input-level-trim-tag"');
    expect(html).not.toContain('id="input-level-trim-db"');
  });

  it('a device with no settable volume shows the trim state: tag and note, no hardware readout', () => {
    const html = render(trim);
    expect(html).toContain('id="input-level-trim-tag"');
    expect(html).toContain('id="input-level-trim-note"');
    expect(html).toContain('id="input-level-trim-db"');
    expect(html).not.toContain('id="input-level-volume"');
    // The tag sits in the slider row, beside the dB readout, not in the note.
    const row = html.split('id="input-level-trim-note"')[0];
    expect(row).toContain('id="input-level-trim-tag"');
    expect(row.indexOf('id="input-level-trim-db"')).toBeLessThan(row.indexOf('id="input-level-trim-tag"'));
  });

  it('drives the software trim in dB over the trim range and flags it as a trim', () => {
    const html = render(trim);
    expect(sliderAttrs(html)).toMatchObject({ min: String(TRIM_MIN_DB), max: String(TRIM_MAX_DB), value: '-7.5' });
    expect(html).toContain('data-mode="trim"');
    expect(html).toContain('id="input-level-trim-note"');
  });

  it('names the device the control is setting', () => {
    expect(render(trim)).toContain('Fixed Gain Mic');
  });

  it('fills the peak meter from the latest peak and empties it with no signal', () => {
    const hot = /aria-valuenow="(\d+)"/.exec(render(hardware, -1))![1];
    const quiet = /aria-valuenow="(\d+)"/.exec(render(hardware, -40))![1];
    expect(Number(hot)).toBeGreaterThan(Number(quiet));
    expect(render(hardware, null)).toContain('aria-valuenow="0"');
    expect(render(hardware, -6.04)).toContain('-6.0 dBFS');
  });

  it('shows a failed set beside the control', () => {
    expect(render({ ...hardware, error: 'CoreAudio said no' })).toContain('id="input-level-error"');
    expect(render(hardware)).not.toContain('id="input-level-error"');
  });
});

describe('formatTrimDb', () => {
  it('signs a boost and keeps one decimal', () => {
    expect(formatTrimDb(3)).toBe('+3.0 dB');
    expect(formatTrimDb(-12)).toBe('-12.0 dB');
    expect(formatTrimDb(0)).toBe('0.0 dB');
  });
});

describe('InputLevelControl', () => {
  afterEach(() => useLiveCaptureStore.setState({ lastMeasurementChannels: null }));

  it('renders nothing until the first device read lands', () => {
    useLiveCaptureStore.setState({ lastMeasurementChannels: [{ peak: -3 } as never] });
    expect(renderToString(createElement(InputLevelControl, { deviceName: '' }))).toBe('');
  });
});

describe('errorCode', () => {
  it('names a thrown IPC error by its code, else its name, never its message', () => {
    expect(errorCode(Object.assign(new Error('secret body'), { code: 'EPIPE' }))).toBe('EPIPE');
    expect(errorCode({ code: 13 })).toBe('13');
    expect(errorCode(new TypeError('secret body'))).toBe('TypeError');
    expect(errorCode('boom')).toBe('unknown');
    expect(errorCode(null)).toBe('unknown');
  });
});
