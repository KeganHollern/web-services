// Anime / cel-shaded HUD theme tokens.
//
// The UI has no central style system — every component builds inline
// `style="..."` strings (rendering.md). This module is the one source of truth
// for the anime look so panels stop hand-rolling rgba literals: a
// holographic-cyan accent, glowing angular panel chrome, and the Orbitron
// display face (already self-hosted in index.html) for headers — matching the
// cel-shaded 3D scene.
//
// Usage: spread the helper arrays into a panel's existing style array, or
// interpolate the value constants into a single declaration. Everything is a
// plain string so it composes with the surrounding `[...].join('; ')` pattern.

// --- palette ---------------------------------------------------------------

/** Holographic cyan — primary accent (borders, headers, glows). */
export const ACCENT = '#5fe6ff';
/** Warm amber — notices that have nothing to do with a side (updates, network).
 *  Not for battles or captures: next to those, amber means the Marshalate. */
export const ACCENT_WARM = '#ffb733';
/** Battles, in the list and on the map. */
export const ACCENT_BATTLE = '#ff6a5c';
/** Hot magenta — danger / defeat. */
export const ACCENT_DANGER = '#ff6d8f';
/** Primary readable text. */
export const TEXT = '#eaf6ff';
/** Dimmed label text. */
export const TEXT_DIM = 'rgba(170, 208, 236, 0.7)';

// --- panel chrome ----------------------------------------------------------

export const PANEL_BG = 'rgba(6, 11, 20, 0.82)';
export const PANEL_BORDER = `1px solid rgba(95, 230, 255, 0.35)`;
export const PANEL_RADIUS = '4px';
// A thin inner accent line + a drop shadow + a soft cyan bloom — reads as a lit
// holographic panel rather than a flat card.
export const PANEL_SHADOW =
  'inset 0 0 0 1px rgba(95, 230, 255, 0.06), 0 6px 22px rgba(0, 0, 0, 0.5), 0 0 18px rgba(95, 230, 255, 0.10)';

// --- fonts -----------------------------------------------------------------

/** Display face for headers/titles (Orbitron is self-hosted in index.html). */
export const FONT_DISPLAY = "'Orbitron', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
/** Body / numeric face. */
export const FONT_BODY = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** Header text glow. */
export const HEADER_GLOW = '0 0 8px rgba(95, 230, 255, 0.45)';

// --- helpers ---------------------------------------------------------------

// Glowing angular panel chrome. Spread into a panel's style array, replacing the
// old background / border / border-radius / box-shadow / font-family lines.
export function panelChrome(): string[] {
  return [
    `background: ${PANEL_BG}`,
    `border: ${PANEL_BORDER}`,
    `border-radius: ${PANEL_RADIUS}`,
    `box-shadow: ${PANEL_SHADOW}`,
    'backdrop-filter: blur(3px)',
    '-webkit-backdrop-filter: blur(3px)',
    `color: ${TEXT}`,
    `font-family: ${FONT_BODY}`,
  ];
}

// Uppercase glowing Orbitron header treatment. Spread into a header style array.
export function headerChrome(): string[] {
  return [
    `font-family: ${FONT_DISPLAY}`,
    `color: ${ACCENT}`,
    'letter-spacing: 0.14em',
    'text-transform: uppercase',
    `text-shadow: ${HEADER_GLOW}`,
  ];
}

// Modal backdrop chrome (pause / game-over overlays): a darker holographic veil.
export function modalCardChrome(): string[] {
  return [
    'background: rgba(8, 13, 24, 0.94)',
    `border: ${PANEL_BORDER}`,
    'border-radius: 6px',
    'box-shadow: inset 0 0 0 1px rgba(95, 230, 255, 0.08), 0 16px 56px rgba(0, 0, 0, 0.6), 0 0 28px rgba(95, 230, 255, 0.12)',
    'backdrop-filter: blur(4px)',
    '-webkit-backdrop-filter: blur(4px)',
  ];
}
