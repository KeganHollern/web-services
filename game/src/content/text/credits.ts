// The credits screen. What it lists comes from `content/credits.ts`.

export const CREDITS_SCREEN = {
  madeBy: 'Made by Kegan Hollern',
  /** Opens the file with the full texts. */
  licenseTexts: 'Full license texts',
  loading: 'Loading...',
  failed: 'The credits could not be loaded. Reload the page to try again.',
} as const;

export const CREDIT_GROUPS = {
  music: 'Music',
  sounds: 'Sounds',
  pictures: 'Pictures',
  software: 'Software',
} as const;
