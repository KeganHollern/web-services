import { describe, expect, it } from "vitest";

import { LandReach } from "./land-reach";
import { createSeedState, nextRandom } from "./prng";

const COLS = 14;
const ROWS = 10;

/** Every cell that can be walked to from `startId`, found one step at a time. */
function walkFrom(
  startId: number,
  isPermitted: (cellId: number) => boolean,
  canStep: (fromCol: number, fromRow: number, toCol: number, toRow: number) => boolean,
): Set<number> {
  const seen = new Set([startId]);
  for (const id of seen) {
    const col = id % COLS;
    const row = Math.floor(id / COLS);
    for (const [dCol, dRow] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const toCol = (col + dCol + COLS) % COLS;
      const toRow = row + dRow;
      if (toRow < 0 || toRow >= ROWS) continue;
      const toId = toRow * COLS + toCol;
      if (isPermitted(toId) && canStep(col, row, toCol, toRow)) seen.add(toId);
    }
  }
  return seen;
}

describe("LandReach", () => {
  it("agrees with walking everywhere, also where a border only opens one way", () => {
    const rng = createSeedState(7);
    let outOfReach = 0;
    for (let map = 0; map < 40; map++) {
      const permitted = Array.from({ length: COLS * ROWS }, () => nextRandom(rng) < 0.68);
      const zones = Array.from({ length: COLS * ROWS }, () => Math.floor(nextRandom(rng) * 3));
      const isPermitted = (id: number) => permitted[id];
      // Zone 2 can be entered from anywhere but only left for zone 0
      const canStep = (fromCol: number, fromRow: number, toCol: number, toRow: number) => {
        const from = zones[fromRow * COLS + fromCol];
        const to = zones[toRow * COLS + toCol];
        return from !== 2 || to !== 1;
      };
      const reach = new LandReach(COLS, ROWS, new Uint16Array(COLS * ROWS), isPermitted, canStep);
      for (let start = 0; start < COLS * ROWS; start += 3) {
        if (!permitted[start]) continue;
        const walked = walkFrom(start, isPermitted, canStep);
        for (let goal = 0; goal < COLS * ROWS; goal++) {
          if (!permitted[goal]) continue;
          if (!walked.has(goal)) outOfReach += 1;
          expect(reach.canReach(start, goal), `map ${map}: ${start} to ${goal}`).toBe(walked.has(goal));
        }
      }
    }
    expect(outOfReach).toBeGreaterThan(1000);
  });
});
