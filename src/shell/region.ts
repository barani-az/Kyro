/** A rectangle in the units its owner uses: x and y from the top left. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Smaller than this (in the window's units) is a click or a sliver, not a choice of area. */
export const MIN_SELECTION = 8;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * What to cut out of a screenshot, in the picture's own pixels, for an area dragged in the window.
 * The picture is taken at the screen's real pixels and the window is drawn in its own units, so the
 * two are scaled to each other. The result always lies inside the picture; undefined when nothing
 * sensible was chosen.
 */
export function cropRect(sel: Rect, view: { width: number; height: number }, image: { width: number; height: number }) {
  const numbers = [sel.x, sel.y, sel.w, sel.h, view.width, view.height, image.width, image.height];
  if (!numbers.every(Number.isFinite) || view.width <= 0 || view.height <= 0 || image.width <= 0 || image.height <= 0) return undefined;

  const left = clamp(sel.x, 0, view.width);
  const top = clamp(sel.y, 0, view.height);
  const right = clamp(sel.x + sel.w, 0, view.width);
  const bottom = clamp(sel.y + sel.h, 0, view.height);
  if (right - left < MIN_SELECTION || bottom - top < MIN_SELECTION) return undefined;

  const kx = image.width / view.width;
  const ky = image.height / view.height;
  const x = Math.floor(left * kx);
  const y = Math.floor(top * ky);
  return {
    x,
    y,
    width: Math.min(image.width, Math.ceil(right * kx)) - x,
    height: Math.min(image.height, Math.ceil(bottom * ky)) - y,
  };
}
