// The ordinary English plural, for ship names in a sentence: three Witnesses, two
// Mattocks. A ship whose plural isn't regular would need its own word instead.

export const plural = (noun: string): string =>
  /(?:s|x|z|ch|sh)$/i.test(noun)
    ? `${noun}es`
    : /[^aeiou]y$/i.test(noun)
      ? `${noun.slice(0, -1)}ies`
      : `${noun}s`;

/** With its article: a Witness, an Assize. */
export const withA = (noun: string): string => `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
