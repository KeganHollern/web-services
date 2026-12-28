import type { MapMode } from "../engine/types";

/** Names the colours of the two map modes that need it. */
export function MapLegend({ mapMode }: { readonly mapMode: MapMode }) {
  if (mapMode === "RESISTANCE") {
    return (
      <div className="heg-map-legend" role="note" aria-label="Resistance colours">
        <span>0%</span>
        <span className="heg-legend-ramp" aria-hidden="true" />
        <span>100% Resistance</span>
      </div>
    );
  }
  if (mapMode === "RESOURCES") {
    return (
      <div className="heg-map-legend" role="note" aria-label="Resource icons">
        <span className="heg-legend-key" data-icon="oil">Oil</span>
        <span className="heg-legend-key" data-icon="synthetic">Synthetic Oil</span>
        <span className="heg-legend-key" data-icon="minerals">Minerals</span>
        <span className="heg-legend-key" data-icon="chips">Chips</span>
      </div>
    );
  }
  return null;
}
