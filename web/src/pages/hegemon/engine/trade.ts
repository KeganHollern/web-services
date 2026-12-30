import type { GameState, NationId, NationState, ResourceKey, TradeDeal } from "./types";

const RESOURCE_KEYS: readonly ResourceKey[] = ["ENG", "MIN", "CHIP"];

/** A country offers at most this share of its spare income, so signing never takes it to zero. */
const OFFER_SHARE = 0.5;
/** Smallest daily amount worth a deal. */
export const MIN_DEAL_AMOUNT = 0.5;

/** Days before a country may send the player another trade offer. */
export const TRADE_OFFER_GAP_DAYS = 60;
/** The same after the player turned one down. */
export const DECLINED_TRADE_OFFER_GAP_DAYS = 365;

function getOfferFlagKey(playerId: NationId): string {
  return `pact_prop_to_${playerId}`;
}

/** Keeps `sender` from sending the player a trade offer for `days`. The player can still propose one. */
export function holdTradeOffers(state: GameState, sender: NationState, days: number): void {
  sender.flags[getOfferFlagKey(state.playerNationId)] = {
    value: true,
    setOnDay: state.day,
    expiresOnDay: state.day + days,
  };
}

export function mayOfferTradeToPlayer(state: GameState, sender: NationState): boolean {
  const held = sender.flags[getOfferFlagKey(state.playerNationId)];
  return !held?.value || (held.expiresOnDay !== undefined && state.day >= held.expiresOnDay);
}

export const RESOURCE_LABEL: Readonly<Record<ResourceKey, string>> = {
  ENG: "Oil",
  MIN: "Minerals",
  CHIP: "Chips",
};

export interface TradeOffer {
  readonly resource: ResourceKey;
  readonly amount: number;
}

export type TradeQuote =
  | { readonly ok: true; readonly gives: TradeOffer; readonly gets: TradeOffer }
  | { readonly ok: false; readonly reason: string };

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** How much of one resource this country would trade away. */
function getOfferOf(nation: NationState, resource: ResourceKey): TradeOffer | null {
  const amount = Math.floor(nation.resourceNet[resource] * OFFER_SHARE * 10) / 10;
  return amount >= MIN_DEAL_AMOUNT ? { resource, amount } : null;
}

/** The resource with the most spare daily income, leaving out the one this country is buying. */
export function getTradeOffer(nation: NationState, buying?: ResourceKey): TradeOffer | null {
  let best: TradeOffer | null = null;
  for (const key of RESOURCE_KEYS) {
    if (key === buying) continue;
    const offer = getOfferOf(nation, key);
    if (offer && (!best || nation.resourceNet[key] > nation.resourceNet[best.resource])) best = offer;
  }
  return best;
}

/**
 * What a deal signed today would swap. The actor asks for one resource (the target's most plentiful
 * when none is named) and pays with its own most plentiful other one. The richer offer is trimmed until
 * both are worth the same at current world prices.
 */
export function quoteTradeDeal(
  state: GameState,
  actorId: NationId,
  targetId: NationId,
  wanted?: ResourceKey,
): TradeQuote {
  const actor = state.nations[actorId];
  const target = state.nations[targetId];
  if (!actor?.alive || !target?.alive || actorId === targetId) return { ok: false, reason: "Invalid" };

  const theirs = wanted ? getOfferOf(target, wanted) : getTradeOffer(target);
  if (!theirs) return { ok: false, reason: wanted ? "None To Spare" : "They Have No Surplus" };
  const ours = getTradeOffer(actor, theirs.resource);
  if (!ours) return { ok: false, reason: "You Have No Surplus" };

  const ourPrice = Math.max(1, state.spotPrices[ours.resource]);
  const theirPrice = Math.max(1, state.spotPrices[theirs.resource]);
  const value = Math.min(ours.amount * ourPrice, theirs.amount * theirPrice);
  const gives = round1(value / ourPrice);
  const gets = round1(value / theirPrice);
  if (gives < MIN_DEAL_AMOUNT || gets < MIN_DEAL_AMOUNT) return { ok: false, reason: "Too Little To Swap" };

  return {
    ok: true,
    gives: { resource: ours.resource, amount: Math.min(gives, ours.amount) },
    gets: { resource: theirs.resource, amount: Math.min(gets, theirs.amount) },
  };
}

export function getTradeDeal(state: GameState, aId: NationId, bId: NationId): TradeDeal | undefined {
  return state.nations[aId]?.relations[bId]?.tradeDeal;
}

function shiftIncome(nation: NationState, key: ResourceKey, delta: number): void {
  nation.resourceSupply[key] = Math.round((nation.resourceSupply[key] + delta) * 100) / 100;
  nation.resourceNet[key] = Math.round((nation.resourceNet[key] + delta) * 100) / 100;
}

/** Writes both halves of a deal. Both relations must already exist. */
function writeTradeDeal(
  state: GameState,
  aId: NationId,
  bId: NationId,
  aGives: TradeOffer,
  bGives: TradeOffer,
): void {
  const a = state.nations[aId];
  const b = state.nations[bId];
  const edgeA = a?.relations[bId];
  const edgeB = b?.relations[aId];
  if (!a || !b || !edgeA || !edgeB) return;
  breakTradeDeal(state, aId, bId);
  edgeA.tradeDeal = {
    gives: aGives.resource,
    givesAmount: aGives.amount,
    gets: bGives.resource,
    getsAmount: bGives.amount,
    signedDay: state.day,
  };
  edgeB.tradeDeal = {
    gives: bGives.resource,
    givesAmount: bGives.amount,
    gets: aGives.resource,
    getsAmount: aGives.amount,
    signedDay: state.day,
  };
  shiftIncome(a, aGives.resource, -aGives.amount);
  shiftIncome(b, aGives.resource, aGives.amount);
  shiftIncome(b, bGives.resource, -bGives.amount);
  shiftIncome(a, bGives.resource, bGives.amount);
}

/**
 * Signs a swap between two countries: today's quote, or the exact terms of an earlier offer.
 * Returns the actor's half, or null if there is nothing to sign.
 */
export function signTradeDeal(
  state: GameState,
  actorId: NationId,
  targetId: NationId,
  terms: TradeQuote = quoteTradeDeal(state, actorId, targetId),
): TradeDeal | null {
  if (!terms.ok) return null;
  writeTradeDeal(state, actorId, targetId, terms.gives, terms.gets);
  return getTradeDeal(state, actorId, targetId) ?? null;
}

/**
 * A deal imposed by force: the payer sends its most plentiful resource and gets nothing back.
 * Returns what is sent, or null when the payer has nothing to spare.
 */
export function imposeTribute(state: GameState, takerId: NationId, payerId: NationId): TradeOffer | null {
  breakTradeDeal(state, takerId, payerId);
  const payer = state.nations[payerId];
  const offer = payer ? getTradeOffer(payer) : null;
  if (!offer) return null;
  writeTradeDeal(state, takerId, payerId, { resource: offer.resource, amount: 0 }, offer);
  return offer;
}

/** Ends a deal from either side and hands both countries their own income back. */
export function breakTradeDeal(state: GameState, aId: NationId, bId: NationId): TradeDeal | null {
  const a = state.nations[aId];
  const b = state.nations[bId];
  const edgeA = a?.relations[bId];
  const edgeB = b?.relations[aId];
  const deal = edgeA?.tradeDeal;
  if (edgeA) delete edgeA.tradeDeal;
  if (edgeB) delete edgeB.tradeDeal;
  if (!deal || !a || !b) return null;
  shiftIncome(a, deal.gives, deal.givesAmount);
  shiftIncome(b, deal.gives, -deal.givesAmount);
  shiftIncome(b, deal.gets, deal.getsAmount);
  shiftIncome(a, deal.gets, -deal.getsAmount);
  return deal;
}

/** Ends deals that can no longer run: a dead partner, open conflict or sanctions. */
export function pruneTradeDeals(state: GameState): void {
  for (const nation of Object.values(state.nations)) {
    for (const [peerId, edge] of Object.entries(nation.relations)) {
      if (!edge.tradeDeal) continue;
      const peer = state.nations[peerId];
      const peerStance = peer?.relations[nation.id]?.stance;
      const blocked = [edge.stance, peerStance].some(
        (st) => st === "DECLARED_WAR" || st === "PROXY_HOSTILITY" || st === "SANCTIONED_EMBARGOED",
      );
      if (blocked || !nation.alive || !peer?.alive) breakTradeDeal(state, nation.id, peerId);
    }
  }
}

export interface TradeFlows {
  readonly dealsIn: Record<ResourceKey, number>;
  readonly dealsOut: Record<ResourceKey, number>;
}

/**
 * Totals every signed deal for the day. A country that no longer produces what it promised sends only
 * what it has, shared evenly across its partners, so no income appears from nowhere.
 */
export function computeTradeFlows(state: GameState): Record<NationId, TradeFlows> {
  const flows: Record<NationId, TradeFlows> = {};
  for (const id of Object.keys(state.nations)) {
    flows[id] = { dealsIn: { ENG: 0, MIN: 0, CHIP: 0 }, dealsOut: { ENG: 0, MIN: 0, CHIP: 0 } };
  }

  for (const giver of Object.values(state.nations)) {
    if (!giver.alive) continue;
    const promised: Record<ResourceKey, number> = { ENG: 0, MIN: 0, CHIP: 0 };
    const active: Array<readonly [NationId, TradeDeal]> = [];
    for (const [peerId, edge] of Object.entries(giver.relations)) {
      const deal = edge.tradeDeal;
      if (!deal || deal.givesAmount <= 0 || !state.nations[peerId]?.alive) continue;
      promised[deal.gives] += deal.givesAmount;
      active.push([peerId, deal]);
    }
    for (const [peerId, deal] of active) {
      const produced = Math.max(0, giver.resourceSupply[deal.gives]);
      const sent = deal.givesAmount * Math.min(1, produced / Math.max(0.01, promised[deal.gives]));
      flows[giver.id].dealsOut[deal.gives] += sent;
      flows[peerId].dealsIn[deal.gives] += sent;
    }
  }
  return flows;
}

/** The same deal seen from the other side of the table. */
export function flipQuote(quote: TradeQuote): TradeQuote {
  return quote.ok ? { ok: true, gives: quote.gets, gets: quote.gives } : quote;
}

export function describeOffer(offer: TradeOffer): string {
  return `${offer.amount.toFixed(1)} ${RESOURCE_LABEL[offer.resource]}`;
}

export function describeTradeDeal(deal: TradeDeal): string {
  const gives = describeOffer({ resource: deal.gives, amount: deal.givesAmount });
  const gets = describeOffer({ resource: deal.gets, amount: deal.getsAmount });
  if (deal.givesAmount <= 0) return `Get ${gets}/d`;
  if (deal.getsAmount <= 0) return `Give ${gives}/d`;
  return `Give ${gives} · Get ${gets}/d`;
}
