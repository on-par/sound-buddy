// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import InputLevelControl, { InputLevelPanel, formatTrimDb } from './InputLevelControl';
import type { InputLevelView } from './input-level';
import { TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';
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

function attrsOf(html: string, tagName: string, className: string): Record<string, string> {
  const tag = new RegExp(`<${tagName}[^>]*class="${className}"[^>]*>`).exec(html)![0];
  return Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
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

  it('names the device the control is setting in the label tooltip, not as inline text', () => {
    const html = render(trim);
    expect(attrsOf(html, 'span', 'input-level-label')).toMatchObject({ title: 'Fixed Gain Mic' });
    expect(html).not.toContain('>Fixed Gain Mic<');
  });

  it('keeps the trim note behind an info icon: no inline paragraph, the note is its tooltip and accessible name', () => {
    const html = render(trim);
    expect(html).not.toMatch(/<p[^>]*id="input-level-trim-note"/);
    const note = /<span[^>]*id="input-level-trim-note"[^>]*>(.*?)<\/span>/.exec(html)!;
    const attrs = Object.fromEntries([...note[0].matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    expect(attrs).toMatchObject({ role: 'img', tabindex: '0' });
    expect(attrs['aria-label'].length).toBeGreaterThan(0);
    expect(attrs.title).toBe(attrs['aria-label']);
    expect(note[1]).toContain('<svg');
  });

  it('puts the peak reading in the meter tooltip rather than inline text', () => {
    const meter = attrsOf(render(hardware, -6.04), 'div', 'input-level-meter');
    expect(meter).toMatchObject({ role: 'meter', 'aria-label': 'Input peak' });
    expect(meter.title).toContain('-6.0');
    expect(attrsOf(render(hardware, null), 'div', 'input-level-meter').title).toBeUndefined();
    expect(render(hardware, -6.04)).not.toContain('input-level-peak');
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
