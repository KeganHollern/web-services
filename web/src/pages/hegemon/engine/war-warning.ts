import { checkEscalateToTotalWar } from "./conflict";
import { listNationsJoiningTarget } from "./diplomacy";
import { findWarTargetOfOption } from "./events";
import type { GameCommand, GameState, NationId } from "./types";

/** An order that would bring more enemies than the one it names. */
export interface WarWarning {
  readonly command: GameCommand;
  readonly targetId: NationId;
  /** Everyone who would join the target, the largest economies first */
  readonly joiningIds: readonly NationId[];
}

/** The nation that the player's `command` would declare full war on, or null. */
function findWarTarget(state: GameState, command: GameCommand): NationId | null {
  if (command.type === "DIPLO_ACTION" && command.action === "DECLARE_WAR") {
    const isPossible = checkEscalateToTotalWar(state, state.playerNationId, command.targetNationId).ok;
    return isPossible ? command.targetNationId : null;
  }
  if (command.type === "RESOLVE_EVENT") {
    const popup = state.activeEvents.find((event) => event.uid === command.eventUid);
    return popup ? findWarTargetOfOption(state, popup, command.optionId) : null;
  }
  return null;
}

/** What the player should know before giving `command`, or null when it brings no enemies they did not pick. */
export function findWarWarning(state: GameState, command: GameCommand): WarWarning | null {
  const targetId = findWarTarget(state, command);
  if (!targetId) return null;
  const joiningIds = listNationsJoiningTarget(state, state.playerNationId, targetId);
  if (joiningIds.length === 0) return null;
  joiningIds.sort((a, b) => state.nations[b].gdpB - state.nations[a].gdpB);
  return { command, targetId, joiningIds };
}
