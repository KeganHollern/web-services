import { getSiteResistance, isOccupiedSite } from "../engine/occupation";
import type { GameState, GeoPoint, NationId, ResourceKey } from "../engine/types";

const INK = "#0c0b0a";
const CREAM = "#f0e7d6";
const LABEL_FONT = '"Sofia Sans Condensed", sans-serif';

/** Oil amber, minerals pale blue, chips teal: the same colours the legend uses. */
export const RESOURCE_MAP_COLOR: Readonly<Record<ResourceKey, string>> = {
  ENG: "#e0a94f",
  MIN: "#93c5fd",
  CHIP: "#63b3a8",
};

/** Below this zoom, resistance is summed up as one figure per occupied country. */
const SITE_LABEL_ZOOM = 2.6;

type ToScreen = (geo: GeoPoint) => { x: number; y: number; visible: boolean } | null;

const RESISTANCE_STOPS: ReadonlyArray<readonly [number, readonly [number, number, number]]> = [
  [0, [99, 179, 168]],
  [45, [224, 169, 79]],
  [90, [255, 82, 54]],
];

/** Teal when an area has settled, amber when restless, red when it is close to revolt. */
export function resistanceColor(resistance: number, alpha: number): string {
  let [lowAt, low] = RESISTANCE_STOPS[0];
  let [highAt, high] = RESISTANCE_STOPS[RESISTANCE_STOPS.length - 1];
  for (let i = 1; i < RESISTANCE_STOPS.length; i++) {
    if (resistance <= RESISTANCE_STOPS[i][0]) {
      [lowAt, low] = RESISTANCE_STOPS[i - 1];
      [highAt, high] = RESISTANCE_STOPS[i];
      break;
    }
  }
  const t = Math.min(1, Math.max(0, (resistance - lowAt) / (highAt - lowAt || 1)));
  const mix = low.map((from, i) => Math.round(from + (high[i] - from) * t));
  return `rgba(${mix[0]}, ${mix[1]}, ${mix[2]}, ${alpha})`;
}

function drawPlate(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fontPx: number,
  color: string,
): void {
  ctx.font = `700 ${fontPx}px ${LABEL_FONT}`;
  const w = Math.ceil(ctx.measureText(text).width) + 8;
  const h = fontPx + 4;
  ctx.fillStyle = "rgba(12, 11, 10, 0.88)";
  ctx.fillRect(x - w / 2, y - h / 2, w, h);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.strokeRect(x - w / 2, y - h / 2, w, h);
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
}

function traceIcon(ctx: CanvasRenderingContext2D, resource: ResourceKey, x: number, y: number, r: number): void {
  ctx.beginPath();
  if (resource === "ENG") {
    ctx.moveTo(x, y - r * 1.35);
    ctx.bezierCurveTo(x + r * 0.5, y - r * 0.55, x + r, y - r * 0.1, x + r, y + r * 0.3);
    ctx.arc(x, y + r * 0.3, r, 0, Math.PI);
    ctx.bezierCurveTo(x - r, y - r * 0.1, x - r * 0.5, y - r * 0.55, x, y - r * 1.35);
  } else if (resource === "MIN") {
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.15, y);
    ctx.lineTo(x, y + r * 1.15);
    ctx.lineTo(x - r * 1.15, y);
  } else {
    ctx.rect(x - r * 0.9, y - r * 0.9, r * 1.8, r * 1.8);
  }
  ctx.closePath();
}

/** Filled icon for a natural source or a chip fab, hollow for oil made in a city. */
function drawResourceIcon(
  ctx: CanvasRenderingContext2D,
  resource: ResourceKey,
  x: number,
  y: number,
  r: number,
  hollow: boolean,
): void {
  const color = RESOURCE_MAP_COLOR[resource];
  traceIcon(ctx, resource, x, y, r);
  ctx.fillStyle = hollow ? INK : color;
  ctx.fill();
  ctx.lineWidth = hollow ? 1.6 : 1.1;
  ctx.strokeStyle = hollow ? color : INK;
  ctx.stroke();
}

function iconRadius(amount: number, zoom: number): number {
  return Math.min(9, 2.6 + Math.sqrt(amount) * 0.75) * Math.min(1.35, 0.85 + zoom * 0.1);
}

function drawAmount(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  ctx.font = `700 11px ${LABEL_FONT}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(12, 11, 10, 0.9)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = CREAM;
  ctx.fillText(text, x, y);
}

/** Oil fields and mines where they lie, chips and synthetic oil at the cities that make them. */
export function drawResourceOverlay(
  ctx: CanvasRenderingContext2D,
  state: GameState,
  zoom: number,
  toScreen: ToScreen,
): void {
  ctx.save();
  const showAmounts = zoom >= 2.2;
  const showNames = zoom >= 5;
  for (const deposit of Object.values(state.deposits)) {
    const at = toScreen(deposit.pos);
    if (!at?.visible) continue;
    const r = iconRadius(deposit.amount, zoom);
    drawResourceIcon(ctx, deposit.resource, at.x, at.y, r, false);
    if (showAmounts) {
      const name = showNames ? ` ${deposit.name}` : "";
      drawAmount(ctx, `${Math.round(deposit.amount)}${name}`, at.x + r + 3, at.y);
    }
  }

  // Small producers would bury the big ones on the world view
  const minCityAmount = zoom < 2.2 ? 3 : zoom < 4 ? 1 : 0.3;
  for (const city of Object.values(state.cities)) {
    const made = (["CHIP", "ENG"] as const).filter((key) => city.baseResources[key] >= minCityAmount);
    if (made.length === 0) continue;
    const at = toScreen(city.pos);
    if (!at?.visible) continue;
    let x = at.x - (made.length - 1) * 8;
    for (const key of made) {
      const amount = city.baseResources[key];
      const r = iconRadius(amount, zoom);
      drawResourceIcon(ctx, key, x, at.y - 12, r, key === "ENG");
      if (showAmounts) drawAmount(ctx, String(Math.round(amount * 10) / 10), x + r + 2, at.y - 12);
      x += showAmounts ? 34 : 16;
    }
  }
  ctx.restore();
}

/** Resistance figures: one per occupied country from afar, one per city and deposit up close. */
export function drawResistanceOverlay(
  ctx: CanvasRenderingContext2D,
  state: GameState,
  zoom: number,
  toScreen: ToScreen,
): void {
  ctx.save();
  const totals = new Map<string, { x: number; y: number; n: number; holder: NationId; owner: NationId }>();
  for (const site of [...Object.values(state.deposits), ...Object.values(state.cities)]) {
    if (!isOccupiedSite(state, site)) continue;
    const at = toScreen(site.pos);
    if (!at) continue;
    if (zoom >= SITE_LABEL_ZOOM) {
      if (!at.visible) continue;
      const value = getSiteResistance(state, site);
      drawPlate(ctx, `${Math.round(value)}%`, at.x, at.y - 13, 11, resistanceColor(value, 1));
      continue;
    }
    const key = `${site.controllerId}>${site.countryId}`;
    const sum = totals.get(key) ?? { x: 0, y: 0, n: 0, holder: site.controllerId, owner: site.countryId };
    sum.x += at.x;
    sum.y += at.y;
    sum.n += 1;
    totals.set(key, sum);
  }
  for (const { x, y, n, holder, owner } of totals.values()) {
    const value = state.nations[holder]?.occupations[owner]?.resistance;
    if (value === undefined) continue;
    drawPlate(ctx, `${Math.round(value)}%`, x / n, y / n, 13, resistanceColor(value, 1));
  }
  ctx.restore();
}
