import { ArrowLeft, X } from "lucide-react";

import { evaluateDiploProposalAcceptance } from "../engine/conflict";
import { getTradeOffer, quoteTradeDeal, RESOURCE_LABEL, type TradeOffer } from "../engine/trade";
import type { GameCommand, GameState, NationId, ResourceKey } from "../engine/types";

/** Rows that fit where the tariff section sits, so the panel never needs to scroll. */
const MAX_ROWS = 4;

const OTHER_LABELS: Readonly<Record<ResourceKey, string>> = {
  ENG: "minerals or chips",
  MIN: "oil or chips",
  CHIP: "oil or minerals",
};

export interface TradeDeskProps {
  readonly state: GameState;
  readonly resource: ResourceKey;
  readonly onClose: () => void;
  readonly onCommand: (command: GameCommand) => void;
  readonly onInspectNation?: (nationId: NationId) => void;
}

interface DeskRow {
  readonly peerId: NationId;
  readonly signed: boolean;
  readonly gives: TradeOffer;
  readonly gets: TradeOffer;
}

function amount(offer: TradeOffer): string {
  return `${offer.amount.toFixed(1)} ${RESOURCE_LABEL[offer.resource]}`;
}

function listDeals(state: GameState, resource: ResourceKey): DeskRow[] {
  const player = state.nations[state.playerNationId];
  const signed: DeskRow[] = [];
  for (const [peerId, edge] of Object.entries(player.relations)) {
    const deal = edge.tradeDeal;
    if (!deal || (deal.gives !== resource && deal.gets !== resource)) continue;
    signed.push({
      peerId,
      signed: true,
      gives: { resource: deal.gives, amount: deal.givesAmount },
      gets: { resource: deal.gets, amount: deal.getsAmount },
    });
  }
  return signed.sort((a, b) => b.gets.amount + b.gives.amount - a.gets.amount - a.gives.amount);
}

function listSellers(state: GameState, resource: ResourceKey): DeskRow[] {
  const playerId = state.playerNationId;
  const sellers: DeskRow[] = [];
  for (const peer of Object.values(state.nations)) {
    if (!peer.alive || peer.id === playerId) continue;
    if (state.nations[playerId].relations[peer.id]?.tradeDeal) continue;
    const quote = quoteTradeDeal(state, playerId, peer.id, resource);
    if (!quote.ok) continue;
    if (!evaluateDiploProposalAcceptance(state, playerId, peer.id, "TRADE_PACT", resource).accept) continue;
    sellers.push({ peerId: peer.id, signed: false, gives: quote.gives, gets: quote.gets });
  }
  return sellers.sort((a, b) => b.gets.amount - a.gets.amount);
}

/** Where one resource's daily income comes from, the deals that move it, and who would sell more. */
export function TradeDesk({ state, resource, onClose, onCommand, onInspectNation }: TradeDeskProps) {
  const player = state.nations[state.playerNationId];
  const label = RESOURCE_LABEL[resource];
  const flow = player.resourceFlow?.[resource];
  const deals = listDeals(state, resource);
  const canPay = getTradeOffer(player, resource) !== null;
  const sellers = canPay ? listSellers(state, resource) : [];
  const shownDeals = deals.slice(0, sellers.length > 0 ? MAX_ROWS - 1 : MAX_ROWS);
  const rows = [...shownDeals, ...sellers.slice(0, MAX_ROWS - shownDeals.length)];

  const emptyNote = canPay
    ? `No willing seller of ${label} right now.`
    : `No spare ${OTHER_LABELS[resource]} to pay with.`;

  return (
    <div className="heg-section" role="region" aria-label={`${label} trade`}>
      <div className="heg-subhead-row heg-subhead-top">
        <button type="button" className="heg-back-pill" onClick={onClose}>
          <ArrowLeft size={12} aria-hidden="true" />
          <span>{label}</span>
        </button>
        {flow && (
          <span className="heg-mini-note">
            Home {flow.home.toFixed(0)} · Deals {flow.dealsIn - flow.dealsOut >= 0 ? "+" : "−"}
            {Math.abs(flow.dealsIn - flow.dealsOut).toFixed(0)} · Market {flow.market.toFixed(0)} · Use{" "}
            {player.resourceDemand[resource].toFixed(0)} (army {flow.army.toFixed(0)})
          </span>
        )}
      </div>
      <ul className="heg-trade-list">
        {rows.map((row) => {
          const name = state.nations[row.peerId]?.name ?? row.peerId;
          return (
            <li key={row.peerId} className="heg-trade-row" data-signed={row.signed || undefined}>
              <button
                type="button"
                className="heg-trade-name"
                onClick={() => onInspectNation?.(row.peerId)}
              >
                {name}
              </button>
              <span className="heg-trade-terms">
                {row.gets.amount > 0 && <span data-tone="teal">+{amount(row.gets)}</span>}
                {row.gives.amount > 0 && <span data-tone="amber">−{amount(row.gives)}</span>}
              </span>
              <button
                type="button"
                className="heg-btn heg-btn-compact"
                aria-label={row.signed ? `End trade deal with ${name}` : `Sign trade deal with ${name}`}
                onClick={() =>
                  onCommand({
                    type: "DIPLO_ACTION",
                    targetNationId: row.peerId,
                    action: "SIGN_RESOURCE_PACT",
                    resource,
                  })
                }
              >
                {row.signed ? <X size={12} aria-hidden="true" /> : "Sign"}
              </button>
            </li>
          );
        })}
        {rows.length < MAX_ROWS && sellers.length === 0 && (
          <li className="heg-trade-empty">{emptyNote}</li>
        )}
      </ul>
    </div>
  );
}
