// Commander AI production — economy-aware build planning:
//
//   - GROWTH-FIRST WITH A DEATH-SPIRAL BRAKE: credits convert into hulls
//     as fast as the reserve allows (v1 bankruptcy is territorially
//     toothless, so banked credits are dead weight and `queue-build`
//     self-limits once the bank empties). The one brake: when occupation
//     drain pushes effective income to ≤ 0, ARMY builds pause — each new
//     hull's upkeep digs the hole deeper — while pacification and
//     emergency builds continue, because garrisons are what restores the
//     income. (An income-coupled maintenance cap was tried and rejected:
//     the marshalate start is structurally upkeep-negative, and any cap tied
//     to income strangles the poor side from tick 0.)
//   - DEFENSIVE BUILDS LAND IN THE GARRISON: a completed ship pops into
//     the planet's garrison, which (a) contests an enemy capture by mere
//     presence and (b) feeds the occupation-resistance decay at FULL
//     weight (+40/sec per capture-power point). So threatened planets and
//     resisting conquests get local frigate builds — defense and
//     pacification from the same lever.
//   - COMBAT-MATH COMPOSITION: army credits buy the biggest hull the bank
//     affords — destroyer-first by default, since combat value per credit
//     strictly climbs the ladder and one destroyer beats its own cost in
//     frigates under armor+splash. The one counter-flip: an enemy frigate
//     swarm pulls cruisers first (cheapest splash). Frigates enter the
//     army only as the last affordability fallback, and never past the
//     share cap (`maxArmyFrigateShare10`) — their real niches are the
//     pacify/emergency pipelines (22 s build, cost granularity, garrison
//     capture power).
//   - PLACEMENT: army builds prefer foundry (0.8× cost) and shipyard
//     (0.75× time) worlds that are not under threat.
//
// Determinism: integer math, id-sorted iteration, no RNG, no wall-clock.

import {
  buildCostForPlanet,
  buildTicksForPlanet,
  captureBaseRate,
  capturePowerClamp,
  captureWeightFor,
  costFor,
  defenseFloorFor,
  incomeForPlanet,
  occupationResistanceFor,
  planetUpgradeCost,
} from '@core/balance';
import type { Planet, ShipClassId } from '@core/types';
import { safeSqrt } from '@core/safeSqrt';

import type { CommanderConfig } from './config';
import { presenceOf, type Intel } from './intel';
import type { CommanderCommand } from './tasking';

type MintId = (kind: string) => string;

export type ProductionInputs = {
  readonly intel: Intel;
  readonly config: CommanderConfig;
  readonly mintId: MintId;
  // Commands already planned this evaluation (respect the shared cap).
  readonly commandsSoFar: number;
};

// ── Composition ─────────────────────────────────────────────────────────────

/** Own hull census across fleets + garrisons (for the frigate-share cap). */
export function ownHullCounts(intel: Intel): { frigates: number; total: number } {
  let frigates = 0;
  let total = 0;
  for (const fleet of intel.ownFleets) {
    for (const ship of fleet.ships) {
      total++;
      if (ship.shipClass === 'frigate') frigates++;
    }
  }
  for (const planet of intel.ownPlanets) {
    for (const ship of planet.garrison) {
      total++;
      if (ship.shipClass === 'frigate') frigates++;
    }
  }
  return { frigates, total };
}

// Which hull the army wants next, given the enemy mix. Returns classes in
// preference order; the planner takes the first affordable one (so a poor
// bank naturally falls down the ladder without the AI ever *preferring* a
// weaker hull).
//
// The balance math is unambiguous and the ordering follows it: combat value
// per credit climbs the ladder (frigate 0.67 / cruiser 1.0 / destroyer 1.33
// per 100 cr), upkeep per combat point falls (2.0 / 1.33 / 1.04), and the
// armor+splash trinity means one destroyer beats its own credit cost in
// frigates outright — armor 8 floors frigate damage to 1 while 60-radius
// splash one-shots clustered 80 hp hulls. The superlinear combatWeight
// ladder (1/6/24) the commander already judges fights by encodes exactly
// this; production now obeys it instead of mandating a frigate screen.
// The default is therefore DESTROYER-first; the one counter-composition
// flip is an enemy frigate swarm, where cruisers buy splash at a third of
// the price (30 dmg / 30 splash / armor 4 already zeroes a swarm) and
// out-build it on time.
export function desiredArmyClasses(intel: Intel): readonly ShipClassId[] {
  const e = intel.enemyShipCounts;
  const enemyTotal = e.frigate + e.cruiser + e.destroyer;
  if (enemyTotal > 0) {
    const frigateShare10 = Math.floor((e.frigate * 10) / enemyTotal);
    if (frigateShare10 >= 6 && e.frigate >= 6 && e.frigate >= e.cruiser * 4 + e.destroyer * 12) {
      // Swarm: cheap splash counters it fastest per credit and per build-second.
      return ['cruiser', 'destroyer', 'frigate'];
    }
  }
  // Default (and vs capital walls): the biggest hull the bank can pay for.
  return ['destroyer', 'cruiser', 'frigate'];
}

// ── Entry ───────────────────────────────────────────────────────────────────

type BuildKind = 'emergency' | 'pacify' | 'army';

export function planBuilds(inputs: ProductionInputs): readonly CommanderCommand[] {
  const { intel, config, mintId } = inputs;
  const commands: CommanderCommand[] = [];
  let credits = intel.economy.credits;
  const income = intel.economy.effectiveIncomePerSec;
  const queued = new Map<string, number>(); // planetId → builds queued this eval
  const queuedPower = new Map<string, number>();
  const queuedTicks = new Map<string, number>();

  const queueDepthOf = (planet: Planet): number =>
    planet.production.queue.length + (queued.get(planet.id) ?? 0);

  const canEmit = (): boolean => inputs.commandsSoFar + commands.length < config.maxCommandsPerEval;

  // ARMY FLOOR (config): militarily behind the enemy. Expansion has
  // already slowed (missions.ts) — the bank belongs to the army now,
  // overriding the income brake (v1 bankruptcy cannot kill you; an enemy
  // fleet can).
  const armyBehind =
    intel.ownArmyCombat * config.armyFloorDen < intel.enemyArmyCombat * config.armyFloorNum;

  const tryQueue = (planet: Planet, shipClass: ShipClassId, kind: BuildKind): boolean => {
    if (!canEmit()) return false;
    if (queueDepthOf(planet) >= config.buildQueueDepth) return false;
    if (kind === 'army') {
      const p = presenceOf(intel, planet.systemId);
      if (intel.encounterSystems.has(planet.systemId) || p.enemyDockedCombat > 0) return false;
    }
    const cost = buildCostForPlanet(planet, shipClass);
    // Pacify builds also skip the reserve: a garrison frigate is the
    // highest-ROI spend in the game when income is being drained (+160
    // resistance decay/sec for 150 credits restores the world's income).
    const reserve = kind === 'army' ? config.reserveCredits : 0;
    if (credits - cost < reserve) return false;
    // Death-spiral brake (see config): with effective income at or below
    // zero (occupation drain), new ARMY upkeep digs the hole deeper —
    // pause it. Pacification + emergency builds continue: garrisons are
    // what restores the income. EXCEPTION: when militarily behind,
    // survival outranks the economy — build anyway.
    if (kind === 'army' && income <= 0 && !armyBehind) return false;
    commands.push({
      type: 'queue-build',
      payload: {
        planetId: planet.id,
        shipTemplateId: shipClass,
        quantity: 1,
        newOrderIds: [mintId('build')],
      },
    });
    credits -= cost;
    queued.set(planet.id, (queued.get(planet.id) ?? 0) + 1);
    queuedPower.set(planet.id, (queuedPower.get(planet.id) ?? 0) + captureWeightFor(shipClass));
    queuedTicks.set(
      planet.id,
      (queuedTicks.get(planet.id) ?? 0) + buildTicksForPlanet(planet, shipClass, 30),
    );
    return true;
  };

  // ── 1. Emergency defense: an UNDEFENDED planet under decapture or with
  //       hostiles inbound gets one local frigate — it completes into the
  //       garrison, whose mere presence contests the capture and stops the
  //       clock. Bypasses the reserve — losing the planet costs more.
  //
  //       Strictly presence-gated and capped: a planet that already has a
  //       garrison hull or a docked own fleet is ALREADY contesting —
  //       piling more frigates there is the swarm-spam failure mode (a
  //       war with a long frontier would otherwise convert the whole
  //       economy into frigates, capital-starving the army forever).
  let emergencies = 0;
  for (const planet of intel.ownPlanets) {
    if (emergencies >= 3) break;
    const p = presenceOf(intel, planet.systemId);
    if (p.garrisonCapture > 0 || p.ownDockedCombat > 0) continue; // contested already
    const underCapture =
      planet.captureProgress.factionId !== null &&
      planet.captureProgress.factionId !== intel.selfId;
    const threatened = p.inboundEnemyCombat > 0 || p.enemyDockedCombat > 0;
    if (!underCapture && !threatened) continue;
    if (queueDepthOf(planet) > 0) continue;
    // Do not pay for a hull that cannot finish before the planet falls.
    // The exact capture formula supplies the deadline; inbound fleets
    // with no local capturer still allow an anticipatory emergency build.
    const captureRate =
      Math.max(
        0,
        safeSqrt(Math.min(p.enemyDockedCapture, capturePowerClamp)) - defenseFloorFor(planet),
      ) * captureBaseRate;
    const remainingTicks =
      captureRate > 0 ? Math.floor((1 - planet.captureProgress.progress) / captureRate) : Infinity;
    if (buildTicksForPlanet(planet, 'frigate', 30) >= remainingTicks) continue;
    if (tryQueue(planet, 'frigate', 'emergency')) emergencies++;
  }

  // ── 2. Pacification garrisons: resisting conquests want capture-power
  //       in the garrison (full-weight resistance decay). Frigates are the
  //       per-credit pacifiers (1 capture power / 150 cr).
  //
  //       BUDGET SPLIT: pacify may spend at most HALF the bank per eval.
  //       Its demand is proportional to the conquest rate, so during an
  //       expansion streak an uncapped pacify pass consumes the entire
  //       economy and the army pass never sees a credit — the observed
  //       failure mode was a 30-frigate "navy" with zero capitals after a
  //       full war. Halving leaves the other half to accumulate toward
  //       the army's saving target while pacification still keeps pace.
  let pacifyBudget = Math.floor(credits / 2);
  for (const planet of intel.ownPlanets) {
    if (occupationResistanceFor(planet) < config.pacifyResistanceThreshold) continue;
    const p = presenceOf(intel, planet.systemId);
    // Income-proportional garrison target (see config): one frigate per
    // ~6/s of world income, capped — upkeep must not exceed what the
    // garrison liberates.
    const targetPower = Math.min(
      config.pacifyGarrisonPowerMax,
      Math.max(1, Math.ceil(incomeForPlanet(planet) / config.pacifyIncomeDivisor)),
    );
    const plannedPower =
      planet.production.queue.reduce((sum, order) => sum + captureWeightFor(order.shipClass), 0) +
      (queuedPower.get(planet.id) ?? 0);
    if (p.garrisonCapture + plannedPower >= targetPower) continue;
    const cost = buildCostForPlanet(planet, 'frigate');
    if (cost > pacifyBudget) continue;
    if (tryQueue(planet, 'frigate', 'pacify')) pacifyBudget -= cost;
  }

  // Trade hubs repay themselves in 100 peaceful seconds. Invest while the
  // fleet can hold its own, preserving an emergency reserve and buying at
  // most one per evaluation. Incoming attacks or a military deficit put
  // hulls first; occupied worlds cannot yet deliver that economic return.
  const peaceful = intel.ownPlanets.every((planet) => {
    const p = presenceOf(intel, planet.systemId);
    return (
      p.enemyDockedCombat === 0 &&
      p.inboundEnemyCombat === 0 &&
      !intel.encounterSystems.has(planet.systemId) &&
      (planet.captureProgress.factionId === null ||
        planet.captureProgress.factionId === intel.selfId)
    );
  });
  if (!armyBehind && peaceful && intel.ownPlanets.length >= 2 && intel.economy.netPerSec > 0) {
    const investment = intel.ownPlanets
      .filter(
        (planet) =>
          occupationResistanceFor(planet) === 0 && !planet.modifiers?.includes('trade-hub'),
      )
      .sort(
        (a, b) =>
          defenseFloorFor(b) - defenseFloorFor(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )[0];
    const cost = planetUpgradeCost('trade-hub');
    if (investment !== undefined && canEmit() && credits >= cost + config.reserveCredits) {
      commands.push({
        type: 'upgrade-planet',
        payload: {
          planetId: investment.id,
          modifierId: 'trade-hub',
        },
      });
      credits -= cost;
    }
  }

  // ── 3. Army: counter-composition, built at the best industrial world.
  //       Loop until the economy guard refuses. Frigates are additionally
  //       share-capped (config.maxArmyFrigateShare10): the pacify/emergency
  //       pipelines keep making them anyway and they deploy into the army
  //       over time — past the cap, army credits only buy capitals.
  const { frigates: ownFrigates, total: ownHulls } = ownHullCounts(intel);
  const frigateCapped = ownHulls > 0 && ownFrigates * 10 >= ownHulls * config.maxArmyFrigateShare10;
  const preferred = desiredArmyClasses(intel).filter(
    (cls) => !(cls === 'frigate' && frigateCapped),
  );

  // SAVING (config.saveHorizonSeconds): a preferred hull that is out of
  // reach NOW but inside the net-income horizon halts the army pass — the
  // bank accumulates toward it instead of leaking into cheaper hulls (the
  // "destroyer-first" preference is meaningless if every 750-credit bank
  // immediately becomes a cruiser). Falling down the ladder is reserved
  // for hulls the economy genuinely cannot reach (net ≤ 0, or the horizon
  // is too far) — building cheap while truly poor is correct.
  const net = intel.economy.netPerSec;
  const worthSavingFor = (shipClass: ShipClassId): boolean => {
    if (net <= 0) return false;
    const target = costFor(shipClass) + config.reserveCredits;
    return credits + net * config.saveHorizonSeconds >= target;
  };
  const nurseryRisk = (planet: Planet): number => {
    const p = presenceOf(intel, planet.systemId);
    return (
      (p.inboundEnemyCombat > 0 || p.enemyDockedCombat > 0 ? 2 : 0) +
      (occupationResistanceFor(planet) > 0 ? 1 : 0)
    );
  };

  let safety = 0;
  while (canEmit() && safety < 12) {
    safety++;
    let queuedOne = false;
    for (const shipClass of preferred) {
      // Price the actual delivery time, including backlog. Filling an
      // already busy foundry while another yard is idle delays the navy;
      // resisting worlds also hold completed ships until pacification.
      const industrial = intel.ownPlanets.slice().sort((a, b) => {
        const risk = nurseryRisk(a) - nurseryRisk(b);
        if (risk !== 0) return risk;
        const score = (planet: Planet): number =>
          buildCostForPlanet(planet, shipClass) * 2 +
          buildTicksForPlanet(planet, shipClass, 30) +
          planet.production.queue.reduce((sum, order) => sum + order.ticksRemaining, 0) +
          (queuedTicks.get(planet.id) ?? 0);
        return score(a) - score(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      });
      for (const planet of industrial) {
        if (tryQueue(planet, shipClass, 'army')) {
          queuedOne = true;
          break;
        }
      }
      if (queuedOne) break;
      // Not affordable anywhere. If the bank can REACH this hull soon,
      // stop the army pass and save — do not fall to a cheaper class.
      if (worthSavingFor(shipClass)) break;
    }
    if (!queuedOne) break;
  }

  return commands;
}
