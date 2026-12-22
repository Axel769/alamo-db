// Rectangles of cells of the grid selection.
import { CompactSelection, Item, Rectangle } from "@glideapps/glide-data-grid";

export const inRect = (r: Rectangle, col: number, row: number): boolean =>
  col >= r.x && col < r.x + r.width && row >= r.y && row < r.y + r.height;

/// The rectangle with these two cells at its corners.
export function rectBetween([ac, ar]: Item, [bc, br]: Item): Rectangle {
  const x = Math.min(ac, bc);
  const y = Math.min(ar, br);
  return { x, y, width: Math.abs(ac - bc) + 1, height: Math.abs(ar - br) + 1 };
}

/// `rects` without the cells of `hole`: each one it touches becomes the parts
/// above, below, left and right of it.
export function subtractRect(rects: readonly Rectangle[], hole: Rectangle): Rectangle[] {
  return rects.flatMap((r) => {
    const left = Math.max(r.x, hole.x);
    const right = Math.min(r.x + r.width, hole.x + hole.width);
    const top = Math.max(r.y, hole.y);
    const bottom = Math.min(r.y + r.height, hole.y + hole.height);
    if (left >= right || top >= bottom) return [r];
    return [
      { x: r.x, y: r.y, width: r.width, height: top - r.y },
      { x: r.x, y: bottom, width: r.width, height: r.y + r.height - bottom },
      { x: r.x, y: top, width: left - r.x, height: bottom - top },
      { x: right, y: top, width: r.x + r.width - right, height: bottom - top },
    ].filter((p) => p.width > 0 && p.height > 0);
  });
}

/// Whole rows as rectangles, one per run of adjacent rows.
export function rowRects(rows: CompactSelection, width: number): Rectangle[] {
  const out: Rectangle[] = [];
  for (const y of rows) {
    const last = out[out.length - 1];
    if (last && last.y + last.height === y) last.height++;
    else out.push({ x: 0, y, width, height: 1 });
  }
  return out;
}
