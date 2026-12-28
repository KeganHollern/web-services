import type { NationId, ResourceKey } from "../engine/types";

/**
 * Natural resource sites that sit on terrain. Whoever holds the ground holds the income.
 * Minerals only ever come from here. Oil also comes from cities (refining and synthetic fuel),
 * and chips only come from cities.
 */
export interface ResourceDepositSeed {
  readonly id: string;
  readonly countryId: NationId;
  readonly resource: Exclude<ResourceKey, "CHIP">;
  readonly name: string;
  readonly lon: number;
  readonly lat: number;
  readonly amount: number;
}

type SiteRow = readonly [name: string, lon: number, lat: number, amount: number];

const OIL_SITES: Readonly<Record<NationId, readonly SiteRow[]>> = {
  USA: [
    ["Permian Basin", -102.2, 31.8, 130],
    ["Eagle Ford", -98.6, 28.6, 46],
    ["Bakken", -103.2, 48.0, 38],
    ["Gulf Coast", -92.2, 30.2, 46],
    ["Marcellus", -77.5, 41.5, 46],
    ["Anadarko Basin", -98.9, 35.6, 26],
    ["Powder River", -105.5, 43.9, 10],
    ["San Joaquin", -119.3, 35.5, 10],
    ["North Slope", -149.5, 70.1, 18],
  ],
  CHN: [
    ["Daqing", 124.6, 46.3, 40],
    ["Shengli", 118.3, 37.4, 28],
    ["Ordos Basin", 107.6, 37.0, 36],
    ["Tarim Basin", 83.5, 40.5, 26],
    ["Sichuan Gas", 105.4, 31.2, 18],
    ["Karamay", 84.9, 45.6, 14],
  ],
  IND: [
    ["Barmer", 71.2, 26.0, 10],
    ["Ankleshwar", 73.0, 21.7, 8],
    ["Digboi", 95.4, 27.3, 6],
  ],
  GBR: [["Forties", -2.4, 57.3, 16]],
  BRA: [
    ["Campos Basin", -41.6, -21.8, 18],
    ["Santos Basin", -47.4, -24.3, 14],
  ],
  ITA: [["Val d'Agri", 15.9, 40.4, 4]],
  CAN: [
    ["Athabasca", -111.5, 57.0, 36],
    ["Montney", -121.0, 56.2, 10],
    ["Hibernia", -53.6, 47.4, 5],
  ],
  RUS: [
    ["Samotlor", 76.6, 61.2, 26],
    ["Urengoy", 76.7, 66.1, 22],
    ["Volga-Ural", 52.0, 54.7, 14],
    ["Yamal", 70.0, 68.5, 12],
    ["Sakhalin", 142.9, 51.5, 7],
  ],
  MEX: [
    ["Campeche", -91.5, 18.4, 14],
    ["Burgos", -98.6, 25.6, 10],
  ],
  AUS: [
    ["North West Shelf", 116.6, -21.1, 20],
    ["Bowen Basin", 148.2, -22.6, 10],
    ["Gippsland", 147.0, -38.1, 4],
  ],
  IDN: [
    ["Duri", 101.3, 1.3, 12],
    ["Mahakam", 116.8, -0.3, 12],
  ],
  NLD: [["Groningen", 6.7, 53.3, 8]],
  TUR: [["Batman", 41.2, 37.9, 3]],
  SAU: [
    ["Ghawar", 49.3, 25.2, 46],
    ["Safaniya", 48.4, 27.9, 16],
    ["Shaybah", 53.9, 22.4, 14],
  ],
  ARG: [["Vaca Muerta", -69.2, -38.4, 11]],
  ARE: [
    ["Habshan", 53.6, 23.8, 24],
    ["Asab", 54.2, 23.3, 15],
  ],
  NOR: [
    ["Ekofisk", 6.4, 58.9, 16],
    ["Troll", 5.6, 60.8, 14],
    ["Snøhvit", 23.8, 70.4, 10],
  ],
  VNM: [["Vung Tau", 107.3, 10.7, 4]],
  IRN: [
    ["Ahvaz", 48.9, 31.2, 24],
    ["South Pars", 52.7, 27.7, 20],
  ],
  BGD: [["Titas Gas", 91.1, 24.0, 4]],
  MYS: [
    ["Sarawak Gas", 113.3, 3.0, 11],
    ["Terengganu", 103.1, 4.9, 8],
  ],
  COL: [["Llanos", -71.5, 4.5, 6]],
  ROU: [["Ploiesti", 25.9, 45.1, 4]],
  EGY: [
    ["Western Desert", 28.0, 30.4, 5],
    ["Gulf of Suez", 33.5, 28.9, 4],
  ],
  PAK: [["Sui Gas", 69.2, 28.6, 5]],
  KAZ: [
    ["Tengiz", 53.6, 46.1, 20],
    ["Karachaganak", 53.3, 51.3, 9],
  ],
  PER: [["Camisea", -72.9, -11.9, 6]],
  DZA: [
    ["Hassi Messaoud", 6.1, 31.7, 16],
    ["Hassi R'Mel", 3.3, 32.9, 10],
  ],
  IRQ: [
    ["Rumaila", 47.3, 30.4, 24],
    ["Kirkuk", 44.3, 35.5, 14],
  ],
  NGA: [["Niger Delta", 6.2, 5.0, 24]],
  QAT: [["North Field", 51.4, 25.7, 36]],
  UKR: [["Shebelynka", 36.5, 49.4, 4]],
  KWT: [["Burgan", 47.9, 29.0, 27]],
  ECU: [["Lago Agrio", -76.6, -0.3, 6]],
  VEN: [
    ["Orinoco Belt", -64.5, 8.5, 18],
    ["Maracaibo", -70.9, 9.9, 11],
  ],
  AGO: [
    ["Soyo", 12.7, -6.5, 10],
    ["Cabinda", 12.4, -5.1, 9],
  ],
  OMN: [["Fahud", 56.5, 22.3, 14]],
  AZE: [["Absheron", 49.2, 40.2, 19]],
  LBY: [
    ["Sirte Basin", 19.5, 28.8, 14],
    ["Murzuq", 12.5, 26.3, 7],
  ],
  TKM: [["Galkynysh", 62.0, 37.6, 20]],
  UZB: [["Bukhara Gas", 63.9, 40.2, 5]],
  BOL: [["Tarija Gas", -63.8, -21.3, 4]],
  GHA: [["Jubilee", -2.2, 5.0, 3]],
  SDN: [["Heglig", 28.7, 10.6, 2]],
  SDS: [["Unity", 29.8, 9.0, 4]],
  SYR: [["Deir ez-Zor", 40.3, 35.1, 3]],
  YEM: [["Marib", 45.5, 15.6, 3]],
  TCD: [["Doba", 16.9, 8.6, 3]],
  GAB: [["Rabi", 9.9, -1.9, 5]],
  COG: [["Pointe-Noire", 12.2, -4.4, 6]],
  TTO: [["Trinidad Gas", -61.2, 10.3, 4]],
  BRN: [["Seria", 114.6, 4.6, 5]],
  GUY: [["Stabroek", -58.4, 6.6, 8]],
  PNG: [["Hides Gas", 143.0, -6.2, 4]],
  MOZ: [["Rovuma Gas", 40.2, -11.0, 4]],
};

const MINERAL_SITES: Readonly<Record<NationId, readonly SiteRow[]>> = {
  USA: [
    ["Mesabi Iron", -92.6, 47.5, 40],
    ["Morenci Copper", -109.3, 33.1, 34],
    ["Carlin Gold", -116.2, 40.8, 26],
    ["Bingham Copper", -112.4, 40.3, 20],
    ["Mountain Pass Rare Earths", -115.6, 35.5, 14],
    ["Florida Phosphate", -82.0, 27.7, 14],
    ["Red Dog Zinc", -162.6, 68.0, 12],
    ["Stillwater Platinum", -109.9, 45.4, 10],
  ],
  CHN: [
    ["Bayan Obo Rare Earths", 110.0, 41.7, 78],
    ["Ganzhou Rare Earths", 115.0, 25.6, 42],
    ["Anshan Iron", 122.9, 41.0, 40],
    ["Panzhihua Titanium", 101.7, 26.6, 36],
    ["Dexing Copper", 117.7, 29.0, 26],
    ["Jinchuan Nickel", 102.2, 38.5, 22],
    ["Hami Iron", 93.5, 42.4, 16],
    ["Qulong Copper", 91.8, 29.6, 14],
  ],
  DEU: [
    ["Ore Mountains Lithium", 13.0, 50.85, 6],
    ["Werra Potash", 10.0, 50.8, 6],
  ],
  JPN: [["Hishikari Gold", 130.7, 32.0, 5]],
  IND: [
    ["Singhbhum Iron", 85.6, 22.3, 20],
    ["Bellary Iron", 76.6, 15.1, 14],
    ["Odisha Bauxite", 83.0, 19.0, 12],
    ["Rajasthan Zinc", 74.4, 25.4, 9],
  ],
  GBR: [["Cornwall Tin", -4.8, 50.4, 4]],
  FRA: [["Alsace Potash", 7.3, 47.8, 5]],
  BRA: [
    ["Carajás Iron", -50.2, -6.1, 30],
    ["Iron Quadrangle", -43.6, -20.2, 20],
    ["Araxá Niobium", -46.9, -19.6, 8],
  ],
  ITA: [["Sardinia Zinc", 8.7, 39.4, 4]],
  CAN: [
    ["Sudbury Nickel", -81.2, 46.6, 18],
    ["Saskatchewan Potash", -106.0, 52.0, 14],
    ["Labrador Iron", -66.9, 52.9, 14],
    ["Highland Copper", -121.0, 50.5, 6],
  ],
  RUS: [
    ["Norilsk Nickel", 88.2, 69.3, 24],
    ["Kursk Iron", 37.6, 51.3, 16],
    ["Magnitogorsk Iron", 59.0, 53.6, 14],
    ["Udachny Diamonds", 112.4, 66.4, 8],
    ["Udokan Copper", 118.3, 56.6, 8],
  ],
  MEX: [
    ["Cananea Copper", -110.3, 30.9, 14],
    ["Zacatecas Silver", -102.6, 22.9, 13],
  ],
  AUS: [
    ["Pilbara Iron", 118.5, -22.7, 40],
    ["Kalgoorlie Gold", 121.5, -30.7, 14],
    ["Olympic Dam Uranium", 136.9, -30.4, 14],
    ["Mount Isa Copper", 139.5, -20.7, 12],
  ],
  KOR: [["Sangdong Tungsten", 128.7, 37.2, 5]],
  ESP: [["Rio Tinto Copper", -6.6, 37.7, 9]],
  IDN: [
    ["Grasberg Copper", 137.1, -4.0, 18],
    ["Morowali Nickel", 121.8, -2.6, 18],
    ["Sumatra Tin", 104.0, -2.9, 6],
  ],
  TUR: [
    ["Kirka Boron", 30.5, 39.2, 10],
    ["Divrigi Iron", 38.1, 39.4, 6],
  ],
  SAU: [["Jalamid Phosphate", 39.9, 31.2, 8]],
  POL: [
    ["Lubin Copper", 16.2, 51.4, 14],
    ["Upper Silesia", 18.7, 50.1, 5],
  ],
  SWE: [
    ["Kiruna Iron", 20.2, 67.8, 16],
    ["Boliden Copper", 20.2, 64.9, 4],
  ],
  ARG: [["Hombre Muerto Lithium", -66.9, -25.4, 8]],
  IRL: [["Tara Zinc", -6.8, 53.6, 2]],
  THA: [["Khorat Potash", 102.2, 15.6, 6]],
  AUT: [["Erzberg Iron", 14.9, 47.5, 2]],
  ISR: [["Dead Sea Potash", 35.3, 31.0, 4]],
  NOR: [["Tellnes Titanium", 6.5, 58.4, 6]],
  PHL: [["Surigao Nickel", 125.8, 9.3, 14]],
  VNM: [
    ["Nui Phao Tungsten", 105.7, 21.6, 8],
    ["Highlands Bauxite", 107.6, 12.0, 6],
  ],
  IRN: [["Sarcheshmeh Copper", 55.9, 30.0, 14]],
  MYS: [["Kinta Tin", 101.1, 4.4, 8]],
  COL: [["Cerro Matoso Nickel", -75.5, 7.9, 6]],
  ZAF: [
    ["Bushveld Platinum", 27.3, -25.4, 26],
    ["Witwatersrand Gold", 27.0, -26.9, 12],
    ["Sishen Iron", 23.0, -27.8, 8],
  ],
  ROU: [["Rosia Montana Gold", 23.1, 46.3, 3]],
  EGY: [["Sukari Gold", 34.5, 24.9, 5]],
  PAK: [["Reko Diq Copper", 62.2, 29.1, 10]],
  CHL: [
    ["Escondida Copper", -69.1, -24.3, 22],
    ["Atacama Lithium", -68.3, -23.5, 16],
    ["El Teniente Copper", -70.4, -34.1, 14],
  ],
  FIN: [["Kevitsa Nickel", 26.9, 67.7, 5]],
  PRT: [["Neves-Corvo Copper", -8.0, 37.6, 3]],
  KAZ: [
    ["Inkai Uranium", 67.5, 45.3, 18],
    ["Zhezkazgan Copper", 67.7, 47.8, 10],
    ["Kostanay Iron", 63.2, 52.6, 8],
  ],
  PER: [
    ["Antamina Copper", -77.1, -9.5, 18],
    ["Toquepala Copper", -70.6, -17.2, 16],
  ],
  DZA: [["Gara Djebilet Iron", -7.2, 26.8, 6]],
  NGA: [["Jos Tin", 8.9, 9.7, 5]],
  GRC: [["Parnassus Bauxite", 22.4, 38.6, 3]],
  HUN: [["Bakony Bauxite", 17.8, 47.1, 2]],
  UKR: [
    ["Kryvyi Rih Iron", 33.4, 47.9, 14],
    ["Donets Basin", 38.4, 48.2, 7],
    ["Kirovohrad Lithium", 31.8, 48.5, 5],
  ],
  ETH: [["Lega Dembi Gold", 38.9, 5.8, 3]],
  MAR: [["Khouribga Phosphate", -6.9, 32.7, 10]],
  SAH: [["Bou Craa Phosphate", -12.0, 25.6, 3]],
  ECU: [["Mirador Copper", -78.4, -3.6, 3]],
  CUB: [["Moa Nickel", -75.0, 20.5, 4]],
  KEN: [["Kwale Titanium", 39.4, -4.3, 2]],
  VEN: [["Cerro Bolívar Iron", -63.2, 7.4, 8]],
  AGO: [["Catoca Diamonds", 20.3, -9.4, 6]],
  SRB: [["Bor Copper", 22.1, 44.0, 4]],
  AZE: [["Dashkasan Iron", 46.1, 40.5, 2]],
  BLR: [["Soligorsk Potash", 27.5, 52.7, 6]],
  BGR: [["Assarel Copper", 24.2, 42.5, 2]],
  MMR: [["Kachin Rare Earths", 98.0, 25.8, 10]],
  PAN: [["Cobre Panamá", -80.6, 8.7, 4]],
  GHA: [["Obuasi Gold", -1.7, 6.2, 6]],
  TZA: [["Geita Gold", 32.2, -3.0, 6]],
  CIV: [["Tongon Gold", -5.8, 9.8, 4]],
  UZB: [["Muruntau Gold", 64.6, 41.5, 9]],
  JOR: [["Eshidiya Phosphate", 36.1, 30.0, 4]],
  COD: [
    ["Katanga Cobalt", 26.6, -10.8, 28],
    ["Kivu Coltan", 28.3, -2.0, 10],
    ["Kasai Diamonds", 23.6, -6.2, 8],
  ],
  BOL: [["Uyuni Lithium", -67.5, -20.2, 8]],
  CMR: [["Minim Bauxite", 13.4, 6.9, 3]],
  TUN: [["Gafsa Phosphate", 8.6, 34.3, 3]],
  UGA: [["Kilembe Cobalt", 30.2, 0.3, 3]],
  GEO: [["Chiatura Manganese", 43.2, 42.3, 2]],
  PRK: [["Musan Iron", 129.2, 42.1, 6]],
  SDN: [["Red Sea Gold", 35.5, 19.5, 5]],
  PNG: [["Ok Tedi Copper", 141.4, -5.3, 5]],
  ARM: [["Kajaran Molybdenum", 46.1, 39.2, 2]],
  SEN: [["Taiba Phosphate", -16.6, 15.0, 2]],
  ZMB: [["Copperbelt", 27.9, -12.9, 14]],
  ZWE: [["Great Dyke Platinum", 30.3, -19.0, 7]],
  AFG: [["Mes Aynak Copper", 69.3, 34.2, 6]],
  BWA: [["Jwaneng Diamonds", 24.7, -24.5, 5]],
  LAO: [["Sepon Copper", 105.9, 17.0, 3]],
  MLI: [["Loulo Gold", -11.2, 13.2, 5]],
  GAB: [["Moanda Manganese", 13.2, -1.5, 4]],
  JAM: [["Jamaica Bauxite", -77.5, 18.1, 3]],
  BFA: [["Essakane Gold", -0.3, 14.2, 4]],
  MOZ: [["Balama Graphite", 38.6, -13.3, 5]],
  MDG: [["Ambatovy Nickel", 48.2, -18.8, 5]],
  MNG: [["Oyu Tolgoi Copper", 106.9, 43.0, 10]],
  NER: [["Arlit Uranium", 7.4, 18.7, 6]],
  NAM: [["Rössing Uranium", 15.1, -22.4, 6]],
  GIN: [["Simandou Iron", -9.0, 8.8, 10]],
  NCL: [["Goro Nickel", 165.6, -21.5, 4]],
  RWA: [["Rwanda Coltan", 29.6, -2.0, 2]],
  MRT: [["Zouérat Iron", -12.4, 22.7, 5]],
  KGZ: [["Kumtor Gold", 78.1, 41.8, 3]],
  TJK: [["Tajik Antimony", 68.6, 39.1, 2]],
  KOS: [["Trepca Lead", 20.9, 42.9, 2]],
  GUY: [["Linden Bauxite", -58.4, 5.8, 2]],
  SUR: [["Moengo Bauxite", -54.5, 5.6, 2]],
  SLE: [["Tonkolili Iron", -11.7, 8.9, 2]],
  LBR: [["Nimba Iron", -8.7, 7.4, 2]],
  GRL: [["Kvanefjeld Rare Earths", -46.0, 61.0, 4]],
  DOM: [["Pueblo Viejo Gold", -70.2, 19.0, 3]],
  CAF: [["Bria Diamonds", 22.0, 6.5, 2]],
  ERI: [["Bisha Copper", 37.6, 15.5, 2]],
};

function buildSeeds(): ResourceDepositSeed[] {
  const out: ResourceDepositSeed[] = [];
  const add = (
    table: Readonly<Record<NationId, readonly SiteRow[]>>,
    resource: "ENG" | "MIN",
  ): void => {
    for (const [countryId, rows] of Object.entries(table)) {
      rows.forEach(([name, lon, lat, amount], i) => {
        out.push({ id: `${countryId}_${resource}_${i}`, countryId, resource, name, lon, lat, amount });
      });
    }
  };
  add(OIL_SITES, "ENG");
  add(MINERAL_SITES, "MIN");
  return out;
}

export const RESOURCE_DEPOSITS: readonly ResourceDepositSeed[] = buildSeeds();

/** Share of an oil producer's old city output that stays in its cities as refining and synthetic fuel. */
const PRODUCER_CITY_OIL_SHARE = 0.15;

/**
 * City income once natural resources are moved onto terrain: no minerals in cities, and oil producers
 * keep only a small refining share there. Countries with no oil field keep their city output.
 */
export function cityResourcesWithoutDeposits(
  countryId: NationId,
  raw: Readonly<Record<ResourceKey, number>>,
): Record<ResourceKey, number> {
  const hasOilField = OIL_SITES[countryId] !== undefined;
  return {
    ENG: hasOilField ? Math.round(raw.ENG * PRODUCER_CITY_OIL_SHARE * 10) / 10 : raw.ENG,
    MIN: 0,
    CHIP: raw.CHIP,
  };
}
