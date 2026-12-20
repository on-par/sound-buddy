// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { setData, setHidden, setStyle, setText } from './record-meter-dom';

// Counts writes so the tests can tell a skipped write from a repeated one.
function counting<T extends object>(target: T): { el: T; writes: () => number } {
  let n = 0;
  const el = new Proxy(target, {
    set(obj, prop, value) {
      n += 1;
      return Reflect.set(obj, prop, value);
    },
  });
  return { el, writes: () => n };
}

describe('setText', () => {
  it('writes new text and skips the same text (textContent always replaces the text node)', () => {
    const { el, writes } = counting({ textContent: '−inf' as string | null });
    expect(setText(el, '−6.0')).toBe(true);
    expect(el.textContent).toBe('−6.0');
    expect(setText(el, '−6.0')).toBe(false);
    expect(writes()).toBe(1);
  });
});

describe('setStyle', () => {
  it('writes a changed style value and skips an unchanged one', () => {
    const { el: style, writes } = counting({ width: '0%', backgroundSize: '100% 100%', left: '' });
    expect(setStyle({ style }, 'width', '50%')).toBe(true);
    expect(style.width).toBe('50%');
    expect(setStyle({ style }, 'width', '50%')).toBe(false);
    expect(setStyle({ style }, 'left', '12.5%')).toBe(true);
    expect(writes()).toBe(2);
  });
});

describe('setData', () => {
  it('writes a changed data attribute and skips an unchanged one', () => {
    const { el: dataset, writes } = counting<Record<string, string | undefined>>({ clip: 'false' });
    expect(setData({ dataset }, 'clip', 'false')).toBe(false);
    expect(setData({ dataset }, 'clip', 'true')).toBe(true);
    expect(dataset.clip).toBe('true');
    expect(setData({ dataset }, 'readout', 'hot')).toBe(true);
    expect(writes()).toBe(2);
  });
});

describe('setHidden', () => {
  it('toggles hidden only when it changes', () => {
    const { el, writes } = counting({ hidden: true });
    expect(setHidden(el, true)).toBe(false);
    expect(setHidden(el, false)).toBe(true);
    expect(el.hidden).toBe(false);
    expect(writes()).toBe(1);
  });
});
