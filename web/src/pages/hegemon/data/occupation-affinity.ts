import type { NationId } from "../engine/types";

/**
 * How hard people push back when a given country takes their land, on a 0..100 scale.
 * The most specific answer wins: a named region, then a country pair, then shared language,
 * then shared continent, then strangers.
 */

/** Countries that broadly share a language or a people. */
const KINDRED_GROUPS: readonly (readonly NationId[])[] = [
  ["USA", "GBR", "CAN", "AUS", "NZL", "IRL", "BHS", "JAM", "TTO", "BLZ", "GUY", "FLK"],
  [
    "ESP", "MEX", "ARG", "COL", "CHL", "PER", "VEN", "ECU", "BOL", "PRY", "URY", "CUB", "DOM", "PRI",
    "GTM", "HND", "SLV", "NIC", "CRI", "PAN", "GNQ",
  ],
  ["PRT", "BRA", "AGO", "MOZ", "GNB", "TLS"],
  ["FRA", "BEL", "LUX", "CHE"],
  ["DEU", "AUT", "CHE", "LUX"],
  ["NLD", "BEL"],
  ["SWE", "NOR", "DNK", "ISL", "GRL"],
  [
    "SAU", "IRQ", "SYR", "JOR", "LBN", "PSX", "EGY", "LBY", "TUN", "DZA", "MAR", "SDN", "YEM", "OMN",
    "ARE", "QAT", "KWT", "SAH", "MRT",
  ],
  ["RUS", "BLR", "UKR"],
  ["SRB", "HRV", "BIH", "MNE", "SVN", "MKD", "BGR"],
  ["POL", "CZE", "SVK"],
  ["ALB", "KOS"],
  ["TUR", "AZE", "TKM", "UZB", "KAZ", "KGZ", "CYN"],
  ["IRN", "AFG", "TJK"],
  ["CHN", "TWN"],
  ["KOR", "PRK"],
  ["IDN", "MYS", "BRN"],
  ["ROU", "MDA"],
  ["GRC", "CYP"],
  ["LTU", "LVA"],
  ["THA", "LAO"],
  ["TZA", "KEN", "UGA"],
  ["RWA", "BDI"],
  ["SOM", "SOL", "DJI"],
  ["FIN", "EST"],
];

const KINDRED_RESISTANCE = 45;
const SAME_CONTINENT_RESISTANCE = 66;
const STRANGER_RESISTANCE = 78;

/** Country pairs whose history overrides the general rule. Keyed `occupier>owner`. */
const PAIR_RESISTANCE: Readonly<Record<string, number>> = {
  "RUS>UKR": 70,
  "RUS>BLR": 20,
  "RUS>KAZ": 55,
  "RUS>GEO": 75,
  "RUS>EST": 78,
  "RUS>LVA": 76,
  "RUS>LTU": 82,
  "RUS>POL": 88,
  "RUS>FIN": 86,
  "UKR>RUS": 74,
  "BLR>UKR": 62,
  "CHN>TWN": 65,
  "TWN>CHN": 76,
  "CHN>JPN": 92,
  "JPN>CHN": 94,
  "JPN>KOR": 90,
  "JPN>PRK": 92,
  "KOR>PRK": 40,
  "PRK>KOR": 82,
  "DEU>AUT": 35,
  "DEU>POL": 88,
  "ROU>MDA": 25,
  "ALB>KOS": 10,
  "KOS>ALB": 15,
  "SRB>KOS": 78,
  "SRB>MNE": 35,
  "SRB>BIH": 60,
  "SRB>HRV": 78,
  "HRV>SRB": 78,
  "TUR>CYN": 5,
  "TUR>GRC": 90,
  "TUR>ARM": 92,
  "TUR>CYP": 85,
  "GRC>CYP": 20,
  "GRC>TUR": 90,
  "AZE>ARM": 90,
  "ARM>AZE": 88,
  "ISR>PSX": 90,
  "ISR>LBN": 88,
  "ISR>SYR": 85,
  "IND>PAK": 88,
  "PAK>IND": 90,
  "MAR>SAH": 45,
  "IRQ>KWT": 75,
  "SDN>SDS": 82,
  "GBR>IRL": 82,
  "USA>PRI": 5,
  "DNK>GRL": 10,
  "SOM>SOL": 50,
};

interface HeritageRegion {
  readonly occupierId: NationId;
  readonly ownerId: NationId;
  readonly minLon: number;
  readonly maxLon: number;
  readonly minLat: number;
  readonly maxLat: number;
  readonly resistance: number;
}

function region(
  occupierId: NationId,
  ownerId: NationId,
  minLon: number,
  maxLon: number,
  minLat: number,
  maxLat: number,
  resistance: number,
): HeritageRegion {
  return { occupierId, ownerId, minLon, maxLon, minLat, maxLat, resistance };
}

/** Places inside a country where many people already share the occupier's language or history. */
const HERITAGE_REGIONS: readonly HeritageRegion[] = [
  region("RUS", "UKR", 32.4, 36.7, 44.0, 46.2, 15), // Crimea
  region("RUS", "UKR", 36.9, 40.4, 46.8, 50.0, 25), // Donbas
  region("RUS", "UKR", 32.0, 36.9, 46.0, 47.9, 45), // Kherson and Zaporizhzhia
  region("RUS", "UKR", 35.0, 38.3, 49.0, 50.5, 50), // Kharkiv
  region("RUS", "UKR", 29.0, 32.0, 45.2, 47.5, 55), // Odesa
  region("RUS", "KAZ", 49.0, 86.0, 51.0, 56.0, 35), // Northern Kazakhstan
  region("RUS", "EST", 26.8, 28.4, 58.9, 59.7, 35), // Narva
  region("RUS", "LVA", 26.2, 28.4, 55.6, 57.2, 45), // Latgale
  region("RUS", "MDA", 29.1, 30.2, 46.6, 48.2, 30), // Transnistria
  region("RUS", "GEO", 39.9, 41.9, 42.4, 43.7, 25), // Abkhazia
  region("RUS", "GEO", 43.6, 44.7, 42.0, 42.8, 30), // South Ossetia
  region("UKR", "RUS", 35.3, 41.0, 45.0, 51.4, 58), // Kuban and Belgorod
  region("POL", "UKR", 22.6, 26.0, 48.8, 51.2, 60), // Galicia
  region("POL", "BLR", 23.3, 25.8, 52.0, 54.4, 55), // Grodno
  region("ROU", "UKR", 25.0, 26.7, 47.7, 48.5, 45), // Bukovina
  region("SRB", "BIH", 16.4, 18.2, 44.5, 45.3, 20), // Republika Srpska
  region("SRB", "KOS", 20.6, 21.1, 42.8, 43.3, 20), // North Kosovo
  region("HUN", "ROU", 24.5, 26.3, 45.8, 47.0, 32), // Székely Land
  region("HUN", "SVK", 17.4, 21.2, 47.7, 48.4, 38), // Southern Slovakia
  region("HUN", "SRB", 19.0, 20.4, 45.6, 46.2, 38), // Northern Vojvodina
  region("PAK", "IND", 73.7, 76.2, 33.0, 35.2, 40), // Kashmir Valley
  region("AFG", "PAK", 69.0, 72.6, 31.0, 35.2, 42), // Pashtun belt
  region("PAK", "AFG", 65.0, 71.5, 31.0, 34.8, 48), // Pashtun belt
  region("ARM", "AZE", 46.0, 47.3, 39.2, 40.4, 22), // Karabakh
  region("AZE", "IRN", 44.0, 48.7, 36.6, 39.8, 40), // Iranian Azerbaijan
  region("IRQ", "IRN", 47.6, 50.3, 30.0, 32.6, 48), // Khuzestan
  region("IRN", "IRQ", 43.8, 48.6, 29.8, 32.8, 50), // Shia south
  region("IRN", "AFG", 60.5, 63.6, 33.0, 35.8, 42), // Herat
  region("TUR", "SYR", 36.0, 38.7, 36.1, 37.1, 50), // Northern Aleppo
  region("MYS", "THA", 100.2, 102.2, 5.6, 7.0, 35), // Deep South
  region("SOM", "ETH", 42.0, 48.1, 5.0, 9.6, 32), // Ogaden
  region("SOM", "KEN", 39.4, 41.9, -1.0, 4.3, 38), // North Eastern Kenya
  region("RWA", "COD", 28.2, 29.5, -3.0, -0.5, 52), // Kivu
  region("BOL", "CHL", -70.6, -67.7, -25.0, -20.0, 58), // Litoral
  region("PER", "CHL", -70.6, -69.0, -20.0, -17.4, 50), // Arica
  region("MEX", "USA", -118.0, -97.0, 25.8, 33.2, 50), // Borderlands
  region("FIN", "RUS", 28.0, 34.0, 60.2, 66.5, 55), // Karelia
  region("JPN", "RUS", 141.6, 156.5, 43.0, 50.0, 62), // Southern Sakhalin and Kurils
];

const KINDRED_PAIRS: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  for (const group of KINDRED_GROUPS) {
    for (const a of group) {
      for (const b of group) {
        if (a !== b) out.add(`${a}>${b}`);
      }
    }
  }
  return out;
})();

export interface AffinityCountry {
  readonly id: NationId;
  readonly continent: string;
  readonly popM: number;
}

export function lookupInitialResistance(
  occupier: AffinityCountry,
  owner: AffinityCountry,
  lon: number,
  lat: number,
): number {
  for (const r of HERITAGE_REGIONS) {
    if (
      r.occupierId === occupier.id &&
      r.ownerId === owner.id &&
      lon >= r.minLon &&
      lon <= r.maxLon &&
      lat >= r.minLat &&
      lat <= r.maxLat
    ) {
      return r.resistance;
    }
  }

  const key = `${occupier.id}>${owner.id}`;
  const pair = PAIR_RESISTANCE[key];
  if (pair !== undefined) return pair;

  const base = KINDRED_PAIRS.has(key)
    ? KINDRED_RESISTANCE
    : occupier.continent === owner.continent
      ? SAME_CONTINENT_RESISTANCE
      : STRANGER_RESISTANCE;
  // A large population is harder to hold down.
  const sizeBonus = owner.popM >= 200 ? 12 : owner.popM >= 50 ? 6 : 0;
  return Math.min(95, base + sizeBonus);
}
