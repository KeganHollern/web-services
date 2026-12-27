// Commander AI tuning constants (the HARD-difficulty driver, ai.md).
//
// Everything here is read EXCLUSIVELY by `src/ai/commander/` — the sim
// reducers never see these numbers, so they can be re-tuned freely without
// perturbing the determinism canary (same invariant as `combatWeightFor`,
// balance.ts). All values are integers or integer ratios (`num/den` pairs
// applied as `Math.floor(x * num / den)`) per the determinism contract.

export type CommanderConfig = {
  // ── Force requirements ────────────────────────────────────────────────
  // Attack only with this margin over the defender's local combat power
  // (enemy docked + enemy garrison + enemy inbound within the horizon).
  readonly assaultMarginNum: number;
  readonly assaultMarginDen: number;
  // Defense responds when projected enemy power exceeds local friendly
  // power by this margin (slightly under 1 so we respond to even fights).
  readonly threatMarginNum: number;
  readonly threatMarginDen: number;
  // How far ahead (ticks) inbound enemy transits count as a threat /
  // count toward a target's defense. 900 ticks = 30 s ≈ 5 adjacent hops.
  readonly threatHorizonTicks: number;

  // ── Theater shape ─────────────────────────────────────────────────────
  // Fleets within this many hops of a target are eligible to be massed
  // onto one assault.
  readonly gatherHops: number;
  // Expansion targets are only considered within this many hops of the
  // nearest own planet (keeps the territory contiguous and defensible).
  readonly expandHops: number;

  // ── Expansion pacing (occupation resistance) ──────────────────────────
  // New TAKE missions issued concurrently while the economy can carry the
  // unrest. The throttle is the ECONOMY itself, not a world count: every
  // fresh conquest drains up to its own income while resisting, so
  // effective income sliding to ≤ 0 is the precise "we over-extended"
  // signal — expansion pauses there (in-flight captures always finish; the
  // resistance cost is sunk) and resumes as garrisons pacify.
  readonly expandParallel: number;
  // With army dominance (`armyDominanceNum/Den`) the drag is affordable —
  // expand wider.
  readonly expandParallelDominant: number;

  // ── Posture ───────────────────────────────────────────────────────────
  // ASSAULT missions are issued only when own total combat power exceeds
  // the enemy's by this ratio (or the enemy has no planets left to take).
  readonly armyDominanceNum: number;
  readonly armyDominanceDen: number;
  // ARMY FLOOR: when own combat power falls below `num/den` of the
  // enemy's, the commander militarizes — expansion slows to one target (territory
  // is worthless if the navy that holds it dies) and army builds override
  // the death-spiral income brake (survival spends the bank NOW; v1
  // bankruptcy cannot kill you, an enemy fleet can). This is what makes
  // the AI respond to a human massing capitals instead of expanding
  // until nothing is left to defend its worlds with.
  readonly armyFloorNum: number;
  readonly armyFloorDen: number;

  // ── Economy ───────────────────────────────────────────────────────────
  // Keep at least this many credits banked outside an emergency (one
  // frigate of instant response).
  readonly reserveCredits: number;
  // GROWTH-FIRST: credits convert into hulls as fast as the reserve
  // allows. The sim's bankruptcy is territorially toothless (the combat
  // debuff is dormant; defeat is elimination-only), so banked credits are
  // dead weight and `queue-build` self-limits once the bank empties. The
  // one brake is the DEATH SPIRAL: when occupation drain has pushed
  // effective income to zero or below, army builds pause (each new hull's
  // upkeep digs the hole deeper) while pacification builds continue —
  // garrisons are exactly what restores the income.
  // Max queued builds per planet per evaluation pass (the sim has no
  // queue cap; this is pacing so one rich eval doesn't mortgage the bank).
  readonly buildQueueDepth: number;

  // ── Pacification + garrison promotion ─────────────────────────────────
  // Resistance (0..10000) above which a world wants a garrison build.
  readonly pacifyResistanceThreshold: number;
  // Garrison sizing is INCOME-PROPORTIONAL: target capture power =
  // ceil(planet income / pacifyIncomeDivisor), capped at
  // pacifyGarrisonPowerMax. A frigate costs 2/s upkeep forever; the
  // resistance drain it recovers is bounded by the world's own income —
  // so a poor 3/s world justifies one frigate, while pinning four on
  // it (8/s upkeep) LOSES money permanently. The uniform-4 target was the
  // capital-starvation bug: dozens of conquests × 4 frigates of upkeep
  // kept net income pinned ≤ 0, so the army's capital-saving never
  // engaged across an entire war.
  readonly pacifyIncomeDivisor: number;
  readonly pacifyGarrisonPowerMax: number;
  // Garrisons at SAFE, fully-pacified worlds deploy into fleets once they
  // reach this capture power — production lands in the garrison, so this
  // is how built ships become mobile force.
  readonly deployGarrisonPower: number;
  // Max garrison deploys per evaluation.
  readonly deploysPerEval: number;

  // ── Army composition ──────────────────────────────────────────────────
  // SAVING: when the preferred (bigger) hull is not affordable right now
  // but the bank can reach it within this many seconds of NET income, the
  // army pass banks credits instead of falling down the ladder. Without
  // this, "destroyer-first" is a lie at any realistic income — the loop
  // would buy a cruiser the moment the bank hits 750 and never accumulate
  // 1,950. With net income ≤ 0 the horizon is unreachable and the ladder
  // falls through normally (building cheap hulls while poor is correct).
  readonly saveHorizonSeconds: number;
  // Frigates stop being queued as ARMY builds once they make up this share
  // of our hulls (tenths: 4 = 40%). Combat value per credit climbs the
  // ladder (frigate 0.67 / cruiser 1.0 / destroyer 1.33 per 100 cr) and
  // the armor+splash trinity lets one destroyer obliterate its own cost in
  // frigates — but the pacification and emergency pipelines keep producing
  // frigates regardless (their niches: 22 s build time, cost granularity,
  // garrison capture power), and those eventually deploy into the army.
  // Without the cap the army drifts into exactly the swarm enemy splash
  // wants to meet.
  readonly maxArmyFrigateShare10: number;

  // ── Throttles ─────────────────────────────────────────────────────────
  // Hard cap on commands per evaluation (sanity bound; the plan rarely
  // needs more than ~10).
  readonly maxCommandsPerEval: number;
  // Hard cap on simultaneously-tracked offensive missions (defense is
  // never capped).
  readonly maxOffensiveMissions: number;
};

export const COMMANDER_CONFIG: CommanderConfig = {
  assaultMarginNum: 14,
  assaultMarginDen: 10,
  threatMarginNum: 9,
  threatMarginDen: 10,
  threatHorizonTicks: 900,

  gatherHops: 4,
  expandHops: 3,

  expandParallel: 3,
  expandParallelDominant: 6,

  armyDominanceNum: 12,
  armyDominanceDen: 10,
  armyFloorNum: 8,
  armyFloorDen: 10,

  reserveCredits: 150,
  buildQueueDepth: 2,

  pacifyResistanceThreshold: 3000,
  pacifyIncomeDivisor: 6,
  pacifyGarrisonPowerMax: 4,
  deployGarrisonPower: 2,
  deploysPerEval: 2,

  maxArmyFrigateShare10: 4,
  saveHorizonSeconds: 90,

  maxCommandsPerEval: 16,
  maxOffensiveMissions: 6,
};
