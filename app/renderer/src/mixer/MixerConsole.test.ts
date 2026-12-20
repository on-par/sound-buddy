// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { ConsoleDetail, ConsoleStrip, Knob, Lamp, MixerConsole, MUTE_STATE, STATE_OFF, STATE_ON, travelStyle } from './MixerConsole';
import {
  CONSOLE_NO_CHANNELS,
  CONSOLE_PICK_STRIP,
  CONSOLE_VIEW_ONLY,
  EQ_NOT_READ,
  FADER_TICKS,
  MASTER_TAG,
  METER_SEGMENTS,
  MUTED_TAG,
  consoleSurfaceView,
  knobView,
  type ConsoleSurfaceInput,
} from './console-surface';
import type { ConsoleChannelStateDto, ConsoleStripDetailDto, ConsoleSurfacesDto } from '../../../electron/ipc/api';

const NOW = 50_000;

function channel(index: number, on = true): ConsoleChannelStateDto {
  return {
    index,
    name: `Ch${index}`,
    faderDb: -10,
    on,
    color: { base: 'green', inverted: false },
    icon: null,
    dynamics: { on: false, mode: 'COMP', thr: 0, ratio: 1, knee: 0, mgain: 0 },
  };
}

const DETAIL: ConsoleStripDetailDto = {
  index: 1,
  preamp: { value: { trim: 2, invert: false, hpf: { on: true, slope: 12, freq: 90 } }, readAt: NOW - 1000 },
  gate: null,
  eq: {
    value: {
      on: true,
      bands: [
        { type: 'LShv', freq: '120', gain: 2, q: 2 },
        { type: 'PEQ', freq: '500', gain: -3, q: 2 },
        { type: 'PEQ', freq: '2k00', gain: 1, q: 2 },
        { type: 'HShv', freq: '10k0', gain: 0, q: 2 },
      ],
    },
    readAt: NOW - 2000,
  },
  sends: null,
};

const SURFACES: ConsoleSurfacesDto = {
  buses: [{ kind: 'bus', index: 1, name: { value: 'Wedges', readAt: NOW }, mix: { value: { on: false, faderDb: -3 }, readAt: NOW } }],
  main: { kind: 'main', index: null, name: null, mix: { value: { on: true, faderDb: 0 }, readAt: NOW } },
};

function input(overrides: Partial<ConsoleSurfaceInput> = {}): ConsoleSurfaceInput {
  return {
    channels: Array.from({ length: 20 }, (_, i) => channel(i + 1, i !== 1)),
    meters: Array.from({ length: 20 }, () => 0.3),
    metersAvailable: true,
    stripDetail: [DETAIL],
    surfaces: SURFACES,
    selected: 1,
    bankId: null,
    band: 2,
    now: NOW,
    ...overrides,
  };
}

function render(overrides: Partial<ConsoleSurfaceInput> = {}): string {
  const i = input(overrides);
  return renderToString(createElement(MixerConsole, { view: consoleSurfaceView(i), selected: i.selected }));
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe('MixerConsole', () => {
  it('renders the bank bar with the shown bank pressed', () => {
    const html = render();
    expect(count(html, 'data-bank=')).toBe(3);
    expect(html).toMatch(/class="mxc-bank mxc-bank-on" aria-pressed="true" data-bank="inputs-1"/);
    expect(html).toMatch(/aria-pressed="false" data-bank="inputs-17"/);
  });

  it('renders sixteen input strips plus the pinned Main strip, with the selected strip highlighted', () => {
    const html = render();
    expect(count(html, 'data-strip="ch-')).toBe(16);
    expect(count(html, 'data-strip="main"')).toBe(1);
    expect(count(html, ' mxc-sel')).toBe(1);
    expect(html).toMatch(/class="mxc-strip mxc-k-input mxc-t-green mxc-sel" data-strip="ch-1"/);
    expect(html).toContain(MASTER_TAG);
  });

  it('each input strip carries a fader scale, a segmented meter, an EQ thumbnail, a readout and a mute key', () => {
    const html = render();
    expect(count(html, 'class="mxc-tick')).toBe(17 * FADER_TICKS.length);
    expect(count(html, 'class="mxc-seg ')).toBe(16 * METER_SEGMENTS);
    expect(count(html, 'class="mxc-thumb"')).toBe(16);
    expect(count(html, 'class="mxc-cap')).toBe(17);
    expect(count(html, 'class="mxc-key')).toBe(17);
  });

  it('lights the mute key of a muted channel and labels it for assistive tech', () => {
    const html = render();
    expect(html).toMatch(/class="mxc-strip mxc-k-input mxc-t-green mxc-muted" data-strip="ch-2"/);
    expect(html).toContain(`class="mxc-key mxc-key-lit" role="img" aria-label="${MUTE_STATE.muted}"`);
    expect(html).toContain(`aria-label="${MUTE_STATE.open}"`);
  });

  it('opens the selected channel deck with knobs, the EQ curve, four nodes and four band cards', () => {
    const html = render();
    expect(html).toContain('id="mixer-console-detail"');
    expect(count(html, 'class="mxc-node ')).toBe(4);
    expect(html).toMatch(/class="mxc-node mxc-b2 mxc-node-sel"[^>]*aria-pressed="true"/);
    expect(count(html, 'class="mxc-band mxc-b')).toBe(4);
    expect(html).toContain('class="mxc-band mxc-b2 mxc-band-sel"');
    expect(html).toContain(CONSOLE_VIEW_ONLY);
  });

  it('keeps one tab stop per group: the selected strip, node and band card', () => {
    const html = render({ band: 3 });
    expect(count(html, 'class="mxc-top" aria-pressed="true" data-channel="1" tabindex="0"')).toBe(1);
    expect(count(html, 'class="mxc-top" aria-pressed="false"')).toBe(15);
    expect(count(html, 'tabindex="-1"')).toBe(15 + 3 + 3);
    expect(html).toMatch(/class="mxc-node mxc-b3 mxc-node-sel"[^>]*tabindex="0"/);
    expect(html).toMatch(/class="mxc-band mxc-b3 mxc-band-sel"[^>]*tabindex="0"/);
  });

  it('the first strip holds the tab stop when the selection is in another bank', () => {
    const html = render({ selected: 18 });
    expect(html).toMatch(/data-channel="1" tabindex="0"/);
    expect(html).not.toContain('mixer-console-detail');
    expect(html).toContain(CONSOLE_PICK_STRIP);
  });

  it('the Buses bank shows bus strips without meters or a detail deck', () => {
    const html = render({ bankId: 'buses' });
    expect(count(html, 'data-strip="bus-')).toBe(1);
    expect(count(html, 'class="mxc-seg ')).toBe(0);
    expect(html).not.toContain('mixer-console-detail');
    expect(html).not.toContain(CONSOLE_PICK_STRIP);
  });

  it('asks for a strip when no input is selected', () => {
    expect(render({ selected: null })).toContain(CONSOLE_PICK_STRIP);
  });

  it('says so when no channels were read yet', () => {
    const html = render({ channels: [], stripDetail: [], surfaces: null, selected: null });
    expect(html).toContain(CONSOLE_NO_CHANNELS);
    expect(count(html, 'data-bank=')).toBe(0);
    expect(html).toContain(`aria-label="${MUTE_STATE.unread}"`);
    expect(html).toContain('mxc-cap mxc-cap-unread');
  });
});

describe('ConsoleStrip', () => {
  it('a selectable strip wraps its scribble and EQ preview in a pressed button', () => {
    const view = consoleSurfaceView(input());
    const html = renderToString(createElement(ConsoleStrip, { strip: view.strips[0] }));
    expect(html).toMatch(/<button type="button" class="mxc-top" aria-pressed="true" data-channel="1" tabindex="0">/);
  });

  it('a strip whose EQ is not read dims its preview', () => {
    const view = consoleSurfaceView(input());
    const html = renderToString(createElement(ConsoleStrip, { strip: view.strips[2] }));
    expect(html).toContain('mxc-proc mxc-proc-unread');
  });

  it('a bus strip is not a button and has no meter', () => {
    const view = consoleSurfaceView(input({ bankId: 'buses' }));
    const html = renderToString(createElement(ConsoleStrip, { strip: view.strips[0] }));
    expect(html).not.toContain('<button');
    expect(html).not.toContain('mxc-meter');
    expect(html).toContain('mxc-proc mxc-proc-none');
  });
});

describe('ConsoleDetail', () => {
  it('shows the muted tag, the low cut lamp and the read age', () => {
    const view = consoleSurfaceView(input({ selected: 2, stripDetail: [{ ...DETAIL, index: 2 }] }));
    const html = renderToString(createElement(ConsoleDetail, { detail: view.detail! }));
    expect(html).toContain(MUTED_TAG);
    expect(html).toContain('mxc-lamp mxc-lamp-on');
    expect(html).toContain('class="mxc-age"');
  });

  it('before the EQ is read: no nodes, the not read note and a bypassed curve', () => {
    const view = consoleSurfaceView(input({ selected: 3 }));
    const html = renderToString(createElement(ConsoleDetail, { detail: view.detail! }));
    expect(html).toContain(EQ_NOT_READ);
    expect(html).toContain('mxc-curve mxc-curve-off');
    expect(count(html, 'class="mxc-node ')).toBe(0);
    expect(count(html, 'mxc-band-unread')).toBe(4);
    expect(html).not.toContain('mxc-lowcut');
    expect(html).not.toContain('class="mxc-age"');
  });
});

describe('Knob and Lamp', () => {
  it('Knob renders its arc, pointer angle, value and size, and dims when inactive', () => {
    const on = renderToString(createElement(Knob, { knob: knobView('L', 'V', 0.5, { bipolar: false, active: true }), size: 'lg' }));
    expect(on).toContain('class="mxc-knob mxc-knob-lg"');
    expect(on).toContain('class="mxc-dial-arc"');
    expect(on).toContain('rotate(0.0deg)');
    expect(on).toContain('aria-label="L V"');
    const off = renderToString(createElement(Knob, { knob: knobView('L', 'V', 0, { bipolar: false, active: false }) }));
    expect(off).toContain('class="mxc-knob mxc-knob-md mxc-knob-off"');
    expect(off).not.toContain('mxc-dial-arc');
  });

  it('Lamp lights when on and states on or off', () => {
    expect(renderToString(createElement(Lamp, { label: 'X', on: true }))).toContain(`class="mxc-lamp mxc-lamp-on" role="img" aria-label="X ${STATE_ON}"`);
    expect(renderToString(createElement(Lamp, { label: 'X', on: false }))).toContain(`aria-label="X ${STATE_OFF}"`);
  });
});

describe('travelStyle', () => {
  it('turns a fader percent into the 0..1 travel property the stylesheet places the cap with', () => {
    expect(travelStyle(75)).toEqual({ '--mxc-p': '0.7500' });
    expect(travelStyle(0)).toEqual({ '--mxc-p': '0.0000' });
  });
});
