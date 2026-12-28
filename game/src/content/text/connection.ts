// Playing together: opening and joining a game, and what happens to the line.

/** The small sign at the edge of the screen while the other player's game lags behind. */
export const LINK = {
  stalled: 'Waiting for the other player',
  catchingUp: 'Catching up with the other player',
} as const;

/** The player who opens the game waits here. */
export const HOSTING = {
  title: 'Host Multiplayer',
  opening: 'Opening a room…',
  waiting: 'Send the link or the code to the other player. The game starts when they join.',
  copyLink: 'Copy invite link',
  copyCode: 'Copy room code',
  copied: 'Copied',
  copyFailed: 'Copying failed',
  connecting: 'The other player is joining…',
  connected: 'Connected. Starting…',
  failed: 'The connection failed. Try again.',
} as const;

/** The player who joins types a code, then sees what was chosen for them. */
export const JOINING = {
  title: 'Join Multiplayer',
  codeHint: 'ROOM CODE',
  confirmTitle: 'Joining Game',
  era: 'Game',
  host: 'Host',
  you: 'You',
  connecting: 'Connecting to the host…',
  lostTitle: 'Connection Lost',
} as const;

/** The line broke during a game, by reason. */
export const CONNECTION_LOST = {
  remote: {
    headline: 'Connection lost',
    detail: 'The other player has left.',
  },
  'transport-error': {
    headline: 'Connection lost',
    detail: 'The connection to the other player was lost.',
  },
  local: {
    headline: 'Disconnected',
    detail: 'The game has ended.',
  },
} as const;

export const AUTOSAVE_NOTE = 'Your game was saved automatically.';
