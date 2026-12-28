// Live-battle HP overlay for the galaxy HUD (UX: in-progress fleet HP).
//
// While a battle runs, the canonical galaxy `Fleet.ships[].hp` /
// `Planet.garrison[].hp` stay frozen at their pre-battle values — the real
// fold-back is `applyBattleResult` at battle end (battle.md / fleets.md).
// That leaves the player watching the galaxy map with HP bars and ship
// counts that don't move for the whole fight.
//
// `overlayActiveBattles` produces a PRESENTATION-ONLY `GalaxyState` where
// fleets/garrisons sitting in a contested system have their ships' HP
// replaced with the live battle value and destroyed ships removed. It is
// fed to the HUD derivations + side panels ONLY — never written back into
// the store, the session, or `applyBattleResult`, so the determinism
// contract / replay canary are untouched. Float math and unsorted Map
// iteration are fine here: this is the render layer (determinism.md).
//
// The 3D galaxy scene keeps reading raw `store.getState().galaxy` and shows
// aggregate fleet icons, so it is intentionally unaffected.

import type { EncounterId, GalaxyState, ShipInstanceId } from '@core/types';

export type LiveBattleSample = {
  readonly ships: ReadonlyMap<ShipInstanceId, { current: number; max: number }>;
  readonly encounterIds: readonly EncounterId[];
};

// FNV-1a-ish 32-bit string fold. Used only to decide whether the overlay
// output can be reused (presentation memo) — not a determinism surface.
function foldStr(h: number, s: string): number {
  let acc = h;
  for (let i = 0; i < s.length; i++) {
    acc ^= s.charCodeAt(i);
    acc = Math.imul(acc, 0x01000193);
  }
  return acc >>> 0;
}

// Cheap content signature over the sample: the set of active encounters plus
// every live ship's id + current HP. Two frames with the same signature
// describe the same combat state, so the cached overlay reference is reused
// (avoids re-firing the FleetPanel / HUD signals 60×/sec between sim ticks).
function sampleSignature(sample: LiveBattleSample): number {
  let h = 0x811c9dc5;
  for (const id of sample.encounterIds) h = foldStr(h, id);
  h = (h ^ 0x2d2d) >>> 0;
  for (const [id, hp] of sample.ships) {
    h = foldStr(h, id);
    h ^= hp.current;
    h = Math.imul(h, 0x01000193);
    h ^= hp.max << 1;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Presentation memo: between two render frames inside the same sim tick the
// galaxy reference is stable (the store returns the same object) and the
// sample signature is unchanged, so we hand back the identical overlaid
// reference and Solid skips the downstream re-render.
let memo: { galaxy: GalaxyState; sig: number; result: GalaxyState } | null = null;

export function overlayActiveBattles(galaxy: GalaxyState, sample: LiveBattleSample): GalaxyState {
  // Common case: nothing fighting — identity, zero allocation.
  if (sample.encounterIds.length === 0) return galaxy;

  const sig = sampleSignature(sample);
  if (memo !== null && memo.galaxy === galaxy && memo.sig === sig) {
    return memo.result;
  }

  const result = computeOverlay(galaxy, sample);
  memo = { galaxy, sig, result };
  return result;
}

function computeOverlay(galaxy: GalaxyState, sample: LiveBattleSample): GalaxyState {
  // Which systems are contested by a battle we have a live ship sample for.
  // Join the active encounter ids against the galaxy's encounter rows — the
  // same correlation `main.ts` does for the battles-in-progress panel. A
  // battle whose encounter row hasn't landed yet (spawn/dispose race) is
  // skipped, so its fleets keep showing pre-battle state rather than
  // momentarily reading as wiped.
  const activeIds = new Set<EncounterId>(sample.encounterIds);
  const battleSystems = new Set<string>();
  for (const enc of galaxy.encounters) {
    if (activeIds.has(enc.id)) battleSystems.add(enc.systemId);
  }
  if (battleSystems.size === 0) return galaxy;

  const live = sample.ships;

  let fleetsChanged = false;
  const fleets = [];
  for (const fleet of galaxy.fleets) {
    if (fleet.location.kind !== 'docked' || !battleSystems.has(fleet.location.systemId)) {
      fleets.push(fleet);
      continue;
    }
    let shipsChanged = false;
    const ships = [];
    for (const ship of fleet.ships) {
      const hp = live.get(ship.id);
      if (hp === undefined) {
        // Absent from the live world → destroyed this battle. Drop it.
        shipsChanged = true;
        continue;
      }
      if (hp.current !== ship.hp.current || hp.max !== ship.hp.max) {
        ships.push({ ...ship, hp: { current: hp.current, max: hp.max } });
        shipsChanged = true;
      } else {
        ships.push(ship);
      }
    }
    if (!shipsChanged) {
      fleets.push(fleet);
      continue;
    }
    fleetsChanged = true;
    // A fully-wiped fleet is dropped from the display, mirroring
    // `applyBattleResult` removing emptied fleets at battle end.
    if (ships.length > 0) fleets.push({ ...fleet, ships });
  }

  let planetsChanged = false;
  const planets = [];
  for (const planet of galaxy.planets) {
    if (planet.garrison.length === 0 || !battleSystems.has(planet.systemId)) {
      planets.push(planet);
      continue;
    }
    let garrisonChanged = false;
    const garrison = [];
    for (const ship of planet.garrison) {
      const hp = live.get(ship.id);
      if (hp === undefined) {
        garrisonChanged = true;
        continue;
      }
      if (hp.current !== ship.hp.current || hp.max !== ship.hp.max) {
        garrison.push({ ...ship, hp: { current: hp.current, max: hp.max } });
        garrisonChanged = true;
      } else {
        garrison.push(ship);
      }
    }
    if (!garrisonChanged) {
      planets.push(planet);
      continue;
    }
    planetsChanged = true;
    planets.push({ ...planet, garrison });
  }

  if (!fleetsChanged && !planetsChanged) return galaxy;
  return {
    ...galaxy,
    ...(fleetsChanged ? { fleets } : {}),
    ...(planetsChanged ? { planets } : {}),
  };
}
