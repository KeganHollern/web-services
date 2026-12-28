// Where a file comes from and what its maker allows. The credits screen
// (`content/credits.ts`) and its test read this, so write down only what you have
// seen for yourself. The texts are shown to players.

/** Licences that let us publish a file. Add one only after reading its text. */
export const LICENCES = {
  own: { name: 'Made for this game', url: null },
  'cc0-1.0': {
    name: 'CC0 1.0',
    url: 'https://creativecommons.org/publicdomain/zero/1.0/',
  },
  'cc-by-4.0': {
    // Kevin MacLeod asks for these words, and they are true for everyone else.
    name: 'Licensed under Creative Commons: By Attribution 4.0',
    url: 'https://creativecommons.org/licenses/by/4.0/',
  },
  'public-domain-mark-1.0': {
    name: 'Public domain',
    url: 'https://creativecommons.org/publicdomain/mark/1.0/',
  },
} as const satisfies Record<string, { readonly name: string; readonly url: string | null }>;

export type LicenceId = keyof typeof LICENCES;

type WebAddress = `https://${string}`;

export type Origin =
  | {
      /** `null`: not known, so the file must not be published. */
      readonly licence: null;
      readonly maker?: string;
      readonly source?: string;
    }
  | {
      readonly licence: 'own';
      /** How it was made. */
      readonly maker: string;
      /** The script or folder in this repo that the file was made with. */
      readonly source: string;
    }
  | {
      readonly licence: Exclude<LicenceId, 'own'>;
      /** What the work is called at its source. */
      readonly title: string;
      /** Who wrote it, if `maker` only plays it. */
      readonly composer?: string;
      /** Who made it, the way they ask to be named. With a composer: "played by ...". */
      readonly maker: string;
      /** The page where the work and its licence can be found. */
      readonly source: WebAddress;
      /** What we did to it. CC BY wants this said. */
      readonly changed: string;
    };

/** For a file nobody can account for. It has to be replaced. */
export const UNKNOWN_ORIGIN: Origin = { licence: null };
