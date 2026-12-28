// Parts of a battle that several pictures use.

/** A shot on its way from one place to another. `t` is how far it has come, 0 to 1. */
export const shot = (side, from, to, t, look) => ({
  side,
  at: from.map((v, i) => v + (to[i] - v) * t),
  way: from.map((v, i) => to[i] - v),
  ...look,
});

/** A fight so far away that its ships are only a few pixels long. */
export function skirmish({ at, spread, ships, shots, flashes, seed }) {
  let a = seed * 48271;
  const random = () => (a = (a * 48271) % 2147483647) / 2147483647;
  const near = () => at.map((v, i) => v + (random() + random() - 1) * spread[i]);
  const fleet = Array.from({ length: ships }, (_, i) => {
    const charter = i % 2 === 0;
    const place = near();
    // The Charter comes from the left.
    place[0] += (charter ? -0.3 : 0.3) * spread[0];
    return {
      side: charter ? 'charter' : 'marshalate',
      class: ['destroyer', 'cruiser', 'frigate'][i % 3],
      at: place,
      yaw: (charter ? -90 : 90) + (random() - 0.5) * 50,
      thrust: 0.6,
    };
  });
  const pick = (charter) => fleet[Math.floor((random() * ships) / 2) * 2 + (charter ? 0 : 1)].at;
  return {
    ships: fleet,
    shots: Array.from({ length: shots }, () => {
      const charter = random() < 0.5;
      return shot(charter ? 'charter' : 'marshalate', pick(charter), pick(!charter), random(), {
        long: 90,
        width: 1.1,
        power: 16,
      });
    }),
    bursts: Array.from({ length: flashes }, (_, i) => ({
      at: fleet[Math.floor(random() * ships)].at,
      size: 12 + 22 * random(),
      age: 0.05 + 0.2 * random(),
      heat: 8,
      seed: i * 3 + seed,
    })),
  };
}
