import { describe, expect, it } from 'vitest';
import type { SliceResult } from '../engine/protocol';
import { allPlates, platesToSlice, showAllPlates } from './all-plates';

const project = {
  // Plate 2 is empty; object 2 sits off every plate on plate 3, so plate 3 prints nothing.
  plates: [0, 1, 2, 3].map((index) => ({ index, objects: index === 0 ? [0] : index === 1 ? [1] : index === 3 ? [2] : [] })),
  objects: [0, 1, 3].map((p) => ({ instances: [{ plate: p, loose: p === 3 }] })),
} as never;
const result = (seconds: number, cost: number | undefined, parts: SliceResult['filamentParts']) => ({ result: { estimatedTimeSeconds: seconds, totalCost: cost, filamentParts: parts } as SliceResult });

describe('all plates', () => {
  it('counts the plates with something to print, like desktop', () => {
    expect(showAllPlates(project)).toBe(true);
    expect(showAllPlates({ ...(project as object), plates: [{ index: 0, objects: [0] }] } as never)).toBe(false);
    const none = allPlates(project, {});
    expect(none.plates).toEqual([0, 1]);
    expect(platesToSlice(none)).toEqual([0, 1]);
  });

  it("adds up each filament's use, the time and the cost over the plates", () => {
    const all = allPlates(project, {
      0: result(600, 1.5, { 1: { model: { mm: 1000, g: 3 }, tower: { mm: 100, g: 0.3 } }, 2: { model: { mm: 500, g: 1.5 } } }),
      1: result(300, 0.5, { 1: { model: { mm: 2000, g: 6 }, support: { mm: 10, g: 0.03 } } }),
    });
    expect(all.sliced).toEqual([0, 1]);
    expect(platesToSlice(all)).toEqual([]);
    expect(all.parts).toEqual({ 1: { model: { mm: 3000, g: 9 }, tower: { mm: 100, g: 0.3 }, support: { mm: 10, g: 0.03 } }, 2: { model: { mm: 500, g: 1.5 } } });
    expect(all.seconds).toBe(900);
    expect(all.cost).toBe(2);
    // A plate sliced without a cost leaves the total unknown.
    expect(allPlates(project, { 0: result(1, undefined, {}), 1: result(1, 1, {}) }).cost).toBeUndefined();
    expect(platesToSlice(allPlates(project, { 1: result(1, 1, {}) }))).toEqual([0]);
    // A slice missing a newer pause or colour change is sliced again and not added up.
    const old = allPlates(project, { 0: { ...result(600, 1, {}), outdated: true }, 1: result(300, 1, {}) });
    expect(old.sliced).toEqual([1]);
    expect(old.seconds).toBe(300);
    expect(platesToSlice(old)).toEqual([0]);
  });
});
