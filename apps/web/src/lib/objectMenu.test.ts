import { describe, expect, it } from 'vitest';
import { copiesFrom, menuPosition, stlName, subdivision, unitConversions } from './objectMenu';

describe('object menu', () => {
  it('offers converting from inches and meters, or back once converted', () => {
    expect(unitConversions('').map((c) => c.to)).toEqual(['fromInch', 'fromMeter']);
    expect(unitConversions('inch').map((c) => c.to)).toEqual(['toInch']);
    expect(unitConversions('meter').map((c) => c.to)).toEqual(['toMeter']);
  });

  it('names the STL after the object', () => {
    expect(stlName('3DBenchy.stl')).toBe('3DBenchy.stl');
    expect(stlName('Part: A/B')).toBe('Part_ A_B.stl');
    expect(stlName('  ')).toBe('object.stl');
  });

  it('keeps the menu on screen', () => {
    expect(menuPosition(100, 100, 200, 300, 1000, 800)).toEqual({ left: 100, top: 100 });
    expect(menuPosition(950, 700, 200, 300, 1000, 800)).toEqual({ left: 796, top: 496 });
    expect(menuPosition(-5, -5, 200, 300, 150, 200)).toEqual({ left: 4, top: 4 });
  });
});

describe('copiesFrom', () => {
  it('reads the number typed, between 1 and 1000', () => {
    expect(copiesFrom('5')).toBe(5);
    expect(copiesFrom('2000')).toBe(1000);
    expect(copiesFrom('0')).toBe(1);
    expect(copiesFrom('-3')).toBe(1);
    expect(copiesFrom('2.6')).toBe(3);
  });
  it('an emptied box counts as 1 only when used', () => {
    expect(copiesFrom('')).toBe(1);
    expect(copiesFrom('abc')).toBe(1);
  });

  it("subdivides like desktop: the object's model parts or the chosen part, none with holes", () => {
    const paint = { support: false, seam: false, fuzzy: false };
    const volumes = [
      { kind: 'part' as const, faces: 100, holes: false, painted: false, paint },
      { kind: 'negative' as const, faces: 12, holes: true, painted: false, paint },
      { kind: 'part' as const, faces: 50, holes: false, painted: false, paint: { ...paint, seam: true } },
    ];
    // The object: both parts, four triangles for one; the open negative part stays out.
    expect(subdivision(volumes)).toEqual({ holes: false, faces: 600, painted: true });
    expect(subdivision(volumes, 0)).toEqual({ holes: false, faces: 400, painted: false });
    // The chosen part of any kind, but not with holes (desktop greys it out).
    expect(subdivision(volumes, 1).holes).toBe(true);
    expect(subdivision([volumes[1]]).holes).toBe(true); // no model part at all
  });
});
