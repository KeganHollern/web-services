// Pieces of real recordings that the recipes use: a forging hammer, scrap steel,
// fireworks and a time clock. All from the museum project "Work With Sounds", CC BY 4.0. The
// makers' wording is in `licences.txt` beside the finished sounds.
//
// The originals are not in this repo. Download them from the addresses below into one folder. The
// script stops if a file is not exactly the one that was checked.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decode, middle, sha256 } from './dsp.mjs';

const COMMONS = 'https://upload.wikimedia.org/wikipedia/commons/';

const FILES = {
  hammer: {
    name: 'WWS_MechanicalspringhammerATLAS4large.ogg',
    folder: 'e/e5/',
    sha256: 'f7117e1575b5f44019004dd521eee1a729743bf2d06451eaf941b7ba48ad20df',
  },
  scrap: {
    name: 'WWS_Emptyingsteelscrapfromatruck.ogg',
    folder: '5/5a/',
    sha256: '65eac1717417416eba84e86271cb41f87ca741e6e07207bf869e3486dc976c29',
  },
  fireworks: {
    name: 'WWS_Fireworks.ogg',
    folder: '8/86/',
    sha256: '6df27a1a32f9b5f343f465b217bc9bd587345888c89899d62d8f2824e4b4c75c',
  },
  clock: {
    name: 'WWS_Clocking-inmachine.ogg',
    folder: 'f/f0/',
    sha256: '937d02b23094377a584aaacd232c94ab9f689439300351a60a82eb69a8c4440d',
  },
};

/** Gives a function that cuts out `seconds` of a recording, from `at` on, as one channel. */
export function recordings(folder) {
  const checked = new Set();
  return (key, at, seconds) => {
    const { name, folder: from, sha256: expected } = FILES[key];
    const path = join(folder, name);
    if (!checked.has(key)) {
      if (!existsSync(path))
        throw new Error(`Missing: ${path}\nGet it from ${COMMONS}${from}${name}`);
      if (sha256(readFileSync(path)) !== expected) throw new Error(`Not the checked file: ${path}`);
      checked.add(key);
    }
    return middle(decode(path, [at, at + seconds]));
  };
}
