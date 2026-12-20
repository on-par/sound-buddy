// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import InputLevelControl, { InputLevelPanel, formatTrimDb } from './InputLevelControl';
import { TRIM_FINE_STEP_DB, METER_FLOOR_DB, type InputLevelView } from './input-level';
import { TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';
import { useLiveCaptureStore } from './stores/liveCaptureStore';

const noop = () => {};

interface RenderOpts { peakDb?: number | null; holdDb?: number | null; announce?: string }

function render(view: InputLevelView | null, { peakDb = null, holdDb = null, announce = '' }: RenderOpts = {}): string {
  return renderToString(createElement(InputLevelPanel, { view, peakDb, holdDb, announce, onVolume: noop, onTrim: noop }));
}

const hardware: InputLevelView = { key: 'USB Audio Device', mode: 'hardware', volume: 0.42, trimDb: 0 };
const trim: InputLevelView = { key: 'Fixed Gain Mic', mode: 'trim', volume: null, trimDb: -7.5 };

function tagAttrs(html: string, selector: RegExp): Record<string, string> {
  const tag = selector.exec(html)![0];
  return Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}
const sliderAttrs = (html: string) => tagAttrs(html, /<input[^>]*id="input-level-slider"[^>]*>/);
const textOf = (html: string, id: string) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html)?.[1];
const meterFillWidth = (html: string) => Number(/class="il-meter-fill" style="width:([\d.]+)%"/.exec(html)![1]);

describe('InputLevelPanel', () => {
  it('is a labelled group whose name matches the visible label and the slider name', () => {
    const html = render(hardware);
    const group = tagAttrs(html, /<div[^>]*id="input-level"[^>]*>/);
    expect(group.role).toBe('group');
    expect(group['aria-label']).toBe(/class="il-label"[^>]*>([^<]*)</.exec(html)![1]);
    expect(sliderAttrs(html)['aria-label']).toBe(group['aria-label']);
  });

  it('drives the hardware volume as a 0 to 100 percent slider and exposes the visible value', () => {
    const html = render(hardware);
    const slider = sliderAttrs(html);
    expect(slider).toMatchObject({ min: '0', max: '100', value: '42' });
    expect(slider['aria-valuetext']).toBe(textOf(html, 'input-level-volume'));
    expect(textOf(html, 'input-level-volume')).toMatch(/^42/);
    expect(slider.style).toContain('--il-pos:42%');
  });

  it('hardware shows no badge, info button, or trim note', () => {
    const html = render(hardware);
    expect(html).not.toContain('id="input-level-trim-tag"');
    expect(html).not.toContain('id="input-level-info"');
    expect(html).not.toContain('id="input-level-trim-note"');
    expect(html).not.toContain('id="input-level-trim-db"');
  });

  it('drives the software trim in dB over the trim range at the fine step', () => {
    const html = render(trim);
    const slider = sliderAttrs(html);
    expect(slider).toMatchObject({ min: String(TRIM_MIN_DB), max: String(TRIM_MAX_DB), step: String(TRIM_FINE_STEP_DB), value: '-7.5' });
    expect(slider['aria-valuetext']).toBe(textOf(html, 'input-level-trim-db'));
    expect(html).toContain('data-mode="trim"');
    expect(html).not.toContain('id="input-level-volume"');
  });

  it('trim shows the badge after the readout, then an info button described by the note popover', () => {
    const html = render(trim);
    expect(html.indexOf('id="input-level-trim-db"')).toBeLessThan(html.indexOf('id="input-level-trim-tag"'));
    expect(html.indexOf('id="input-level-trim-tag"')).toBeLessThan(html.indexOf('id="input-level-info"'));
    const info = tagAttrs(html, /<button[^>]*id="input-level-info"[^>]*>/);
    expect(info['aria-label']).toBeTruthy();
    expect(info.title).toBe(info['aria-label']);
    expect(info['aria-describedby']).toBe('input-level-trim-note');
  });

  it('the trim note is a closed tooltip popover, never an inline paragraph', () => {
    const html = render(trim);
    const note = tagAttrs(html, /<div[^>]*id="input-level-trim-note"[^>]*>/);
    expect(note.role).toBe('tooltip');
    expect(note).toHaveProperty('hidden');
    expect(html).not.toMatch(/<p[^>]*id="input-level-trim-note"/);
    expect(textOf(html, 'input-level-trim-note')!.length).toBeGreaterThan(0);
  });

  it('names the device, with the full name as its tooltip', () => {
    const html = render(trim);
    const device = tagAttrs(html, /<span[^>]*class="il-device"[^>]*>/);
    expect(device.title).toBe(trim.key);
    expect(device.tabindex).toBe('0');
    expect(html).toContain(`>${trim.key}<`);
  });

  it('fills the peak meter on the -80 to 0 dBFS scale and empties it with no signal', () => {
    expect(meterFillWidth(render(hardware, { peakDb: -65 }))).toBeCloseTo(18.75, 2);
    expect(meterFillWidth(render(hardware, { peakDb: -1 }))).toBeGreaterThan(meterFillWidth(render(hardware, { peakDb: -40 })));
    expect(meterFillWidth(render(hardware))).toBe(0);
    expect(render(hardware, { peakDb: -6.04 })).toContain('-6.0 dBFS');
  });

  it('exposes the meter in dBFS on its -80 to 0 scale, with the visible peak as its value text', () => {
    const html = render(hardware, { peakDb: -40 });
    const meter = tagAttrs(html, /<div[^>]*role="meter"[^>]*>/);
    expect(meter).toMatchObject({ 'aria-valuemin': String(METER_FLOOR_DB), 'aria-valuemax': '0', 'aria-valuenow': '-40' });
    expect(meter['aria-valuetext']).toBe(/class="il-peak[^"]*"[^>]*>([^<]*)</.exec(html)![1]);
    // No reading (or a peak under the floor): the meter rests at its floor.
    const quiet = tagAttrs(render(hardware, { peakDb: -95 }), /<div[^>]*role="meter"[^>]*>/);
    expect(quiet['aria-valuenow']).toBe(String(METER_FLOOR_DB));
    const none = tagAttrs(render(hardware), /<div[^>]*role="meter"[^>]*>/);
    expect(none['aria-valuenow']).toBe(String(METER_FLOOR_DB));
    expect(none).not.toHaveProperty('aria-valuetext');
  });

  it('marks the meter and the dBFS readout as clipping at or above the clip threshold only', () => {
    const hot = render(hardware, { peakDb: 0 });
    expect(hot).toMatch(/class="il-meter is-clip"/);
    expect(hot).toMatch(/class="il-peak is-clip"/);
    const fine = render(hardware, { peakDb: -12 });
    expect(fine).not.toContain('is-clip');
  });

  it('draws a peak-hold tick at the held peak, and none without one', () => {
    const html = render(hardware, { peakDb: -40, holdDb: -20 });
    expect(Number(/class="il-meter-hold" style="left:([\d.]+)%"/.exec(html)![1])).toBeCloseTo(75, 2);
    expect(render(hardware, { peakDb: -40 })).not.toContain('il-meter-hold');
  });

  it('carries the throttled peak announcement in a polite live region', () => {
    const html = render(hardware, { peakDb: -40, announce: 'announced' });
    const live = tagAttrs(html, /<span[^>]*aria-live="polite"[^>]*>/);
    expect(live.class).toBe('il-sr');
    expect(html).toMatch(/aria-live="polite"[^>]*>announced</);
  });

  it('before a device read lands it is disabled with one placeholder for the device, value, and peak', () => {
    const html = render(null, { peakDb: -3, holdDb: -3 });
    expect(tagAttrs(html, /<div[^>]*id="input-level"[^>]*>/)['aria-disabled']).toBe('true');
    expect(sliderAttrs(html)).toHaveProperty('disabled');
    const placeholder = /class="il-device"[^>]*>([^<]*)</.exec(html)![1];
    expect(placeholder.length).toBeGreaterThan(0);
    expect(textOf(html, 'input-level-volume')).toBe(placeholder);
    expect(/class="il-peak[^"]*"[^>]*>([^<]*)</.exec(html)![1]).toBe(placeholder);
    expect(meterFillWidth(html)).toBe(0);
    expect(html).not.toContain('il-meter-hold');
    expect(html).not.toContain('is-clip');
    expect(html).not.toContain('id="input-level-trim-tag"');
    expect(html).not.toContain('id="input-level-info"');
  });

  it('before a device read lands the live region stays silent and the placeholder is no tab stop', () => {
    const html = render(null, { peakDb: -3, announce: 'announced' });
    expect(html).not.toContain('announced');
    expect(tagAttrs(html, /<span[^>]*class="il-device"[^>]*>/)).not.toHaveProperty('tabindex');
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

  it('holds its place disabled, with no meter, until the first device read lands', () => {
    useLiveCaptureStore.setState({ lastMeasurementChannels: [{ peak: -3 } as never] });
    const html = renderToString(createElement(InputLevelControl, { deviceName: '' }));
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('class="il-meter-fill" style="width:0%"');
  });
});
