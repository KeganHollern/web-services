// What fleets are called. `src/galaxy/fleetName.ts` turns a fleet's id into a
// number and uses it to pick an officer and an ordinal, so the same fleet always
// gets the same name. A fleet that splits off gets an officer of its own.
//
// The two sides build the name differently, and that is the point. A Charter fleet
// is lent to a person, so that everyone knows whom to recall. In the Marshalate it
// says what the fleet is, then who signs for it.
//
// Changing, adding or moving a word renames existing fleets. That is harmless: a
// name is only ever shown, never saved.

export type FleetNameText = {
  readonly officers: readonly string[];
  readonly ordinals: readonly string[];
  readonly name: (words: { readonly officer: string; readonly ordinal: string }) => string;
};

const ORDINALS = [
  'First',
  'Second',
  'Third',
  'Fourth',
  'Fifth',
  'Sixth',
  'Seventh',
  'Eighth',
  'Ninth',
  'Tenth',
];

// The six officers of each side whom the story follows are in twice, so they lead
// four fleets in ten. In this order the fleets a new game starts with belong to
// Halloran and to Reeve.
export const FLEET_NAMES = {
  charter: {
    officers: [
      'Akande',
      'Quispe',
      'Mokoena',
      'Teng',
      'Larkin',
      'Halloran',
      'Akande',
      'Quispe',
      'Mokoena',
      'Teng',
      'Larkin',
      'Halloran',
      'Ashgrove',
      'Dhillon',
      'Eklund',
      'Farrow',
      'Goswami',
      'Ibarra',
      'Kealoha',
      'Lachance',
      'Lindahl',
      'Oduya',
      'Okpara',
      'Prentice',
      'Rourke',
      'Sandberg',
      'Tremblay',
      'Urquhart',
      'Whitlock',
      'Navarro',
    ],
    ordinals: ORDINALS,
    name: ({ officer, ordinal }) => `${officer}’s ${ordinal} Fleet`,
  },
  marshalate: {
    officers: [
      'Reeve',
      'Darzi',
      'Ferreira',
      'Osei',
      'Nakagawa',
      'Pell',
      'Aldana',
      'Dragomir',
      'Escobedo',
      'Fairburn',
      'Gallardo',
      'Hakimi',
      'Reeve',
      'Darzi',
      'Ferreira',
      'Osei',
      'Nakagawa',
      'Pell',
      'Iversen',
      'Kowalik',
      'Lockyer',
      'Mwangi',
      'Nygaard',
      'Oyelaran',
      'Quarshie',
      'Rahimi',
      'Santoso',
      'Umarov',
      'Villar',
      'Zaman',
    ],
    ordinals: ORDINALS,
    name: ({ officer, ordinal }) => `${ordinal} Convoy, ${officer}`,
  },
} as const satisfies Record<string, FleetNameText>;
