// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Change-only DOM writers for the Record tab's meter rate patch
// (RecordTrackList.tsx, ADR-0005). Each writes only when the value changes:
// textContent always replaces the text node (a layout), and an unchanged
// style or attribute write is wasted style work at meter rate. Each returns
// true when it wrote. Typed structurally so they test without a DOM.

export type MeterStyleProp = 'width' | 'backgroundSize' | 'left';

export function setText(el: { textContent: string | null }, text: string): boolean {
  if (el.textContent === text) return false;
  el.textContent = text;
  return true;
}

export function setStyle(el: { style: Record<MeterStyleProp, string> }, prop: MeterStyleProp, value: string): boolean {
  if (el.style[prop] === value) return false;
  el.style[prop] = value;
  return true;
}

export function setData(el: { dataset: Record<string, string | undefined> }, name: string, value: string): boolean {
  if (el.dataset[name] === value) return false;
  el.dataset[name] = value;
  return true;
}

export function setHidden(el: { hidden: boolean }, hidden: boolean): boolean {
  if (el.hidden === hidden) return false;
  el.hidden = hidden;
  return true;
}
