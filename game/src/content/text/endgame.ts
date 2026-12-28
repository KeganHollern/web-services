// The end of a game, as the player on this computer sees it: a headline and what
// happened.

export const ENDINGS = {
  victory: { headline: 'Victory' },
  defeat: { headline: 'Defeat' },
  draw: { headline: 'Draw', outcome: 'Neither side has any worlds left.' },
  /** The tutorial is won like a game, but no war is over. */
  tutorial: { headline: 'Victory', outcome: 'You finished the tutorial.' },
} as const;

/** Under the headline of a victory or a defeat. `winner` as at the start of a sentence. */
export const warWonBy = ({ winner }: { readonly winner: string }): string =>
  `${winner} has won the war.`;
