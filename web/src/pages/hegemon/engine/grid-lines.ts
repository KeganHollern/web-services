import type { SerializedOccupationGrid } from "./types";

/**
 * Where the columns and rows of a country's land grid lie. Small countries have columns of one width. Large ones have
 * narrow columns and rows where they are fought over and wide ones everywhere else.
 */
export interface GridLines {
  /** Middle of a column or row. Also answers for the one just before the first and the one just after the last. */
  lonOf(col: number): number;
  latOf(row: number): number;
  /** Position counted in columns or rows: 2.5 is the middle of the third. Outside the grid it is below 0 or past the last. */
  colPos(lon: number): number;
  rowPos(lat: number): number;
  /** Column or row a place lies in, with the same rule for places outside the grid */
  colAt(lon: number): number;
  rowAt(lat: number): number;
  /** Width in degrees */
  colWidth(col: number): number;
  rowHeight(row: number): number;
  /** How much of the country each cell stands for next to an average cell, or null when all cells are the same size */
  readonly cellShare: Float64Array | null;
}

const linesByGrid = new WeakMap<SerializedOccupationGrid, GridLines>();

export function getGridLines(grid: SerializedOccupationGrid): GridLines {
  let lines = linesByGrid.get(grid);
  if (!lines) {
    const cols = describeAxis(grid.minLon, grid.maxLon, grid.width, grid.lonLines);
    const rows = describeAxis(grid.minLat, grid.maxLat, grid.height, grid.latLines);
    lines = {
      lonOf: cols.middleOf,
      latOf: rows.middleOf,
      colPos: cols.positionOf,
      rowPos: rows.positionOf,
      colAt: (lon) => Math.floor(cols.positionOf(lon)),
      rowAt: (lat) => Math.floor(rows.positionOf(lat)),
      colWidth: cols.sizeOf,
      rowHeight: rows.sizeOf,
      cellShare: grid.lonLines || grid.latLines ? measureCells(grid, cols, rows) : null,
    };
    linesByGrid.set(grid, lines);
  }
  return lines;
}

interface Axis {
  middleOf(index: number): number;
  positionOf(value: number): number;
  sizeOf(index: number): number;
}

function describeAxis(min: number, max: number, count: number, lines: readonly number[] | undefined): Axis {
  if (!lines) {
    const size = (max - min) / count;
    return {
      middleOf: (index) => min + (index + 0.5) * size,
      positionOf: (value) => (value - min) / size,
      sizeOf: () => size,
    };
  }
  const sizeOf = (index: number) => {
    const inside = Math.max(0, Math.min(count - 1, index));
    return lines[inside + 1] - lines[inside];
  };
  return {
    sizeOf,
    middleOf: (index) => {
      if (index < 0) return lines[0] + (index + 0.5) * sizeOf(0);
      if (index >= count) return lines[count] + (index - count + 0.5) * sizeOf(count - 1);
      return 0.5 * (lines[index] + lines[index + 1]);
    },
    positionOf: (value) => {
      if (value < lines[0]) return (value - lines[0]) / sizeOf(0);
      if (value >= lines[count]) return count + (value - lines[count]) / sizeOf(count - 1);
      let low = 0;
      let high = count;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (lines[middle] <= value) low = middle;
        else high = middle;
      }
      return low + (value - lines[low]) / (lines[low + 1] - lines[low]);
    },
  };
}

function measureCells(grid: SerializedOccupationGrid, cols: Axis, rows: Axis): Float64Array {
  const { width, height } = grid;
  const average = ((grid.maxLon - grid.minLon) / width) * ((grid.maxLat - grid.minLat) / height);
  const shares = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) shares[y * width + x] = (cols.sizeOf(x) * rows.sizeOf(y)) / average;
  }
  return shares;
}

export type Range = readonly [from: number, to: number];

/**
 * Lines from `min` to `max` that are at most `fine` apart inside `ranges` and at most `coarse` apart elsewhere. Gaps too
 * small for a few coarse steps become fine as well.
 */
export function layGridLines(min: number, max: number, ranges: readonly Range[], fine: number, coarse: number): number[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const start = from - min < coarse ? min : from;
    const end = max - to < coarse ? max : to;
    if (end <= min || start >= max) continue;
    const last = merged[merged.length - 1];
    if (last && start - last[1] < 2 * coarse) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  const lines = [min];
  const fill = (to: number, step: number) => {
    const from = lines[lines.length - 1];
    const count = Math.ceil((to - from) / step - 1e-9);
    for (let i = 1; i <= count; i++) lines.push(i === count ? to : from + ((to - from) * i) / count);
  };
  for (const [from, to] of merged) {
    fill(from, coarse);
    fill(to, fine);
  }
  fill(max, coarse);
  return lines;
}

/** Whether everything from `from` to `to` lies in the narrowest columns (or rows) of the grid. */
export function isFinelyDivided(lines: readonly number[] | undefined, from: number, to: number): boolean {
  if (!lines) return false;
  let narrowest = Infinity;
  for (let i = 1; i < lines.length; i++) narrowest = Math.min(narrowest, lines[i] - lines[i - 1]);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] > from && lines[i - 1] < to && lines[i] - lines[i - 1] > 1.3 * narrowest) return false;
  }
  return true;
}
