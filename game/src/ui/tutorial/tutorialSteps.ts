// The Tutorial walkthrough — the ordered list of coach steps and the pure
// predicates that decide when each is satisfied. This module is DOM- and
// Solid-free so it is Node-testable: every predicate is a pure function of the
// latest sampled galaxy snapshot, the current selection, and a small accumulator
// of bus events the controller fills (`tutorialController.ts`).
//
// Nothing here touches the sim: the tutorial is a presentation-layer overlay
// that READS galaxy state and reacts. It never writes to a reducer or emits onto
// the galaxy bus, so the determinism contract / replay canary are unaffected.

import {
  tutorialStepTexts,
  type TutorialStepId,
  type TutorialStepText,
} from '@content/text/tutorial';
import { seedTutorial } from '@core/scenarios/index';
import type { FactionId, GalaxySnapshot } from '@core/types';
import type { Selection } from '@galaxy/selectionStore';

import { shipClassShortName } from '../shipNaming';

// -----------------------------------------------------------------------------
// Tutorial map anchors — mirror `core/scenarios/tutorial.ts`'s authored chain:
// home → neutral → defended → enemy home.
// -----------------------------------------------------------------------------

const HOME_SYSTEM = 'system-00';
export const HOME_PLANET = 'planet-00';
const NEUTRAL_SYSTEM = 'system-01';
const NEUTRAL_PLANET = 'planet-01';
const DEFENDED_SYSTEM = 'system-02';
const DEFENDED_PLANET = 'planet-02';
const ENEMY_HOME_SYSTEM = 'system-03';

// data-testid anchors for the spotlight, duplicated here as plain string
// literals (NOT imported from the Solid UI modules) so this file stays
// Node-testable. Keep in sync with their owners:
//   galaxy-hud-system-<planetId>  — GalaxyHud GALAXY_HUD_SYSTEM_ROW_PREFIX
//   galaxy-hud-resources          — GalaxyHud GALAXY_HUD_RESOURCES_TESTID
//   galaxy-hud-fleet-<fleetId>    — GalaxyHud GALAXY_HUD_FLEET_ROW_PREFIX
//   galaxy-hud-capture-<planetId> — GalaxyHud GALAXY_HUD_CAPTURE_ROW_PREFIX
//   galaxy-hud-fleets             — GalaxyHud GALAXY_HUD_FLEETS_TESTID
//   fleet-panel                   — FleetPanel
//   fleet-panel-multi-merge-button — FleetPanel (shown when 2+ fleets selected)
//   galaxy-node-<systemId>        — galaxy/scene.ts planet sphere anchor (on-map)
//   galaxy-label-<systemId>       — galaxy/scene.ts planet name chips (on-map)
//   planet-panel-build-new        — PlanetPanel
//   planet-panel-build-queue-list — PlanetPanel
//   planet-panel-garrison-list    — PlanetPanel
//   planet-panel-deploy-garrison-button — PlanetPanel
//   time-control-bar              — timeControlBar
const HUD_SYSTEM_ROW = (planetId: string): string => `galaxy-hud-system-${planetId}`;
const HUD_FLEET_ROW = (fleetId: string): string => `galaxy-hud-fleet-${fleetId}`;
const HUD_CAPTURE_ROW = (planetId: string): string => `galaxy-hud-capture-${planetId}`;
// A planet on the galaxy map — anchors a spotlight to a system's sphere (the
// card unions it with the name chip). Used to point at not-yet-owned worlds,
// which have no HUD row.
const MAP_PLANET = (systemId: string): string => `galaxy-node-${systemId}`;
// The whole resources section (credits + net/sec), not just the credit count.
const HUD_RESOURCES = 'galaxy-hud-resources';
const HUD_FLEETS = 'galaxy-hud-fleets';
const FLEET_PANEL = 'fleet-panel';
const FLEET_PANEL_MULTI_MERGE = 'fleet-panel-multi-merge-button';
const PLANET_PANEL_BUILD = 'planet-panel-build-new';
const PLANET_PANEL_BUILD_QUEUE = 'planet-panel-build-queue-list';
const PLANET_PANEL_GARRISON = 'planet-panel-garrison-list';
const PLANET_PANEL_DEPLOY = 'planet-panel-deploy-garrison-button';
const TIME_CONTROL_BAR = 'time-control-bar';

// The starter squadron the build step asks the player to queue. Three frigates
// is enough to capture the neutral world and beat the lone Marshalate picket.
const STARTER_FLEET_SIZE = 3;

// -----------------------------------------------------------------------------
// Step model
// -----------------------------------------------------------------------------

// A small accumulator the controller fills from one-way galaxy-bus events.
// The local victory event can complete the campaign before the next
// presentation snapshot includes the final ownership change.
export type RecentEvents = {
  victory: boolean;
};

export type TutorialCtx = {
  readonly galaxy: GalaxySnapshot;
  readonly selection: Selection | null;
  // Current time-speed multiplier (0 paused, 1×/2×/4×) — read from the time bar.
  readonly timeMultiplier: number;
  readonly localFactionId: FactionId;
  readonly recent: RecentEvents;
};

export type TutorialStep = {
  readonly id: string;
  readonly title: string;
  readonly chapter?: string;
  // Instructional copy, including the relevant keybind hints.
  readonly body: string;
  // True ⇒ the step's objective is met and the controller auto-advances.
  // Omitted (or always-false) ⇒ the step is informational / Next-gated.
  readonly isComplete?: (ctx: TutorialCtx) => boolean;
  // Optional spotlight anchor (a data-testid) for the coach card to ring +
  // point at. A function so it can target dynamic ids (e.g. the player's
  // minted fleet id). Best-effort: the card skips the ring if the element
  // isn't mounted this frame.
  readonly highlight?: (ctx: TutorialCtx) => string | null;
};

// -----------------------------------------------------------------------------
// Pure galaxy-state helpers
// -----------------------------------------------------------------------------

function planetBySystem(g: GalaxySnapshot, systemId: string) {
  return g.planets.find((p) => p.systemId === systemId);
}

function ownerOfSystem(g: GalaxySnapshot, systemId: string): FactionId | null {
  return planetBySystem(g, systemId)?.ownerId ?? null;
}

function ownFleets(g: GalaxySnapshot, factionId: FactionId) {
  return g.fleets.filter((f) => f.ownerFactionId === factionId);
}

// Count owned hulls wherever they are now. Construction objectives must stay
// satisfied if the player deploys or moves the squadron before reading the card.
function builtShipCount(g: GalaxySnapshot, factionId: FactionId): number {
  const garrisons = g.planets
    .filter((p) => p.ownerId === factionId)
    .reduce((count, p) => count + p.garrison.length, 0);
  return garrisons + ownFleets(g, factionId).reduce((count, f) => count + f.ships.length, 0);
}

function homeShipsQueuedOrBuilt(g: GalaxySnapshot, factionId: FactionId): number {
  const home = planetBySystem(g, HOME_SYSTEM);
  const queued = home?.ownerId === factionId ? home.production.queue.length : 0;
  return queued + builtShipCount(g, factionId);
}

function clearedDefendedSystem(ctx: TutorialCtx): boolean {
  if (ownerOfSystem(ctx.galaxy, DEFENDED_SYSTEM) === ctx.localFactionId) return true;
  return (
    ownFleetDockedAt(ctx.galaxy, ctx.localFactionId, DEFENDED_SYSTEM) &&
    !ctx.galaxy.encounters.some((e) => e.systemId === DEFENDED_SYSTEM) &&
    !ctx.galaxy.fleets.some(
      (f) =>
        f.ownerFactionId !== ctx.localFactionId &&
        f.location.kind === 'docked' &&
        f.location.systemId === DEFENDED_SYSTEM,
    )
  );
}

// An owned fleet actually docked AT `systemId` (arrived, not merely en route).
function ownFleetDockedAt(g: GalaxySnapshot, factionId: FactionId, systemId: string): boolean {
  return ownFleets(g, factionId).some(
    (f) => f.location.kind === 'docked' && f.location.systemId === systemId,
  );
}

function selectionIsPlanet(selection: Selection | null, planetId: string): boolean {
  return selection?.kind === 'planet' && selection.planetId === planetId;
}

function ownFleetCount(g: GalaxySnapshot, factionId: FactionId): number {
  return ownFleets(g, factionId).length;
}

// True when the player has 2+ fleets selected (the multi-fleet panel + its Merge
// button are showing).
function isMultiFleetSelection(selection: Selection | null): boolean {
  return selection?.kind === 'fleet' && selection.fleetIds.length >= 2;
}

// Highlight for a step that points at something inside the home planet's panel.
// The panel only exists while the home world is selected, so if the player has
// clicked away, redirect the spotlight to that world's HUD row — "re-open the
// panel" — instead of leaving the highlight pointing at nothing.
function homePanelOrReopen(panelTestId: string): (ctx: TutorialCtx) => string {
  return (ctx) =>
    selectionIsPlanet(ctx.selection, HOME_PLANET) ? panelTestId : HUD_SYSTEM_ROW(HOME_PLANET);
}

// -----------------------------------------------------------------------------
// The ordered walkthrough
// -----------------------------------------------------------------------------

// The words are in `src/content/text/tutorial.ts`, in the same order.
type StepLogic = Pick<TutorialStep, 'isComplete' | 'highlight'> & { readonly id: TutorialStepId };

const WALKTHROUGH: readonly StepLogic[] = [
  {
    id: 'welcome',
    // Camera state lives in the render-side controller, not galaxy state, so
    // this step is Next-gated.
  },
  {
    id: 'select-home',
    highlight: () => HUD_SYSTEM_ROW(HOME_PLANET),
    isComplete: (ctx) => selectionIsPlanet(ctx.selection, HOME_PLANET),
  },
  {
    id: 'economy',
    highlight: () => HUD_RESOURCES,
  },
  {
    id: 'build-fleet',
    highlight: homePanelOrReopen(PLANET_PANEL_BUILD),
    isComplete: (ctx) =>
      homeShipsQueuedOrBuilt(ctx.galaxy, ctx.localFactionId) >= STARTER_FLEET_SIZE,
  },
  {
    id: 'build-queue',
    highlight: homePanelOrReopen(PLANET_PANEL_BUILD_QUEUE),
  },
  {
    id: 'let-time-flow',
    highlight: () => TIME_CONTROL_BAR,
    isComplete: (ctx) => builtShipCount(ctx.galaxy, ctx.localFactionId) >= STARTER_FLEET_SIZE,
  },
  {
    id: 'squadron-ready',
    highlight: homePanelOrReopen(PLANET_PANEL_GARRISON),
  },
  {
    id: 'set-pace',
    highlight: () => TIME_CONTROL_BAR,
    isComplete: (ctx) => ctx.timeMultiplier === 1,
  },
  {
    id: 'deploy-fleet',
    highlight: homePanelOrReopen(PLANET_PANEL_DEPLOY),
    isComplete: (ctx) => ownFleets(ctx.galaxy, ctx.localFactionId).length > 0,
  },
  {
    id: 'fleet-selected',
    highlight: (ctx) => {
      const fleet = ownFleets(ctx.galaxy, ctx.localFactionId)[0];
      return fleet ? HUD_FLEET_ROW(fleet.id) : null;
    },
  },
  {
    id: 'sensors',
    highlight: () => MAP_PLANET(DEFENDED_SYSTEM),
  },
  {
    id: 'move-to-neutral',
    highlight: () => MAP_PLANET(NEUTRAL_SYSTEM),
    // Wait until the fleet has actually ARRIVED (not merely set off), so
    // the capture step doesn't appear mid-transit.
    isComplete: (ctx) =>
      ownFleetDockedAt(ctx.galaxy, ctx.localFactionId, NEUTRAL_SYSTEM) ||
      ownerOfSystem(ctx.galaxy, NEUTRAL_SYSTEM) === ctx.localFactionId,
  },
  {
    id: 'route-controls',
    highlight: (ctx) => (ctx.selection?.kind === 'fleet' ? FLEET_PANEL : HUD_FLEETS),
  },
  {
    id: 'capture-neutral',
    highlight: () => HUD_CAPTURE_ROW(NEUTRAL_PLANET),
    isComplete: (ctx) => ownerOfSystem(ctx.galaxy, NEUTRAL_SYSTEM) === ctx.localFactionId,
  },
  {
    id: 'occupation',
    highlight: () => HUD_SYSTEM_ROW(NEUTRAL_PLANET),
  },
  {
    id: 'combat-roles',
    highlight: (ctx) => (ctx.selection?.kind === 'fleet' ? FLEET_PANEL : HUD_FLEETS),
  },
  {
    id: 'attack-defended',
    highlight: () => MAP_PLANET(DEFENDED_SYSTEM),
    isComplete: (ctx) =>
      ctx.galaxy.encounters.some((e) => e.systemId === DEFENDED_SYSTEM) ||
      clearedDefendedSystem(ctx),
  },
  {
    id: 'watch-battle',
    highlight: () => 'battles-list-panel',
  },
  {
    id: 'win-picket',
    highlight: () => MAP_PLANET(DEFENDED_SYSTEM),
    isComplete: clearedDefendedSystem,
  },
  {
    id: 'repair-ships',
    highlight: () => HUD_FLEETS,
  },
  {
    id: 'defense-wall',
    highlight: () => HUD_CAPTURE_ROW(DEFENDED_PLANET),
  },
  {
    id: 'take-defended',
    highlight: () => MAP_PLANET(DEFENDED_SYSTEM),
    isComplete: (ctx) => ownerOfSystem(ctx.galaxy, DEFENDED_SYSTEM) === ctx.localFactionId,
  },
  {
    id: 'merge-fleets',
    highlight: (ctx) =>
      isMultiFleetSelection(ctx.selection) ? FLEET_PANEL_MULTI_MERGE : HUD_FLEETS,
    isComplete: (ctx) =>
      ownerOfSystem(ctx.galaxy, DEFENDED_SYSTEM) === ctx.localFactionId &&
      (ownFleetCount(ctx.galaxy, ctx.localFactionId) === 1 ||
        ownFleets(ctx.galaxy, ctx.localFactionId).filter(
          (f) => f.location.kind === 'docked' && f.location.systemId === DEFENDED_SYSTEM,
        ).length === 1),
  },
  {
    id: 'planet-upgrades',
    highlight: (ctx) =>
      ctx.selection?.kind === 'planet' ? 'planet-panel-upgrades' : HUD_SYSTEM_ROW(HOME_PLANET),
  },
  {
    id: 'support-upgrades',
    highlight: (ctx) =>
      ctx.selection?.kind === 'planet' ? 'planet-panel-upgrades' : HUD_SYSTEM_ROW(HOME_PLANET),
  },
  {
    id: 'fleet-actions',
    highlight: (ctx) => (ctx.selection?.kind === 'fleet' ? FLEET_PANEL : HUD_FLEETS),
  },
  {
    id: 'save-and-shortcuts',
    highlight: () => TIME_CONTROL_BAR,
  },
  {
    // Final step. Capturing the Marshalate's last world fires
    // `game-victory`, which the standard full-screen GameOverScreen renders
    // ("VICTORY" + Return to lobby) — that screen is the tutorial's ending, so
    // there is no separate coach "victory" step. When this step completes the
    // coach card simply hides and the Victory screen takes over.
    id: 'capture-home',
    highlight: () => MAP_PLANET(ENEMY_HOME_SYSTEM),
    isComplete: (ctx) =>
      ownerOfSystem(ctx.galaxy, ENEMY_HOME_SYSTEM) === ctx.localFactionId || ctx.recent.victory,
  },
];

// The lessons name worlds and ships. Read the names from the map and the ship
// list, so a lesson always says what the player sees.
const { planets } = seedTutorial(0, 'charter', 'marshalate');
const worldName = (systemId: string): string =>
  planets.find((p) => p.systemId === systemId)?.name ?? systemId;

const STEP_TEXTS = tutorialStepTexts({
  home: worldName(HOME_SYSTEM),
  neutral: worldName(NEUTRAL_SYSTEM),
  defended: worldName(DEFENDED_SYSTEM),
  enemyHome: worldName(ENEMY_HOME_SYSTEM),
  frigate: shipClassShortName('frigate', 'charter'),
  cruiser: shipClassShortName('cruiser', 'charter'),
  destroyer: shipClassShortName('destroyer', 'charter'),
});

let chapter = '';
export const TUTORIAL_STEPS: readonly TutorialStep[] = WALKTHROUGH.map((step) => {
  const text: TutorialStepText = STEP_TEXTS[step.id];
  chapter = text.chapter ?? chapter;
  return { ...step, ...text, chapter };
});
