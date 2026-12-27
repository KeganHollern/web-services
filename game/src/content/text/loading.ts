// What the player reads while a part of the game is fetched, and when that fails.

export const LOADING = {
  wait: 'Loading…',
  failed: "This part of the game couldn't be loaded. Check your connection and try again.",
  /** The game was updated while the page was open, so its old files are gone. */
  newVersion: 'A new version is available. Reload to play it.',
  newVersionInGame: 'A new version is available. Save your game, then reload.',
  tryAgain: 'Try again',
  reload: 'Reload',
  backToMenu: 'Back to menu',
  backToMap: 'Back to the map',
} as const;
