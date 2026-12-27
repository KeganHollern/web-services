import type { Accessor, JSX } from 'solid-js';
import html from 'solid-js/html';
import { PLANET_UPGRADES, modifierEffect, planetUpgradeCost } from '@core/balance';
import type { FactionId, GalaxyState, Planet, PlanetModifierId } from '@core/types';
import { planetUpgradeBlock } from '@galaxy/reducers/upgradePlanet';
import type { GalaxyLocalCommand } from '@input/galaxyHandlers';
import { audioBus } from '@audio/bus';

type Props = {
  readonly galaxy: Accessor<GalaxyState>;
  readonly planet: Accessor<Planet | null>;
  readonly factionId: FactionId;
  readonly submit: (command: GalaxyLocalCommand) => void;
};

export function PlanetUpgrades(props: Props): JSX.Element {
  const block = (id: PlanetModifierId) => {
    const planet = props.planet();
    return planet === null
      ? 'planet-not-found'
      : planetUpgradeBlock(props.galaxy(), props.factionId, planet.id, id);
  };
  const reason = (id: PlanetModifierId): string => {
    switch (block(id)) {
      case 'already-installed':
        return 'Installed permanently on this world';
      case 'maximum-defense':
        return 'Maximum defense rating already reached';
      case 'system-contested':
        return 'Not while this world is contested';
      case 'insufficient-credits':
        return `Requires ${planetUpgradeCost(id)} credits`;
      case 'not-owner':
        return 'You don’t hold this world';
      case 'planet-not-found':
        return 'Select a world to upgrade';
      case 'invalid-payload':
        return 'Unavailable upgrade';
      case null:
        return `Install ${modifierEffect(id).label} for ${planetUpgradeCost(id)} credits`;
    }
  };
  return html`
    <details
      data-testid="planet-panel-upgrades"
      style="margin-top: 14px; border-top: 1px solid rgba(160,190,230,.18); padding-top: 10px;"
    >
      <summary
        style="cursor: pointer; color: #b9d9f7; font-size: 12px; font-weight: 700; padding: 4px 0;"
      >
        World upgrades
      </summary>
      <p style="font-size: 11px; color: #a0b3c9; line-height: 1.5; margin: 7px 0;">
        Permanent improvements. One of each per world; retained when captured. Production bonuses
        apply to new orders.
      </p>
      <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px;">
        ${PLANET_UPGRADES.map(
          (id) => html`
            <button
              type="button"
              data-testid=${`planet-panel-upgrade-${id}`}
              disabled=${() => block(id) !== null}
              title=${() => reason(id)}
              style=${() =>
                `display: flex; flex-direction: column; gap: 4px; text-align: left; padding: 9px; border-radius: 6px; border: 1px solid ${block(id) === null ? '#5783a9' : '#344253'}; background: ${block(id) === 'already-installed' ? '#18312d' : '#162332'}; color: ${block(id) === null ? '#e1efff' : '#9dabbc'}; font: inherit; font-size: 11px; cursor: ${block(id) === null ? 'pointer' : 'default'};`}
              onClick=${() => {
                const planet = props.planet();
                if (planet === null || block(id) !== null) return;
                props.submit({
                  scope: { kind: 'galaxy' },
                  type: 'upgrade-planet',
                  payload: { planetId: planet.id, modifierId: id },
                });
                audioBus.emit('ui.button', {});
              }}
            >
              <strong>${modifierEffect(id).label}</strong>
              <span style="font-size: 10px; line-height: 1.4;">${modifierEffect(id).blurb}</span>
              <span style="color: #d9c18e;"
                >${() =>
                  block(id) === 'already-installed'
                    ? '✓ Installed'
                    : block(id) === 'maximum-defense'
                      ? 'Maximum defense'
                      : `${planetUpgradeCost(id)} credits`}</span
              >
            </button>
          `,
        )}
      </div>
    </details>
  `;
}
