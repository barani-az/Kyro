import { describe, expect, it } from 'vitest';
import { cropRect } from '../src/shell/region.js';

// The picture is taken at the screen's real pixels; the selection is drawn in the window's own units.
const view = { width: 1000, height: 600 };

describe('cropping a screenshot to what was dragged', () => {
  it('scales the selection to the picture', () => {
    expect(cropRect({ x: 100, y: 50, w: 200, h: 100 }, view, { width: 1500, height: 900 })).toEqual({ x: 150, y: 75, width: 300, height: 150 });
  });

  it('keeps the same pixels when the picture is the same size', () => {
    expect(cropRect({ x: 10, y: 20, w: 300, h: 40 }, view, { width: 1000, height: 600 })).toEqual({ x: 10, y: 20, width: 300, height: 40 });
  });

  it('stays inside the picture when the drag runs past the edge', () => {
    expect(cropRect({ x: 900, y: 500, w: 400, h: 400 }, view, { width: 1000, height: 600 })).toEqual({ x: 900, y: 500, width: 100, height: 100 });
    expect(cropRect({ x: -50, y: -50, w: 100, h: 100 }, view, { width: 1000, height: 600 })).toEqual({ x: 0, y: 0, width: 50, height: 50 });
  });

  it('refuses a click or a sliver, which is not a choice of area', () => {
    expect(cropRect({ x: 100, y: 100, w: 0, h: 0 }, view, { width: 1000, height: 600 })).toBeUndefined();
    expect(cropRect({ x: 100, y: 100, w: 300, h: 4 }, view, { width: 1000, height: 600 })).toBeUndefined();
  });

  it('refuses anything that is not a number', () => {
    expect(cropRect({ x: NaN, y: 0, w: 100, h: 100 }, view, { width: 1000, height: 600 })).toBeUndefined();
    expect(cropRect({ x: 0, y: 0, w: Infinity, h: 100 }, view, { width: 1000, height: 600 })).toBeUndefined();
  });

  it('never returns a rectangle that rounds outside the picture', () => {
    const r = cropRect({ x: 333.3, y: 111.1, w: 666.7, h: 488.9 }, view, { width: 1920, height: 1080 })!;
    expect(r.x + r.width).toBeLessThanOrEqual(1920);
    expect(r.y + r.height).toBeLessThanOrEqual(1080);
    expect(r.width).toBeGreaterThan(0);
  });
});
