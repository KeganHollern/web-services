import type { JSX } from 'solid-js';
import html from 'solid-js/html';
import { SHIPS, type Ship } from '@content/ships';
import type { FactionId, ShipClassId } from '@core/types';
import { shipOf } from './shipNaming';
import { sideColor } from './sideText';

/** The drawing of a side's ship. Without a known faction it is the Charter's. */
export function shipOutline(shipClass: ShipClassId, factionId?: FactionId | null): Ship['outline'] {
  return (shipOf(shipClass, factionId) ?? SHIPS.charter[shipClass]).outline;
}

/**
 * The outline of a side's ship, in the color of the side. The shape tells the
 * class; a color per class would look like the other side's. Adjacent ship names
 * carry the accessible label.
 */
export function shipSilhouette(shipClass: ShipClassId, factionId?: FactionId | null): JSX.Element {
  const outline = shipOutline(shipClass, factionId);
  return html`
    <svg
      class="ship-silhouette"
      data-ship-class=${shipClass}
      width="22"
      height="22"
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      style=${`display: inline-block; vertical-align: middle; flex-shrink: 0; color: ${sideColor(factionId ?? 'charter')};`}
    >
      <path
        d=${outline.hull}
        fill="currentColor"
        fill-opacity="0.22"
        stroke="currentColor"
        stroke-width="1.4"
      ></path>
      <path d=${outline.lines} fill="none" stroke="currentColor" stroke-width="1.2"></path>
    </svg>
  ` as unknown as JSX.Element;
}
