import { evaluateDiploProposalAcceptance } from "./conflict";
import { getTradeOffer, quoteTradeDeal } from "./trade";
import type { GameCommand, GameState, NationId, NationState, ResourceKey } from "./types";

const RESOURCE_KEYS: readonly ResourceKey[] = ["ENG", "MIN", "CHIP"];
/** An AI starts looking for a deal once its stockpile covers fewer days than this. */
const SEEK_BUFFER_DAYS = 45;
/** It takes its own goods back once the stockpile covers fewer days than this. */
const RECLAIM_BUFFER_DAYS = 20;

function daysOfStock(nation: NationState, key: ResourceKey): number {
  const drain = -nation.resourceNet[key];
  return drain <= 0 ? Infinity : nation.stockpile[key] / drain;
}

function toggleDeal(targetNationId: NationId, resource?: ResourceKey): GameCommand {
  return { type: "DIPLO_ACTION", targetNationId, action: "SIGN_RESOURCE_PACT", resource };
}

/** The deal to end when a country is running out of something it is still sending abroad. */
function findDealToReclaim(state: GameState, nation: NationState): NationId | null {
  let bestPeer: NationId | null = null;
  let bestAmount = 0;
  for (const [peerId, edge] of Object.entries(nation.relations)) {
    const deal = edge.tradeDeal;
    if (!deal || deal.givesAmount <= bestAmount || !state.nations[peerId]?.alive) continue;
    if (daysOfStock(nation, deal.gives) >= RECLAIM_BUFFER_DAYS) continue;
    bestPeer = peerId;
    bestAmount = deal.givesAmount;
  }
  return bestPeer;
}

/** The willing partner that would send the most of what this country is running out of. */
function findSeller(state: GameState, nation: NationState, needed: ResourceKey): NationId | null {
  let bestPeer: NationId | null = null;
  let bestAmount = 0;
  for (const peer of Object.values(state.nations)) {
    if (!peer.alive || peer.id === nation.id) continue;
    const edge = nation.relations[peer.id];
    if (edge?.tradeDeal || (edge?.cooldownUntilTick ?? 0) > state.tick) continue;
    if (peer.id === state.playerNationId) {
      const asked = nation.flags[`pact_prop_to_${peer.id}`];
      if (asked?.value && (asked.expiresOnDay === undefined || state.day < asked.expiresOnDay)) continue;
    }
    const quote = quoteTradeDeal(state, nation.id, peer.id, needed);
    if (!quote.ok || quote.gets.amount <= bestAmount) continue;
    if (!evaluateDiploProposalAcceptance(state, nation.id, peer.id, "TRADE_PACT", needed).accept) continue;
    bestPeer = peer.id;
    bestAmount = quote.gets.amount;
  }
  return bestPeer;
}

/** One trade decision: take back goods the country now needs, or sign for what it is short of. */
export function evaluateTradeDeals(state: GameState, nation: NationState): GameCommand | null {
  const reclaimFrom = findDealToReclaim(state, nation);
  if (reclaimFrom) return toggleDeal(reclaimFrom);

  if (!getTradeOffer(nation)) return null;
  let needed: ResourceKey | null = null;
  let fewestDays = SEEK_BUFFER_DAYS;
  for (const key of RESOURCE_KEYS) {
    const days = daysOfStock(nation, key);
    if (days < fewestDays) {
      fewestDays = days;
      needed = key;
    }
  }
  if (!needed) return null;
  const seller = findSeller(state, nation, needed);
  return seller ? toggleDeal(seller, needed) : null;
}
