import { createMemo, createSignal, For, type JSX } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import type { TacticalShipSample, TacticalSnapshot } from '@battle/telemetry';
import type { TacticalManeuver } from '@battle/tactics';
import type { Vec3 } from '@battle/types';
import { shipClassName, shipClassShortName } from './shipNaming';
import { sideColor, sideText } from './sideText';
import { headerChrome, panelChrome, TEXT_DIM } from './theme';

const MANEUVERS: Record<TacticalManeuver | 'acquiring', string> = {
  acquiring: 'Looking for a target',
  approach: 'Moving into range',
  flank: 'Flanking',
  engage: 'Attacking',
  kite: 'Keeping its distance',
  regroup: 'Falling back',
};
const BUTTON_STYLE =
  'padding: 7px 9px; border: 1px solid #426a83; border-radius: 4px; background: #132839; color: #eaf6ff; cursor: pointer; font: inherit;';

// Test battles can have sides of their own; those show their id.
const shipCount = (n: number): string => (n === 1 ? '1 ship' : `${n} ships`);

/**
 * What to call the ships of one battle: "Witness 2". A ship's id would say more
 * about the program than about the ship. The number is its place among the ships
 * of its class and side, in the order they were first seen, and stays with it when
 * others are lost.
 */
export function createShipLabels(): (ship: TacticalShipSample) => string {
  const labels = new Map<number, string>();
  const counts = new Map<string, number>();
  return (ship) => {
    const known = labels.get(ship.entityId);
    if (known !== undefined) return known;
    const kind = `${ship.factionId}/${ship.shipClass}`;
    const n = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, n);
    const label = `${shipClassShortName(ship.shipClass, ship.factionId)} ${n}`;
    labels.set(ship.entityId, label);
    return label;
  };
}

export type MountedBattleTacticalPanel = {
  update(snapshot: TacticalSnapshot | null, encounterId?: string, title?: string): void;
  dispose(): void;
};

export function mountBattleTacticalPanel(
  root: HTMLElement,
  options: {
    onFocus(position: Readonly<Vec3>): void;
    onOverview?(positions: readonly Readonly<Vec3>[]): void;
  },
): MountedBattleTacticalPanel {
  const [snapshot, setSnapshot] = createSignal<TacticalSnapshot | null>(null);
  const [title, setTitle] = createSignal('Tactical view');
  const [selected, setSelected] = createSignal<number | null>(null);
  let encounter: string | undefined;
  let disposed = false;
  // Kept for every battle, so that looking at the map in between changes no number.
  const labelsByBattle = new Map<string, ReturnType<typeof createShipLabels>>();
  const labelOf = (ship: TacticalShipSample): string => {
    const battle = encounter ?? '';
    const labels = labelsByBattle.get(battle) ?? createShipLabels();
    labelsByBattle.set(battle, labels);
    return labels(ship);
  };

  function View(): JSX.Element {
    const selectedShip = createMemo(
      () => snapshot()?.ships.find((ship) => ship.entityId === selected()) ?? null,
    );
    const shipIds = createMemo(
      () => snapshot()?.ships.map((ship) => ship.entityId) ?? [],
      undefined,
      {
        equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
      },
    );
    const factions = createMemo(() =>
      [...new Set(snapshot()?.ships.map((ship) => ship.factionId) ?? [])].sort(),
    );
    const shipById = (id: number): TacticalShipSample | undefined =>
      snapshot()?.ships.find((ship) => ship.entityId === id);
    return html`<aside
      data-testid="battle-tactical-panel"
      aria-label="Battle tactical overview"
      style=${(): string =>
        [
          `display: ${snapshot() === null ? 'none' : 'block'}`,
          'position: absolute',
          'top: 112px',
          'left: 16px',
          'width: min(300px, calc(100vw - 32px))',
          'box-sizing: border-box',
          'max-height: calc(100vh - 250px)',
          'overflow-y: auto',
          'padding: 14px',
          'font-size: 12px',
          'line-height: 1.55',
          'pointer-events: auto',
          ...panelChrome(),
        ].join('; ')}
      onPointerDown=${(event: PointerEvent): void => event.stopPropagation()}
    >
      <div style=${headerChrome().concat('font-size: 11px; margin-bottom: 6px').join('; ')}>
        ${title}
      </div>
      <div style=${`color: ${TEXT_DIM}; margin-bottom: 12px;`}>Ships fight on their own.</div>
      <${For} each=${factions}
        >${(faction: string): JSX.Element =>
          html` <div style="margin-bottom: 10px;">
            <div style="display: flex; justify-content: space-between; gap: 8px;">
              <strong>${sideText(faction).name}</strong>
              <span
                >${(): string =>
                  shipCount(
                    snapshot()?.ships.filter((ship) => ship.factionId === faction).length ?? 0,
                  )}</span
              >
            </div>
            <progress
              aria-label=${`${sideText(faction).name}: hull strength left`}
              max="100"
              value=${(): number => {
                const ships = snapshot()?.ships.filter((ship) => ship.factionId === faction) ?? [];
                const max = ships.reduce((sum, ship) => sum + ship.maxHp, 0);
                return max === 0
                  ? 0
                  : (100 * ships.reduce((sum, ship) => sum + ship.currentHp, 0)) / max;
              }}
              style=${`width: 100%; height: 6px; accent-color: ${sideColor(faction)};`}
            ></progress>
          </div>` as unknown as JSX.Element}<//
      >
      <label for="battle-inspect-unit" style="display: block; margin: 12px 0 4px;">Ship</label>
      <select
        id="battle-inspect-unit"
        value=${(): string => (selected() === null ? '' : String(selected()))}
        onChange=${(event: Event): void => {
          const value = (event.target as HTMLSelectElement).value;
          setSelected(value === '' ? null : Number(value));
        }}
        style="width: 100%; padding: 7px; background: #132839; color: #eaf6ff; border: 1px solid #426a83; border-radius: 4px; font: inherit;"
      >
        <option value="">Choose a ship</option>
        <${For} each=${shipIds}
          >${(id: number): JSX.Element =>
            html`<option value=${String(id)}>
              ${(): string => {
                const ship = shipById(id);
                return ship ? `${sideText(ship.factionId).name} · ${labelOf(ship)}` : '';
              }}
            </option>` as unknown as JSX.Element}<//
        >
      </select>
      <div style="min-height: 74px; margin: 10px 0;">
        <div>
          ${(): string =>
            selectedShip() === null ? 'No ship selected' : MANEUVERS[selectedShip()!.maneuver]}
        </div>
        <div style=${`color: ${TEXT_DIM};`}>
          ${(): string => {
            const ship = selectedShip();
            return ship
              ? `Hull ${ship.currentHp} / ${ship.maxHp} · ${shipClassName(ship.shipClass, ship.factionId)}`
              : '';
          }}
        </div>
        <div style=${`color: ${TEXT_DIM}; overflow-wrap: anywhere;`}>
          ${(): string => {
            const ship = selectedShip();
            if (ship === null) return '';
            const target = ship.targetEntityId === null ? undefined : shipById(ship.targetEntityId);
            return target === undefined
              ? 'No target'
              : `Target: ${labelOf(target)} · ${Math.round(ship.targetDistance ?? 0)} / ${ship.range} range`;
          }}
        </div>
      </div>
      <div style="display: flex; gap: 8px;">
        <button
          type="button"
          style=${BUTTON_STYLE}
          disabled=${(): boolean => selectedShip() === null}
          onClick=${(): void => {
            const ship = selectedShip();
            if (ship) options.onFocus(ship.position);
          }}
        >
          Show ship
        </button>
        <button
          type="button"
          style=${BUTTON_STYLE}
          onClick=${(): void =>
            options.onOverview?.(snapshot()?.ships.map((ship) => ship.position) ?? [])}
        >
          Overview
        </button>
      </div>
      <div style=${`color: ${TEXT_DIM}; font-size: 10px; margin-top: 12px;`}>
        Arrow keys or drag to move · Scroll to zoom<br />Space to pause
      </div>
    </aside>` as unknown as JSX.Element;
  }
  const unmount = render(View, root);
  return {
    update(next, encounterId, nextTitle): void {
      if (disposed) return;
      if (
        encounter !== encounterId ||
        (selected() !== null && !next?.ships.some((ship) => ship.entityId === selected()))
      )
        setSelected(null);
      encounter = encounterId;
      // In order of id, before the list draws them.
      next?.ships.forEach(labelOf);
      setTitle(nextTitle ?? 'Tactical view');
      setSnapshot(next);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unmount();
    },
  };
}
