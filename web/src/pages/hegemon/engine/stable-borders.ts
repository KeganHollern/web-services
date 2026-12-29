import type { GameState } from "./types";

/** A stretch of work during which nobody's borders, alliances or wars change. */
export interface StableStretch {
  readonly state: GameState;
  /** Called when the stretch ends, to hand back anything that was borrowed for it. */
  readonly onEnd: Array<() => void>;
}

let current: StableStretch | null = null;

/**
 * Moving units and planning a war ask the same questions thousands of times: who holds this spot, may I enter it, can I
 * get there at all. Inside `run` nothing may change land control, relations, puppets, cities or which nations are alive,
 * so the answers can be remembered until it returns.
 */
export function withStableBorders<T>(state: GameState, run: () => T): T {
  if (current?.state === state) return run();
  const outer = current;
  const stretch: StableStretch = { state, onEnd: [] };
  current = stretch;
  try {
    return run();
  } finally {
    current = outer;
    for (const end of stretch.onEnd) end();
  }
}

/** The stretch `state` is in, or null when its borders may change at any time. Remember answers per stretch only. */
export function getStableStretch(state: GameState): StableStretch | null {
  return current?.state === state ? current : null;
}

/** Zero-filled arrays that are lent out for one stable stretch and used again in later ones. */
export class StretchArrays<T extends Int16Array | Uint8Array | Uint16Array> {
  private readonly free: T[] = [];
  private readonly create: () => T;

  constructor(create: () => T) {
    this.create = create;
  }

  borrow(stretch: StableStretch): T {
    const array = this.free.pop() ?? this.create();
    array.fill(0);
    stretch.onEnd.push(() => this.free.push(array));
    return array;
  }
}
