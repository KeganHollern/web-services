// Commander AI tasking — GLOBAL fleet→mission assignment. Instead of each
// fleet greedily scoring its own neighborhood (which dribbles single
// fleets into defended systems), the commander walks the mission list in
// priority order and masses the cheapest sufficient force onto each
// objective:
//
//   - power already at / committed to the target counts first (garrison,
//     docked fleets, fleets the LEDGER says are en route);
//   - available fleets join nearest-first until the requirement is met;
//   - an under-strength assault STAGES instead of attacking: gathered
//     fleets converge on the own planet nearest the target and merge, so
//     the strike launches massed on a later evaluation;
//   - an over-strength stack SPLITS a right-sized expansion party off for
//     a take, keeping the main battle stack together;
//   - defense is never abandoned for being under-strength — any presence
//     at an own planet under decapture contests the system, which STOPS
//     the capture clock and forces a battle (the sim only accrues capture
//     while unopposed), so even a small response buys real time.
//
// The mission LEDGER (fleetId → target systemId) is the cross-evaluation
// commitment memory: an assigned fleet is not re-tasked while its mission
// stands. The ledger is derived purely from committed snapshots + prior
// ledger, so replays reproduce it exactly.
//
// Determinism: id-sorted iteration, integer math, no RNG, no wall-clock.

import { captureWeightFor } from '@core/balance';
import type { Fleet, Vec2 } from '@core/types';
import { findPath } from '@galaxy/pathfinding';
import { transitDurationTicks } from '@galaxy/tick';

import { fleetCapturePower, fleetCombatPower } from '../power';
import type { CommanderConfig } from './config';
import { enemyDefensiveCombat, hopDistances, presenceOf, type Intel } from './intel';
import type { Mission } from './missions';

// Matches `AiCommand` (src/session/aiPeer.ts) without importing the session
// layer here; the driver re-checks the shape at submit time.
export type CommanderCommand = {
  readonly type: string;
  readonly payload: unknown;
};

export type Ledger = ReadonlyMap<string, string>; // fleetId → target systemId

export type TaskingResult = {
  readonly commands: readonly CommanderCommand[];
  readonly ledger: Ledger;
};

type MintId = (kind: string) => string;

// Keep a useful reserve behind (at least another capture party), preferring
// inexpensive hulls for occupation while capitals remain concentrated.
function captureParty(fleet: Fleet, needed: number): string[] | null {
  if (needed <= 0 || fleetCapturePower(fleet.ships) < needed * 2) return null;
  const ordered = fleet.ships
    .slice()
    .sort(
      (a, b) =>
        captureWeightFor(a.shipClass) - captureWeightFor(b.shipClass) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const take: string[] = [];
  let power = 0;
  for (const ship of ordered) {
    if (power >= needed || take.length >= ordered.length - 1) break;
    take.push(ship.id);
    power += captureWeightFor(ship.shipClass);
  }
  const retainedCombat = fleetCombatPower(fleet.ships.filter((ship) => !take.includes(ship.id)));
  return power >= needed && retainedCombat >= 24 ? take : null;
}

// ── Ledger upkeep ───────────────────────────────────────────────────────────

// Carry forward entries that still make sense: the fleet exists and its
// target still has a standing mission. Everything else is released back to
// the available pool.
function carryLedger(
  prev: Ledger,
  intel: Intel,
  missionBySystem: ReadonlyMap<string, Mission>,
): Map<string, string> {
  const next = new Map<string, string>();
  const fleetById = new Map<string, Fleet>();
  for (const f of intel.ownDockedFleets) fleetById.set(f.id, f);
  // In-transit own fleets keep their entries too (they are mid-journey to
  // the target; not commandable this eval but their power still counts).
  const sortedPrev = [...prev.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [fleetId, target] of sortedPrev) {
    if (!missionBySystem.has(target)) continue;
    const docked = fleetById.get(fleetId);
    if (docked !== undefined) {
      next.set(fleetId, target);
      continue;
    }
    // Not docked: still alive in transit? (Dead fleets drop out here.)
    // intel.ownDockedFleets only carries docked ones, so check presence of
    // the id among all snapshot fleets via the transit ledger the intel
    // layer can't give us — the caller passes transit fleets separately.
    next.set(fleetId, target); // provisional; pruned below by caller data
  }
  return next;
}

// ── Assignment ──────────────────────────────────────────────────────────────

export type AssignInputs = {
  readonly intel: Intel;
  readonly missions: readonly Mission[];
  readonly prevLedger: Ledger;
  readonly config: CommanderConfig;
  readonly mintId: MintId;
  // ALL own fleets (docked + transit), id-sorted — for ledger power
  // accounting and pruning dead entries.
  readonly ownFleetsAll: readonly Fleet[];
};

export function assignFleets(inputs: AssignInputs): TaskingResult {
  const { intel, missions, prevLedger, config, mintId, ownFleetsAll } = inputs;
  const commands: CommanderCommand[] = [];
  const pathAdjacency = new Map<string, ReadonlySet<string>>();
  for (const [sys, neighbors] of intel.adjacency) pathAdjacency.set(sys, new Set(neighbors));
  const positions = new Map<string, Vec2>();
  for (const [sys, planet] of intel.planetBySystem) {
    if (planet.position !== undefined) positions.set(sys, planet.position);
  }
  const paths = new Map<string, readonly string[]>();
  const pathBetween = (from: string, to: string): readonly string[] => {
    const key = `${from}\n${to}`;
    let path = paths.get(key);
    if (path === undefined) {
      path = findPath(from, to, pathAdjacency, positions);
      paths.set(key, path);
    }
    return path;
  };
  const pathSafe = (fleet: Fleet, target: string): boolean => {
    if (fleet.location.kind !== 'docked') return false;
    const origin = fleet.location.systemId;
    if (origin === target) return true;
    const path = pathBetween(origin, target);
    if (path.length === 0) return false;
    const power = fleetCombatPower(fleet.ships);
    // Every waypoint docks and can pin the fleet in a battle. Price the
    // reducer's exact path, not just the destination's empty garrison.
    return path.slice(0, -1).every((sys) => {
      const hostile = enemyDefensiveCombat(intel, sys) + presenceOf(intel, sys).inboundEnemyCombat;
      return power * config.assaultMarginDen >= hostile * config.assaultMarginNum;
    });
  };
  const travelTicks = (from: string, to: string): number => {
    let elapsed = 0;
    let previous = from;
    for (const next of pathBetween(from, to)) {
      elapsed += transitDurationTicks(positions.get(previous), positions.get(next));
      previous = next;
    }
    return elapsed;
  };

  const missionBySystem = new Map<string, Mission>();
  for (const m of missions) missionBySystem.set(m.targetSystemId, m);

  const fleetById = new Map<string, Fleet>();
  for (const f of ownFleetsAll) fleetById.set(f.id, f);

  // Ledger: carry valid entries, prune dead fleets.
  const ledger = carryLedger(prevLedger, intel, missionBySystem);
  for (const fleetId of [...ledger.keys()].sort()) {
    if (!fleetById.has(fleetId)) ledger.delete(fleetId);
    const fleet = fleetById.get(fleetId);
    const target = ledger.get(fleetId);
    if (
      fleet !== undefined &&
      target !== undefined &&
      fleet.location.kind === 'docked' &&
      (fleet.route === undefined || fleet.route.length === 0) &&
      !pathSafe(fleet, target)
    ) {
      ledger.delete(fleetId);
    }
  }

  // An imminent home defense can recall a docked expedition. Commitment
  // prevents indecision, but must not make the entire navy ignore a raid.
  for (const fleet of intel.ownDockedFleets) {
    const target = ledger.get(fleet.id);
    if (target === undefined || fleet.location.kind !== 'docked') continue;
    const current = missionBySystem.get(target);
    if (current === undefined || current.priority < 2) continue;
    const nearby = hopDistances(intel.adjacency, fleet.location.systemId, config.gatherHops);
    if (missions.some((m) => m.kind === 'defend' && nearby.has(m.targetSystemId))) {
      ledger.delete(fleet.id);
    }
  }

  // Available = own docked fleets that are not pinned in an encounter
  // (anti-extraction: the reducer rejects routing a battle participant)
  // and not already committed by the ledger.
  const available: Fleet[] = [];
  for (const fleet of intel.ownDockedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    if (intel.encounterSystems.has(fleet.location.systemId)) continue;
    if (ledger.has(fleet.id)) continue;
    // A fleet mid-multi-hop (pending waypoints) is in motion; let it run.
    if (fleet.route !== undefined && fleet.route.length > 0) continue;
    available.push(fleet);
  }

  const assignedThisEval = new Set<string>();
  let firstUnmetCapture: Mission | null = null;
  const emit = (cmd: CommanderCommand): boolean => {
    if (commands.length >= config.maxCommandsPerEval) return false;
    commands.push(cmd);
    return true;
  };

  const planetIdOf = (systemId: string): string | null =>
    intel.planetBySystem.get(systemId)?.id ?? null;

  // ── Evacuation ────────────────────────────────────────────────────────
  // An expeditionary fleet (parked on a NON-own system — mid-capture or
  // waypointing) with overwhelming enemy power inbound retreats to the
  // nearest own planet BEFORE the encounter pins it. Losing the capture
  // progress is cheaper than losing the fleet — the anti-extraction rule
  // makes a battle inescapable once it starts. Own planets are never
  // evacuated (the garrison and the world itself are at stake there).
  for (const fleet of intel.ownDockedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    const sys = fleet.location.systemId;
    if (intel.encounterSystems.has(sys)) continue;
    const planet = intel.planetBySystem.get(sys);
    if (planet !== undefined && planet.ownerId === intel.selfId) continue;
    const p = presenceOf(intel, sys);
    const doom = p.enemyDockedCombat + p.inboundEnemyCombat;
    const us = p.ownDockedCombat + p.inboundOwnCombat;
    if (doom === 0 || doom * 10 < us * 15) continue; // retreat at ≥1.5× odds
    // Nearest own planet (hop-asc, id-asc) inside the gather radius.
    const hops = hopDistances(intel.adjacency, sys, config.gatherHops);
    let refuge: string | null = null;
    let refugeHops = Infinity;
    for (const own of intel.ownPlanets) {
      const h = hops.get(own.systemId);
      if (h === undefined || h === 0) continue;
      const refugePresence = presenceOf(intel, own.systemId);
      if (refugePresence.enemyDockedCombat > 0 || refugePresence.inboundEnemyCombat > 0) continue;
      if (!pathSafe(fleet, own.systemId)) continue;
      if (h < refugeHops || (h === refugeHops && (refuge === null || own.systemId < refuge))) {
        refuge = own.systemId;
        refugeHops = h;
      }
    }
    const refugePlanetId = refuge !== null ? planetIdOf(refuge) : null;
    if (refugePlanetId === null) continue;
    if (
      !emit({
        type: 'route-fleet',
        payload: { fleetIds: [fleet.id], destinationPlanetId: refugePlanetId },
      })
    ) {
      break;
    }
    ledger.delete(fleet.id);
    assignedThisEval.add(fleet.id);
  }

  for (const mission of missions) {
    if (commands.length >= config.maxCommandsPerEval) break;
    const target = mission.targetSystemId;
    const targetPlanetId = planetIdOf(target);
    if (targetPlanetId === null) continue;

    // ── Power already committed to this target ──────────────────────────
    const p = presenceOf(intel, target);
    const planet = intel.planetBySystem.get(target);
    const garrisonCombat = planet?.ownerId === intel.selfId ? p.garrisonCombat : 0;
    const garrisonCapture = planet?.ownerId === intel.selfId ? p.garrisonCapture : 0;
    let haveCombat = garrisonCombat;
    let haveCapture = garrisonCapture;
    const counted = new Set<string>();
    // Docked at the target (whether or not ledgered).
    for (const fleet of intel.ownDockedFleets) {
      if (assignedThisEval.has(fleet.id)) continue;
      if (ledger.has(fleet.id) && ledger.get(fleet.id) !== target) continue;
      if (fleet.location.kind === 'docked' && fleet.location.systemId === target) {
        haveCombat += fleetCombatPower(fleet.ships);
        haveCapture += fleetCapturePower(fleet.ships);
        counted.add(fleet.id);
        // A free fleet sitting on the target is implicitly on the mission.
        if (!ledger.has(fleet.id)) ledger.set(fleet.id, target);
      }
    }
    // Ledgered to the target but elsewhere (en route / waypoint-docked).
    for (const [fleetId, t] of [...ledger.entries()].sort()) {
      if (t !== target || counted.has(fleetId)) continue;
      const fleet = fleetById.get(fleetId);
      if (fleet === undefined) continue;
      haveCombat += fleetCombatPower(fleet.ships);
      haveCapture += fleetCapturePower(fleet.ships);
      counted.add(fleetId);
      // Docked off-target with no pending route: its journey was cut short
      // (interrupt, waypoint stall) — re-issue the order.
      if (
        fleet.location.kind === 'docked' &&
        fleet.location.systemId !== target &&
        (fleet.route === undefined || fleet.route.length === 0) &&
        !intel.encounterSystems.has(fleet.location.systemId)
      ) {
        if (
          !emit({
            type: 'route-fleet',
            payload: { fleetIds: [fleetId], destinationPlanetId: targetPlanetId },
          })
        ) {
          break;
        }
      }
    }

    const needCombat = (): number => mission.requiredCombat - haveCombat;
    const needCapture = (): number => mission.requiredCapture - haveCapture;
    if (needCombat() <= 0 && needCapture() <= 0) continue; // covered

    // ── Gather available fleets, nearest-first ──────────────────────────
    const hops = hopDistances(intel.adjacency, target, config.gatherHops);
    const reachable = available
      .filter(
        (f) =>
          !assignedThisEval.has(f.id) &&
          !counted.has(f.id) &&
          !ledger.has(f.id) &&
          f.location.kind === 'docked' &&
          hops.has(f.location.systemId) &&
          pathSafe(f, target),
      )
      .sort((a, b) => {
        const da = hops.get((a.location as { systemId: string }).systemId)!;
        const db = hops.get((b.location as { systemId: string }).systemId)!;
        if (da !== db) return da - db;
        const ca = fleetCombatPower(a.ships);
        const cb = fleetCombatPower(b.ships);
        if (ca !== cb) return cb - ca;
        return a.id < b.id ? -1 : 1;
      });

    const recruits: Fleet[] = [];
    for (const fleet of reachable) {
      if (needCombat() <= 0 && needCapture() <= 0) break;
      recruits.push(fleet);
      haveCombat += fleetCombatPower(fleet.ships);
      haveCapture += fleetCapturePower(fleet.ships);
    }
    const met = needCombat() <= 0 && needCapture() <= 0;

    if (met) {
      // A batched order is not a synchronized arrival: separate origins
      // can be minutes apart. Assemble offensive forces physically before
      // entering a defended system so the first fleet is not sacrificed.
      const origins = new Set(
        recruits.map((f) => (f.location.kind === 'docked' ? f.location.systemId : '')),
      );
      const firstArrival = Math.min(...[...origins].map((origin) => travelTicks(origin, target)));
      const earlyPower = recruits
        .filter(
          (f) =>
            f.location.kind === 'docked' &&
            travelTicks(f.location.systemId, target) <= firstArrival + 90,
        )
        .reduce((sum, f) => sum + fleetCombatPower(f.ships), 0);
      if (
        mission.priority >= 2 &&
        mission.requiredCombat > 0 &&
        origins.size > 1 &&
        earlyPower < mission.requiredCombat
      ) {
        const rally = intel.ownPlanets
          .filter((own) => {
            const p = presenceOf(intel, own.systemId);
            return (
              hops.has(own.systemId) &&
              p.enemyDockedCombat === 0 &&
              p.inboundEnemyCombat === 0 &&
              recruits.every((fleet) => pathSafe(fleet, own.systemId))
            );
          })
          .sort(
            (a, b) =>
              hops.get(a.systemId)! - hops.get(b.systemId)! ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          )[0];
        if (rally !== undefined) {
          const moving = recruits.filter(
            (f) => f.location.kind === 'docked' && f.location.systemId !== rally.systemId,
          );
          if (
            moving.length > 0 &&
            emit({
              type: 'route-fleet',
              payload: { fleetIds: moving.map((f) => f.id), destinationPlanetId: rally.id },
            })
          ) {
            for (const f of recruits) assignedThisEval.add(f.id);
          }
        }
        continue;
      }

      // Split BEFORE assigning a whole stack. The old split branch only
      // ran after recruiting failed, so nearby doomstacks always spent
      // their entire force capturing one empty world.
      if (mission.kind === 'take' && mission.requiredCombat === 0 && recruits.length === 1) {
        const donor = recruits[0]!;
        const need = mission.requiredCapture - (haveCapture - fleetCapturePower(donor.ships));
        const party = captureParty(donor, need);
        const subset =
          party !== null &&
          pathSafe(
            {
              ...donor,
              ships: donor.ships.filter((ship) => party.includes(ship.id)),
            },
            target,
          )
            ? party
            : null;
        if (subset !== null && commands.length + 2 <= config.maxCommandsPerEval) {
          const newFleetId = mintId('split');
          emit({
            type: 'split-fleet',
            payload: {
              fleetId: donor.id,
              takeShipIds: subset,
              newFleetId,
            },
          });
          emit({
            type: 'route-fleet',
            payload: {
              fleetIds: [newFleetId],
              destinationPlanetId: targetPlanetId,
            },
          });
          ledger.set(newFleetId, target);
          assignedThisEval.add(donor.id);
          continue;
        }
      }
      // Strike: one batched route command for everyone not already there.
      const moving = recruits.filter(
        (f) => f.location.kind === 'docked' && f.location.systemId !== target,
      );
      if (moving.length > 0) {
        if (
          !emit({
            type: 'route-fleet',
            payload: {
              fleetIds: moving.map((f) => f.id),
              destinationPlanetId: targetPlanetId,
            },
          })
        ) {
          break;
        }
      }
      for (const f of recruits) {
        ledger.set(f.id, target);
        assignedThisEval.add(f.id);
      }
      continue;
    }

    // ── Under-strength ───────────────────────────────────────────────────
    if (mission.kind === 'reinforce') {
      // NEVER feed a losing battle piecemeal — the anti-extraction rule
      // makes every ship sent an unrecoverable commitment. The pinned
      // force fights with what it has; relief arrives massed or not at
      // all.
      continue;
    }

    if (mission.kind === 'defend') {
      // Existing presence already contests the clock. Repeatedly sending
      // one more sacrificial frigate into that battle only feeds losses.
      if (counted.size > 0 || garrisonCombat > 0) continue;
      // Presence contests the system and STOPS the capture clock (the sim
      // only accrues capture while unopposed), so send ONE clock-stopper:
      // the cheapest of the nearest fleets. Throwing the whole
      // under-strength gather into the defense would feed the same
      // piecemeal-loss failure the reinforce rule above avoids.
      const stopper = recruits
        .filter((f) => f.location.kind === 'docked' && f.location.systemId !== target)
        .sort((a, b) => {
          const ca = fleetCombatPower(a.ships);
          const cb = fleetCombatPower(b.ships);
          if (ca !== cb) return ca - cb; // cheapest first
          return a.id < b.id ? -1 : 1;
        })[0];
      if (stopper !== undefined) {
        if (
          !emit({
            type: 'route-fleet',
            payload: { fleetIds: [stopper.id], destinationPlanetId: targetPlanetId },
          })
        ) {
          break;
        }
        ledger.set(stopper.id, target);
        assignedThisEval.add(stopper.id);
      }
      continue;
    }

    // Under-strength capture mission: remember it for the global rally
    // step below (per-mission staging caused competing missions to shuttle
    // the same small fleets between different rally points forever).
    if (firstUnmetCapture === null) firstUnmetCapture = mission;

    if (mission.kind === 'take' && mission.requiredCombat === 0) {
      // No single sufficient party in range — split one off a big stack so
      // the main force stays massed. Greedy smallest-ships-first subset
      // that clears the capture requirement.
      const need = mission.requiredCapture;
      const donor = available
        .filter(
          (f) =>
            !assignedThisEval.has(f.id) &&
            f.location.kind === 'docked' &&
            !intel.encounterSystems.has(f.location.systemId) &&
            fleetCapturePower(f.ships) >= need + 4 &&
            presenceOf(intel, f.location.systemId).inboundEnemyCombat === 0 &&
            pathSafe(f, target),
        )
        .sort((a, b) => {
          const ca = fleetCapturePower(a.ships);
          const cb = fleetCapturePower(b.ships);
          if (ca !== cb) return cb - ca; // biggest stack donates
          return a.id < b.id ? -1 : 1;
        })[0];
      if (donor !== undefined) {
        const take = captureParty(donor, need);
        const party =
          take === null
            ? null
            : {
                ...donor,
                ships: donor.ships.filter((ship) => take.includes(ship.id)),
              };
        if (take !== null && party !== null && pathSafe(party, target)) {
          const newFleetId = mintId('split');
          if (
            emit({
              type: 'split-fleet',
              payload: { fleetId: donor.id, takeShipIds: take, newFleetId },
            })
          ) {
            ledger.set(newFleetId, target);
            assignedThisEval.add(donor.id);
          }
        }
      }
      continue;
    }
  }

  // ── Global rally ──────────────────────────────────────────────────────
  // ONE concentration point per evaluation: every leftover unassigned
  // fleet converges on the own planet closest to the highest-priority
  // unmet capture mission. Per-mission staging is deliberately NOT a thing
  // — two under-strength missions would each hoard a fleet and shuttle
  // them between competing rally points forever. One rally + the merge
  // pass below turns scattered dribbles into a strike force the next
  // gather can actually use.
  if (firstUnmetCapture !== null) {
    const target = firstUnmetCapture.targetSystemId;
    const hops = hopDistances(intel.adjacency, target, config.gatherHops);
    let rally: string | null = null;
    let rallyHops = Infinity;
    for (const own of intel.ownPlanets) {
      const h = hops.get(own.systemId);
      if (h === undefined) continue;
      const pr = presenceOf(intel, own.systemId);
      if (pr.enemyDockedCombat > 0 || pr.inboundEnemyCombat > 0) continue;
      if (h < rallyHops || (h === rallyHops && (rally === null || own.systemId < rally))) {
        rally = own.systemId;
        rallyHops = h;
      }
    }
    const rallyPlanetId = rally !== null ? planetIdOf(rally) : null;
    if (rally !== null && rallyPlanetId !== null) {
      const moving = intel.ownDockedFleets.filter(
        (f) =>
          f.location.kind === 'docked' &&
          f.location.systemId !== rally &&
          !assignedThisEval.has(f.id) &&
          !ledger.has(f.id) &&
          !intel.encounterSystems.has(f.location.systemId) &&
          (f.route === undefined || f.route.length === 0) &&
          pathSafe(f, rally),
      );
      if (moving.length > 0) {
        if (
          emit({
            type: 'route-fleet',
            payload: {
              fleetIds: moving.map((f) => f.id),
              destinationPlanetId: rallyPlanetId,
            },
          })
        ) {
          // NOT ledgered: the rally is consolidation, not commitment.
          for (const f of moving) assignedThisEval.add(f.id);
        }
      }
    }
  }

  // ── Garrison promotion ──────────────────────────────────────────────────
  // Production lands in the garrison; this is how built ships become
  // mobile force. A garrison at a SAFE (no hostiles present or inbound),
  // fully-pacified world deploys into a fleet once it reaches the
  // configured power. Resisting worlds keep their garrisons (full-weight
  // pacification); threatened worlds keep them as standing defense.
  let deploys = 0;
  for (const planet of intel.ownPlanets) {
    if (deploys >= config.deploysPerEval) break;
    if (planet.garrison.length === 0) continue;
    if ((planet.occupationResistance ?? 0) > 0) continue;
    const pr = presenceOf(intel, planet.systemId);
    if (pr.enemyDockedCombat > 0 || pr.inboundEnemyCombat > 0) continue;
    if (intel.encounterSystems.has(planet.systemId)) continue;
    if (fleetCapturePower(planet.garrison) < config.deployGarrisonPower) continue;
    if (
      !emit({
        type: 'deploy-garrison',
        payload: { planetId: planet.id, newFleetId: mintId('deploy') },
      })
    ) {
      break;
    }
    deploys++;
  }

  // ── Consolidation: merge co-located idle fleets ───────────────────────────
  // Unassigned, unledgered, out-of-combat fleets at the same system fold
  // into one stack (the reducer keeps min(fleetIds)), so the next gather
  // moves one big fleet instead of three stragglers.
  const idleBySystem = new Map<string, Fleet[]>();
  for (const fleet of intel.ownDockedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    if (fleet.route !== undefined && fleet.route.length > 0) continue;
    if (assignedThisEval.has(fleet.id) || ledger.has(fleet.id)) continue;
    if (intel.encounterSystems.has(fleet.location.systemId)) continue;
    const list = idleBySystem.get(fleet.location.systemId);
    if (list === undefined) idleBySystem.set(fleet.location.systemId, [fleet]);
    else list.push(fleet);
  }
  for (const sys of [...idleBySystem.keys()].sort()) {
    const fleets = idleBySystem.get(sys)!;
    if (fleets.length < 2) continue;
    if (
      !emit({
        type: 'merge-fleets',
        payload: { fleetIds: fleets.map((f) => f.id).sort() },
      })
    ) {
      break;
    }
  }

  return { commands, ledger };
}
