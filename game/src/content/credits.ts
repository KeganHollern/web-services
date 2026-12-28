// The credits: everything the game ships that somebody made, put together from the
// lists that say where each file comes from. Nothing is written down twice, so a new
// track or picture shows up by itself. `tests/credits.test.ts` checks that no shipped
// file is left out.
//
// Loaded only when the credits screen opens.

import { BACKDROPS } from './backdrops/pictures';
import { MUSIC } from './music';
import { LICENCES, type Origin } from './music/origin';
import { PICTURES } from './pictures/origin';
import { LICENSE_TEXTS, SOFTWARE } from './software/origin';
import { SOUNDS } from './sounds';
import { CREDIT_GROUPS } from './text/credits';

export type Credit = {
  readonly title: string;
  readonly by: string;
  /** The page it comes from. Our own work has none. */
  readonly source?: string;
  readonly licence?: { readonly name: string; readonly url?: string };
  readonly changed?: string;
};

export type CreditGroup = {
  readonly title: string;
  /** A file in the game's folder with the full licence texts. */
  readonly licenceTexts?: string;
  readonly credits: readonly Credit[];
};

type Made = { readonly title: string; readonly origin: Origin };

/** `null`: nobody knows where it comes from. The test doesn't let that through. */
export function creditFor({ title, origin }: Made): Credit | null {
  if (origin.licence === null) return null;
  if (origin.licence === 'own') return { title, by: origin.maker };
  return {
    title: origin.title,
    by:
      origin.composer === undefined
        ? origin.maker
        : `${origin.composer}, played by ${origin.maker}`,
    source: origin.source,
    licence: LICENCES[origin.licence],
    changed: origin.changed,
  };
}

/** Each work once (many sounds come from one recording), and our own at the end. */
function credits(made: readonly Made[]): readonly Credit[] {
  const found = made.map(creditFor).filter((credit) => credit !== null);
  const once = [...new Map(found.map((credit) => [JSON.stringify(credit), credit])).values()];
  const isOurs = (credit: Credit): boolean => credit.source === undefined;
  return [...once.filter((credit) => !isOurs(credit)), ...once.filter(isOurs)];
}

const backdrops = (): readonly Made[] => {
  const count = new Map<Origin, number>();
  for (const { origin } of BACKDROPS) count.set(origin, (count.get(origin) ?? 0) + 1);
  return [...count].map(([origin, n]) => ({ title: `${n} battle pictures`, origin }));
};

export const CREDITS: readonly CreditGroup[] = [
  {
    title: CREDIT_GROUPS.music,
    credits: credits(Object.values(MUSIC).flatMap((mood) => mood.tracks)),
  },
  {
    title: CREDIT_GROUPS.sounds,
    credits: credits(
      Object.values(SOUNDS)
        .flatMap((group) => Object.values(group))
        .flatMap(({ title, origins }) => origins.map((origin) => ({ title, origin }))),
    ),
  },
  { title: CREDIT_GROUPS.pictures, credits: credits([...PICTURES, ...backdrops()]) },
  {
    title: CREDIT_GROUPS.software,
    licenceTexts: LICENSE_TEXTS,
    credits: SOFTWARE.map(({ title, maker, source, licence }) => ({
      title,
      by: maker,
      source,
      licence: { name: licence },
    })),
  },
];
