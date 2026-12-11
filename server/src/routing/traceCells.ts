import type { GridCoordinate, GridPoint } from './engineTypes.js';

const EPSILON = 1e-10;

interface TracedCell {
  point: GridPoint;
  startT: number;
  endT: number;
}

/** Traverse every cell intersected by the segment, in travel order. Coordinates
 * are expressed in cell units with integer cell centres. */
export function traceCells(from: GridCoordinate, to: GridCoordinate): TracedCell[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let x = Math.round(from.x);
  let y = Math.round(from.y);
  if (dx === 0 && dy === 0) return [{ point: { x, y }, startT: 0, endT: 1 }];

  const stepX = Math.sign(dx);
  const stepY = Math.sign(dy);
  const deltaX = dx === 0 ? Number.POSITIVE_INFINITY : 1 / Math.abs(dx);
  const deltaY = dy === 0 ? Number.POSITIVE_INFINITY : 1 / Math.abs(dy);
  let boundaryX = dx === 0 ? Number.POSITIVE_INFINITY : (x + stepX * 0.5 - from.x) / dx;
  let boundaryY = dy === 0 ? Number.POSITIVE_INFINITY : (y + stepY * 0.5 - from.y) / dy;
  let position = 0;
  const cells: TracedCell[] = [];

  while (position < 1 - EPSILON) {
    const nextPosition = Math.min(1, boundaryX, boundaryY);
    cells.push({ point: { x, y }, startT: position, endT: nextPosition });
    if (nextPosition >= 1 - EPSILON) break;
    if (Math.abs(boundaryX - nextPosition) <= EPSILON) {
      x += stepX;
      boundaryX += deltaX;
    }
    if (Math.abs(boundaryY - nextPosition) <= EPSILON) {
      y += stepY;
      boundaryY += deltaY;
    }
    position = nextPosition;
  }
  return cells;
}
