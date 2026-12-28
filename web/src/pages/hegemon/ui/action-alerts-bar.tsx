import {
  AlertTriangle,
  Cpu,
  Crosshair,
  Droplet,
  Factory,
  Flame,
  Radiation,
  ShieldAlert,
  Users,
} from "lucide-react";
import { useMemo } from "react";

import { TECH_CATALOG } from "../data/scenario-2024";
import {
  areAtFullWar,
  areHostileOrAtWar,
  canActorLaunchNuclear,
  hasNuclearArsenal,
} from "../engine/conflict";
import { checkCallAllyToWar } from "../engine/diplomacy";
import { computeEffectiveFactoryIC } from "../engine/economy";
import { fastTangentKm } from "../engine/geo";
import type { CommandTabId } from "./command-sidebar";
import type { GameState, GeoPoint, NationId, UnitId } from "../engine/types";

export interface ActionAlertsBarProps {
  readonly state: GameState;
  readonly onOpenTab: (tab: CommandTabId) => void;
  readonly onFocusGeo: (pos: GeoPoint, zoom?: number) => void;
  readonly onSelectUnits: (unitIds: UnitId[], focusPos?: GeoPoint) => void;
  readonly onInspectNation?: (nationId: NationId) => void;
}

interface ActionAlertItem {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly tone: "urgent" | "warn";
  readonly icon:
    | "research"
    | "factory"
    | "siege"
    | "idle"
    | "resistance"
    | "economy"
    | "oil"
    | "manpower"
    | "nuke";
  readonly onAct: () => void;
}

function renderAlertIcon(kind: ActionAlertItem["icon"]) {
  switch (kind) {
    case "research":
      return <Cpu size={14} aria-hidden="true" />;
    case "factory":
      return <Factory size={14} aria-hidden="true" />;
    case "siege":
      return <ShieldAlert size={14} aria-hidden="true" />;
    case "idle":
      return <Crosshair size={14} aria-hidden="true" />;
    case "resistance":
      return <Flame size={14} aria-hidden="true" />;
    case "economy":
      return <AlertTriangle size={14} aria-hidden="true" />;
    case "oil":
      return <Droplet size={14} aria-hidden="true" />;
    case "manpower":
      return <Users size={14} aria-hidden="true" />;
    case "nuke":
      return <Radiation size={14} aria-hidden="true" />;
  }
}

/**
 * HOI4-style top-of-map actionable notification badges.
 * Only displays items that need immediate player action; clicking jumps directly to the fix.
 */
export function ActionAlertsBar({
  state,
  onOpenTab,
  onFocusGeo,
  onSelectUnits,
  onInspectNation,
}: ActionAlertsBarProps) {
  const player = state.nations[state.playerNationId];

  const alerts = useMemo<ActionAlertItem[]>(() => {
    if (!player || !player.alive) return [];
    const items: ActionAlertItem[] = [];

    // Check active wars & border/naval hostilities
    const warEnemyIds = new Set<string>();
    const conflictEnemyIds = new Set<string>();
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === player.id) continue;
      if (areAtFullWar(state, player.id, other.id)) {
        warEnemyIds.add(other.id);
        conflictEnemyIds.add(other.id);
      } else if (areHostileOrAtWar(state, player.id, other.id)) {
        conflictEnemyIds.add(other.id);
      }
    }
    const isAtWar = warEnemyIds.size > 0;
    const isInConflict = conflictEnemyIds.size > 0;

    // 1. URGENT: Homeland city under active siege
    const besiegedCity = Object.values(state.cities).find(
      (c) => c.controllerId === player.id && c.siegeProgress > 0.02,
    );
    if (besiegedCity) {
      items.push({
        id: "siege",
        label: `${besiegedCity.name} Besieged`,
        title: `${besiegedCity.name} is under enemy attack — click to locate`,
        tone: "urgent",
        icon: "siege",
        onAct: () => onFocusGeo(besiegedCity.pos, 4.8),
      });
    }

    // 2. URGENT: DEFCON 1 nuclear authorization available
    if (
      hasNuclearArsenal(player) &&
      !player.nuclearAuthorized &&
      canActorLaunchNuclear(state, player.id).ok
    ) {
      items.push({
        id: "defcon1",
        label: "DEFCON 1",
        title: "Nuclear release authorization available in Strategic command",
        tone: "urgent",
        icon: "nuke",
        onAct: () => onOpenTab("STATE"),
      });
    }

    // 2b. ACTIONABLE: Uncalled Allies ready to join active war!
    if (isAtWar) {
      let firstWarEnemyWithAllies: NationId | null = null;
      const callableAllySet = new Set<NationId>();
      for (const other of Object.values(state.nations)) {
        if (!other.alive || other.id === player.id) continue;
        for (const enemyId of warEnemyIds) {
          if (checkCallAllyToWar(state, player.id, other.id, enemyId).ok) {
            callableAllySet.add(other.id);
            if (!firstWarEnemyWithAllies) firstWarEnemyWithAllies = enemyId;
          }
        }
      }
      if (callableAllySet.size > 0 && firstWarEnemyWithAllies) {
        const targetWarEnemy = firstWarEnemyWithAllies;
        items.push({
          id: "call-allies",
          label: `Call Allies (${callableAllySet.size})`,
          title: `${callableAllySet.size} allied ${callableAllySet.size === 1 ? "nation" : "nations"} can join your war — click to call to arms`,
          tone: "warn",
          icon: "siege",
          onAct: () => {
            if (onInspectNation) {
              onInspectNation(targetWarEnemy);
            } else {
              onOpenTab("DIPLO");
            }
          },
        });
      }
    }

    // 3. URGENT: Idle unassigned divisions while in active war or hostilities
    if (isInConflict) {
      const enemyCities = Object.values(state.cities).filter((c) =>
        conflictEnemyIds.has(c.controllerId),
      );
      const idleDivisions = Object.values(state.units).filter((u) => {
        if (u.nationId !== player.id || u.hp <= 0) return false;
        if (u.type !== "MECH_ARMOR" && u.type !== "SPEC_OPS") return false;
        if (u.waypoints.length > 0 || u.engagedWithId) return false;
        const nearEnemyCity = enemyCities.some(
          (ec) => fastTangentKm(u.pos.lon, u.pos.lat, ec.pos.lon, ec.pos.lat) < 220,
        );
        return !nearEnemyCity;
      });

      if (idleDivisions.length > 0) {
        const ids = idleDivisions.map((u) => u.id);
        const firstPos = idleDivisions[0].pos;
        items.push({
          id: "idle-divs",
          label: `${idleDivisions.length} Idle ${idleDivisions.length === 1 ? "Division" : "Divisions"}`,
          title: "Unassigned divisions during active conflict — click to select and deploy to front",
          tone: "urgent",
          icon: "idle",
          onAct: () => onSelectUnits(ids, firstPos),
        });
      }
    }

    // 4. ACTIONABLE: Strategic Fuel / Oil Depletion
    if (player.resourceShortage.ENG > 0.15) {
      const pct = Math.round(player.resourceShortage.ENG * 65);
      items.push({
        id: "oil-shortage",
        label: "Out of Oil",
        title: `Oil stockpile depleted — Tanks, Ships & Jets -${pct}% speed. Build Oil Hubs or sign Trade Pact`,
        tone: player.resourceShortage.ENG >= 0.45 ? "urgent" : "warn",
        icon: "oil",
        onAct: () => onOpenTab("ECON"),
      });
    }

    // 4b. ACTIONABLE: Strategic Mineral Depletion
    if (player.resourceShortage.MIN > 0.15) {
      const pct = Math.round(player.resourceShortage.MIN * 60);
      items.push({
        id: "min-shortage",
        label: "Out of Minerals",
        title: `Mineral stockpile depleted — Construction -${pct}% speed. Sign Mineral Trade Pact or lower tariffs`,
        tone: player.resourceShortage.MIN >= 0.45 ? "urgent" : "warn",
        icon: "factory",
        onAct: () => onOpenTab("ECON"),
      });
    }

    // 5. ACTIONABLE: Strategic Chip Depletion
    if (player.resourceShortage.CHIP > 0.15) {
      const pct = Math.round(player.resourceShortage.CHIP * 60);
      items.push({
        id: "chip-shortage",
        label: "Out of Chips",
        title: `Chip stockpile depleted — Research & reloads -${pct}% speed. Build Chip Fabs or sign Trade Pact`,
        tone: player.resourceShortage.CHIP >= 0.45 ? "urgent" : "warn",
        icon: "research",
        onAct: () => onOpenTab("ECON"),
      });
    }

    // 6. ACTIONABLE: Low Manpower Reserve
    if (player.manpowerPoolK < 15) {
      items.push({
        id: "low-troops",
        label: "Low Manpower",
        title: `Only ${Math.round(player.manpowerPoolK)}k reserve manpower — raise Mobilization Posture in Military`,
        tone: player.manpowerPoolK < 6 ? "urgent" : "warn",
        icon: "manpower",
        onAct: () => onOpenTab("FORCES"),
      });
    }

    // 7. ACTIONABLE: No active technology research
    const hasAvailableTech = TECH_CATALOG.some((t) => !player.researchedTechs.includes(t.id));
    if (!player.activeResearch && hasAvailableTech) {
      items.push({
        id: "research",
        label: "No Research",
        title: "Research slot is empty — click to pick a technology",
        tone: "warn",
        icon: "research",
        onAct: () => onOpenTab("TECH"),
      });
    }

    // 8. ACTIONABLE: Empty military production queue
    if (player.productionQueue.length === 0 && computeEffectiveFactoryIC(player) > 0.4) {
      items.push({
        id: "factory",
        label: "Idle Factories",
        title: "No units queued — click to build forces",
        tone: "warn",
        icon: "factory",
        onAct: () => onOpenTab("FORCES"),
      });
    }

    // 9. ACTIONABLE: Low Stability & Low Funds
    if (player.stability < 38) {
      items.push({
        id: "stability",
        label: `Low Stability (${Math.round(player.stability)}%)`,
        title: "National stability is dangerously low — click to adjust taxes or social spending",
        tone: "urgent",
        icon: "economy",
        onAct: () => onOpenTab("ECON"),
      });
    }
    if (player.treasuryB < 15 && player.dailySurplusB < -0.3) {
      items.push({
        id: "deficit",
        label: "Low Funds",
        title: "Treasury is nearly depleted while running a deficit — issue War Bonds or balance budget",
        tone: "warn",
        icon: "economy",
        onAct: () => onOpenTab("ECON"),
      });
    }

    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    onFocusGeo,
    onOpenTab,
    onSelectUnits,
    player,
    player?.activeResearch,
    player?.defcon,
    player?.nuclearAuthorized,
    player?.productionQueue.length,
    state.defcon,
    state.tick,
  ]);

  if (alerts.length === 0) return null;

  return (
    <div className="heg-alerts-bar" role="group" aria-label="Actionable alerts">
      {alerts.map((alert) => (
        <button
          key={alert.id}
          type="button"
          className="heg-alert-tab"
          data-tone={alert.tone}
          title={alert.title}
          onClick={alert.onAct}
        >
          {renderAlertIcon(alert.icon)}
          <span>{alert.label}</span>
        </button>
      ))}
    </div>
  );
}
