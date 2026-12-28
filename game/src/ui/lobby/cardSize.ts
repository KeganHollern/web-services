// The size of a card in the lobby. A fixed width keeps a card from growing with
// its longest sentence and from jumping between steps; small windows get a smaller
// card that scrolls instead of being cut off.
//
// Viewport units are scaled by the overlay's `zoom` (`ui/uiScale.ts`), so they are
// divided back.

export function cardSize(width: number): string[] {
  return [
    'box-sizing: border-box',
    `width: min(${width}px, calc(100vw / var(--ui-scale, 1) - 24px))`,
    'max-height: calc(100vh / var(--ui-scale, 1) - 24px)',
    'overflow-y: auto',
    'padding: 32px clamp(16px, 5vw, 40px)',
  ];
}
