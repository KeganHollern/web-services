import { useMemo } from "react";

import { BackLink } from "@/components/back-link";

import {
  COUNTRY_GEOM_BY_ID,
  FLASHPOINT_PRESETS,
  NUCLEAR_ARSENALS_2024,
  WORLD_COUNTRIES,
  getCountryColor,
  isRegionalSupportUnitType,
} from "../data/scenario-2024";
import type { GameState, GeoPoint, NationId } from "../engine/types";

export interface LobbyOverlayProps {
  readonly state: GameState;
  readonly selectedNationId: NationId;
  readonly hasSavedGame?: boolean;
  readonly onSelectNation: (nationId: NationId, focus?: { pos: GeoPoint; zoom: number }) => void;
  readonly onAssumeCommand: (nationId: NationId) => void;
  readonly onOpenLoadModal?: () => void;
}

const LOBBY_CHIPS: ReadonlyArray<{ readonly id: NationId; readonly label: string }> = [
  { id: "USA", label: "USA" },
  { id: "CHN", label: "China" },
  { id: "RUS", label: "Russia" },
  { id: "UKR", label: "Ukraine" },
  { id: "DEU", label: "Germany" },
  { id: "FRA", label: "France" },
  { id: "GBR", label: "UK" },
  { id: "ISR", label: "Israel" },
  { id: "IRN", label: "Iran" },
  { id: "TWN", label: "Taiwan" },
  { id: "IND", label: "India" },
];

const ONE_LINE_BLURBS: Readonly<Record<NationId, string>> = {
  USA: "Global superpower wielding dollar dominance, carrier fleets, and nuclear triad.",
  CHN: "Industrial juggernaut commanding hypersonic missiles, rare earths, and Pacific ambitions.",
  RUS: "Sanctioned war economy backed by vast energy and nuclear arsenals.",
  UKR: "Battle-hardened frontline nation holding the east with drones and grit.",
  DEU: "Europe's industrial engine confronting energy shocks and urgent rearmament.",
  FRA: "Nuclear power leading Europe's push for independent strategic autonomy.",
  GBR: "Naval and cyber power bridging Atlantic allies and European defense.",
  POL: "Heavily armed eastern shield guarding NATO's frontier against Russian armor.",
  ISR: "High-tech regional power shielded by missile defense amid fierce flashpoints.",
  IRN: "Sanctioned missile power controlling drones, proxies, and Hormuz oil lanes.",
  TWN: "Island democracy defending vital chip fabs across narrow contested waters.",
  IND: "Fast-rising giant balancing rival superpowers across Asia and Indian Ocean.",
  JPN: "Advanced island power rearming fast beneath rising Pacific missile threats.",
  KOR: "Tech powerhouse facing northern artillery across a fortified peninsula.",
  PRK: "Isolated fortress state armed with ballistic missiles and nuclear warheads.",
  TUR: "Strategic crossroads power projecting drone warfare across three turbulent seas.",
  BRA: "South America's resource giant steering an independent path between blocs.",
  SAU: "Energy powerhouse financing ambitious modernization across a volatile Middle East.",
};

function formatLobbyGdp(gdpB: number): string {
  if (gdpB >= 1000) return `$${(gdpB / 1000).toFixed(1)}T`;
  return `$${Math.round(gdpB).toLocaleString("en-US")}B`;
}

export function LobbyOverlay({
  state,
  selectedNationId,
  hasSavedGame,
  onSelectNation,
  onAssumeCommand,
  onOpenLoadModal,
}: LobbyOverlayProps) {
  const nation = state.nations[selectedNationId];
  const geom = COUNTRY_GEOM_BY_ID[selectedNationId];

  const unitCount = useMemo(() => {
    let count = 0;
    for (const u of Object.values(state.units)) {
      if (
        u.nationId === selectedNationId &&
        u.hp > 0 &&
        !isRegionalSupportUnitType(u.type)
      ) {
        count++;
      }
    }
    return count;
  }, [selectedNationId, state.units]);

  const regionalCount = useMemo(() => {
    const reg = nation?.regional;
    if (!reg) return 0;
    return reg.DRONES + reg.PLANES + reg.SRBM;
  }, [nation]);

  const sortedCountries = useMemo(
    () => [...WORLD_COUNTRIES].sort((a, b) => a.name.localeCompare(b.name)),
    [],
  );

  const presetFocusById = useMemo(
    () =>
      Object.fromEntries(
        FLASHPOINT_PRESETS.map((p) => [p.id, { pos: p.focusPos, zoom: p.zoom }]),
      ),
    [],
  );

  const displayName = nation?.name ?? geom?.name ?? selectedNationId;
  const displayColor = nation?.color ?? getCountryColor(selectedNationId);
  const gdpB = nation?.gdpB ?? geom?.gdpB ?? 0;
  const warheads = nation?.nuclearWarheads ?? NUCLEAR_ARSENALS_2024[selectedNationId] ?? 0;
  const continent = geom?.continent ?? "regional";

  const blurb =
    ONE_LINE_BLURBS[selectedNationId] ??
    `Sovereign ${continent} nation navigating superpower rivalry, trade shocks, and border security.`;

  const selectWithFocus = (id: NationId) => {
    const presetFocus = presetFocusById[id];
    if (presetFocus) {
      onSelectNation(id, presetFocus);
      return;
    }
    const cg = COUNTRY_GEOM_BY_ID[id];
    onSelectNation(
      id,
      cg ? { pos: { lon: cg.labelPos[0], lat: cg.labelPos[1] }, zoom: 3.4 } : undefined,
    );
  };

  return (
    <div className="heg-lobby">
      <header className="heg-lobby-bar">
        <div className="heg-lobby-brand">
          <BackLink to="/" className="heg-home-link">
            Home
          </BackLink>
          <span className="heg-lobby-sep" aria-hidden="true">
            ·
          </span>
          <h1 className="heg-lobby-title">HEGEMON · 2024</h1>
        </div>

        <div className="heg-lobby-picker">
          <div className="heg-lobby-chips" role="group" aria-label="Featured countries">
            {LOBBY_CHIPS.map((chip) => (
              <button
                key={chip.id}
                type="button"
                className="heg-lobby-chip"
                aria-pressed={selectedNationId === chip.id}
                onClick={() => selectWithFocus(chip.id)}
              >
                {chip.label}
              </button>
            ))}
          </div>

          <select
            aria-label="All 176 nations"
            className="heg-select heg-lobby-select"
            value={selectedNationId}
            onChange={(e) => selectWithFocus(e.target.value)}
          >
            {sortedCountries.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          {hasSavedGame && onOpenLoadModal && (
            <button
              type="button"
              className="heg-btn heg-btn-teal"
              onClick={onOpenLoadModal}
            >
              Load Save
            </button>
          )}
        </div>
      </header>

      <section className="heg-country-card" aria-label="Selected nation">
        <div className="heg-country-head">
          <span
            className="heg-nation-swatch"
            style={{ backgroundColor: displayColor }}
            aria-hidden="true"
          />
          <h2 className="heg-country-name">{displayName}</h2>
        </div>

        <div className="heg-country-stats">
          <span>GDP {formatLobbyGdp(gdpB)}</span>
          <span aria-hidden="true">·</span>
          <span>Units {unitCount}</span>
          {regionalCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>Air/Missile {regionalCount}</span>
            </>
          )}
          {warheads > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>Nukes {warheads.toLocaleString("en-US")}</span>
            </>
          )}
        </div>

        <p className="heg-country-blurb">{blurb}</p>

        <button
          type="button"
          className="poster-button heg-play-btn"
          onClick={() => onAssumeCommand(selectedNationId)}
        >
          PLAY
        </button>
      </section>
    </div>
  );
}
