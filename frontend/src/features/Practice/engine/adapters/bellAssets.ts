// One require() per bundled bell. Metro bundles only string-literal require
// paths, so this map is written out rather than built from a loop.
//
// Sources, authors and licences: `frontend/assets/sounds/bells/CREDITS.md`.
// `bellAssets.test.ts` checks every file is a real, audible MP3 of the length
// `BELL_LENGTH_SECONDS` claims, which is the check #1419's six 0-byte
// placeholders never had.

import type { BellSound } from '../bells';

/** What `createAudioPlayer` accepts for a bundled file: Metro's asset id. */
export type BellAssetSource = number;

export const BELL_ASSETS: Readonly<Record<BellSound, BellAssetSource>> = {
  meditation_bell: require('../../../../../assets/sounds/bells/meditation-bell.mp3') as number,
  tibetan_bell: require('../../../../../assets/sounds/bells/tibetan-bell.mp3') as number,
  tingsha: require('../../../../../assets/sounds/bells/tingsha.mp3') as number,
  gong: require('../../../../../assets/sounds/bells/gong.mp3') as number,
  singing_bowl: require('../../../../../assets/sounds/bells/singing-bowl.mp3') as number,
};
