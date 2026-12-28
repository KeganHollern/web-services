/* eslint-disable react-refresh/only-export-components */
import type { UnitType } from "../engine/types";

export const UNIT_PLAIN_NAME: Readonly<Record<UnitType, string>> = {
  MECH_ARMOR: "Tank",
  SPEC_OPS: "Infantry",
  STRIKE_WING: "Jet",
  DRONE_SWARM: "Drone",
  CARRIER_GROUP: "Ship",
  MISSILE_SUB: "Sub",
  SAM_ABM: "Air Def",
  OTH_RADAR: "Radar",
  MISSILE_COMPLEX: "Missile",
};

export interface UnitGlyphProps {
  readonly type: UnitType;
  readonly size?: number;
  readonly className?: string;
}

export function UnitGlyph({ type, size = 20, className }: UnitGlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
    >
      {type === "MECH_ARMOR" && (
        <>
          <rect x="14" y="6.5" width="8.5" height="2" />
          <path d="M7.5 5.5h6l2 4.5H6z" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M2 11h18.5l1.5 2.5-2 4.5H4l-2-4.5V11zm3.5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm5.5 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm5.5 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"
          />
        </>
      )}

      {type === "SPEC_OPS" && (
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2L4 5.2v6.3C4 16.9 7.4 20.9 12 22c4.6-1.1 8-5.1 8-10.5V5.2L12 2zm0 5.8l4.5 4.2v2.4L12 10.2l-4.5 4.2V12L12 7.8z"
        />
      )}

      {type === "STRIKE_WING" && (
        <path d="M12 2l2.1 5.8 6.9 5.4v2.1l-6.9-2.2-.5 4.1 2.9 2.2V21l-4.5-1.3L7.5 21v-1.6l2.9-2.2-.5-4.1-6.9 2.2v-2.1l6.9-5.4L12 2z" />
      )}

      {type === "DRONE_SWARM" && (
        <path d="M12 4l10 12.5-3.2 1.5-4.3-3.2L12 17.5 9.5 14.8 5.2 18 2 16.5 12 4z" />
      )}

      {type === "CARRIER_GROUP" && (
        <path d="M8 5h3v3h3.5l1 3H6.5L8 8h1.5V6.5H8V5zm-6 7.5h20l-2.6 5.5H4.2L2 12.5z" />
      )}

      {type === "MISSILE_SUB" && (
        <path d="M10.5 6h3l.8 4H18c2.4 0 4 1.3 4 3s-1.6 3-4 3H6.5l-2.8 2v-1.8L4.8 14H3v-2h1.8L3.7 9.8V8l2.8 2h3.2l.8-4z" />
      )}

      {type === "SAM_ABM" && (
        <path d="M17.8 3.2l2.4 1.7-7.4 9.1-2.4-1.7 7.4-9.1zm-4.2-.7l2.1 1.5-6.6 8.2-2.1-1.5 6.6-8.2zM3 16h18v3.5H3V16zm2.5 3.5a1.5 1.5 0 1 0 3 0h-3zm10 0a1.5 1.5 0 1 0 3 0h-3z" />
      )}

      {type === "OTH_RADAR" && (
        <>
          <path d="M5.5 7.5a7.5 7.5 0 0 0 10.6 10.6L5.5 7.5zM8 18l-2.5 3h9L12 18H8z" />
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            d="M14.5 5.8a4.5 4.5 0 0 1 3.7 3.7M15.8 2.8a8 8 0 0 1 5.4 5.4"
          />
        </>
      )}

      {type === "MISSILE_COMPLEX" && (
        <path d="M12 2c2 2.4 3 5.2 3 8.5v5.5l2.5 2.5V21l-3-1.2h-5L6.5 21v-2.5L9 16v-5.5C9 7.2 10 4.4 12 2zm-1.5 18.8h3L12 22.5l-1.5-1.7z" />
      )}
    </svg>
  );
}
