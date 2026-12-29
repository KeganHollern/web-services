import { describe, expect, it } from "vitest";

import { WORLD_COUNTRIES } from "../data/scenario-2024";
import { pointInMultiPolygon } from "./geo";

type Ring = readonly (readonly [number, number])[];

function isInRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (Math.abs(xi - xj) > 180) continue;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
  }
  return inside;
}

describe("pointInMultiPolygon", () => {
  it("agrees with checking every edge, for every country", () => {
    for (const { id, bbox, polygons } of WORLD_COUNTRIES) {
      for (let i = 0; i < 60; i++) {
        const lon = bbox[0] - 0.5 + (bbox[2] - bbox[0] + 1) * ((i * 0.618) % 1);
        const lat = bbox[1] - 0.5 + (bbox[3] - bbox[1] + 1) * ((i * 0.755) % 1);
        const expected = polygons.some(
          ([outer, ...holes]) => isInRing(lon, lat, outer) && !holes.some((hole) => isInRing(lon, lat, hole)),
        );
        expect(pointInMultiPolygon(lon, lat, polygons), `${id} at ${lon}, ${lat}`).toBe(expected);
      }
      // Corners of the outline are where a sloppy check goes wrong
      const [lon, lat] = polygons[0][0][0];
      const expected = polygons.some(
        ([outer, ...holes]) => isInRing(lon, lat, outer) && !holes.some((hole) => isInRing(lon, lat, hole)),
      );
      expect(pointInMultiPolygon(lon, lat, polygons), `${id} corner`).toBe(expected);
    }
  });
});
