/** Whether a unit may step between two neighboring permitted cells, given as column and row. */
export type CellStepCheck = (fromCol: number, fromRow: number, toCol: number, toRow: number) => boolean;

/**
 * Answers "is there any way from this cell to that one" for one country's land units without searching for the way itself.
 * A search that fails has to look at every cell it can get to first, and in a large war most requests fail.
 *
 * Cells that can be walked between in both directions form an area. Some borders only open one way (home from an enemy's
 * land into a neutral ally's, but not back), so each area also keeps the cells it can be left through.
 */
export class LandReach {
  private readonly cols: number;
  private readonly rows: number;
  private readonly isPermitted: (cellId: number) => boolean;
  private readonly canStep: CellStepCheck;
  private readonly areaByCell: Uint16Array;
  private readonly exitsByArea: number[][] = [[]];

  /** `areaByCell` needs one zero per cell. */
  constructor(
    cols: number,
    rows: number,
    areaByCell: Uint16Array,
    isPermitted: (cellId: number) => boolean,
    canStep: CellStepCheck,
  ) {
    this.cols = cols;
    this.rows = rows;
    this.isPermitted = isPermitted;
    this.canStep = canStep;
    this.areaByCell = areaByCell;
  }

  canReach(startId: number, goalId: number): boolean {
    const goalArea = this.findArea(goalId);
    const areas = new Set([this.findArea(startId)]);
    for (const area of areas) {
      if (area === goalArea) return true;
      const exits = this.exitsByArea[area];
      for (let i = 0; i < exits.length; i++) areas.add(this.findArea(exits[i]));
    }
    return false;
  }

  private findArea(cellId: number): number {
    return this.areaByCell[cellId] || this.fillArea(cellId);
  }

  private fillArea(startId: number): number {
    const { cols, rows, areaByCell } = this;
    const area = this.exitsByArea.length;
    const exits: number[] = [];
    this.exitsByArea.push(exits);
    const queue = [startId];
    areaByCell[startId] = area;
    // Four neighbors are enough: a diagonal step needs the straight steps around it to be open too
    for (let head = 0; head < queue.length; head++) {
      const id = queue[head];
      const row = Math.floor(id / cols);
      const col = id - row * cols;
      for (let k = 0; k < 4; k++) {
        const toRow = k === 0 ? row + 1 : k === 1 ? row - 1 : row;
        if (toRow < 0 || toRow >= rows) continue;
        const toCol = k === 2 ? (col + 1 === cols ? 0 : col + 1) : k === 3 ? (col === 0 ? cols - 1 : col - 1) : col;
        const toId = toRow * cols + toCol;
        if (areaByCell[toId] === area || !this.isPermitted(toId) || !this.canStep(col, row, toCol, toRow)) continue;
        if (!this.canStep(toCol, toRow, col, row)) {
          exits.push(toId);
        } else if (areaByCell[toId] === 0) {
          areaByCell[toId] = area;
          queue.push(toId);
        }
      }
    }
    return area;
  }
}
