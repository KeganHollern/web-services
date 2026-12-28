import type { GeoPoint, NewsWireItem } from "../engine/types";

export interface WorldWireTickerProps {
  readonly items: readonly NewsWireItem[];
  readonly onLocate: (pos: GeoPoint) => void;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatWireDate(dateStr: string): string {
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  const monthIdx = Number(parts[1]) - 1;
  const dayNum = Number(parts[2]);
  const mon = MONTHS[monthIdx];
  if (!mon || !Number.isFinite(dayNum)) return dateStr;
  return `${mon} ${dayNum}`;
}

function findLatestItem(items: readonly NewsWireItem[]): NewsWireItem | null {
  if (items.length === 0) return null;
  let best = items[0];
  for (let i = 1; i < items.length; i++) {
    if (items[i].day >= best.day) {
      best = items[i];
    }
  }
  // When events.ts unshifts on the same day, items[0] is newest
  if (items[0].day === best.day) return items[0];
  return best;
}

export function WorldWireTicker({ items, onLocate }: WorldWireTickerProps) {
  const latest = findLatestItem(items);

  const dateLabel = latest ? formatWireDate(latest.dateStr) : "Nov 6";
  const headline = latest
    ? latest.headline
    : "Global capitals brace as Washington sets its post-election course.";

  return (
    <footer className="heg-wire-bar" aria-label="World news wire">
      <div className="heg-wire-line">
        <span
          className="heg-wire-dot"
          data-sev={latest?.severity ?? "WIRE"}
          aria-hidden="true"
        />
        <span className="heg-wire-date">{dateLabel}</span>
        <span className="heg-wire-sep" aria-hidden="true">
          ·
        </span>
        <span className="heg-wire-headline">{headline}</span>
      </div>

      {latest?.focusPos && (
        <button
          type="button"
          className="heg-wire-locate"
          onClick={() => onLocate(latest.focusPos!)}
        >
          Locate
        </button>
      )}
    </footer>
  );
}
