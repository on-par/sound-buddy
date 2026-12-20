import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dbToGain, panGains } from './mix-model.js';

// Engine parity (ADR-0168, ADR-0173): the Python playback/bounce engine
// (packages/audio-engine/scripts/mix_engine.py) asserts the same fixture in
// test_mix_engine.py, so the TS and Python gain/pan laws cannot drift apart.
interface ParityFixture {
  tolerance: number;
  dbToGain: { db: number; gain: number }[];
  panGains: { pan: number; left: number; right: number }[];
}

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('./mix-model.parity.json', import.meta.url)), 'utf8'),
) as ParityFixture;

describe('mix-model parity fixture', () => {
  it('covers the silence floor, unity, boost and cut', () => {
    expect(fixture.dbToGain.map((c) => c.db)).toEqual(expect.arrayContaining([-144, -150, 0, 12, -6]));
  });

  it.each(fixture.dbToGain)('dbToGain($db) = $gain', ({ db, gain }) => {
    expect(Math.abs(dbToGain(db) - gain)).toBeLessThan(fixture.tolerance);
  });

  it.each(fixture.panGains)('panGains($pan) = [$left, $right]', ({ pan, left, right }) => {
    const [l, r] = panGains(pan);
    expect(Math.abs(l - left)).toBeLessThan(fixture.tolerance);
    expect(Math.abs(r - right)).toBeLessThan(fixture.tolerance);
  });
});
