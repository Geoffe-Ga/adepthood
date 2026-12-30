// The bell library: five recorded bells that any bell in a practice can ring.
//
// Before this, the app synthesized six fixed timbres in code (`bellSynth.ts`,
// #1419) and offered three of them ("bowl", "chime", "gong") for interval
// strikes only. The owner asked on 2026-12-23 for real recordings instead, all
// five selectable, with a preview, at every place a bell rings. The recordings
// and their licences are listed in `frontend/assets/sounds/bells/CREDITS.md`.
//
// Mirrors `BellSound` and `LEGACY_BELL_SOUNDS` in
// `backend/src/schemas/practice_mode_config.py`; the backend is the source of
// truth for stored configs, this module for what the app plays.

/** Every bell the app can ring, in the order the picker lists them. */
export const BELL_SOUNDS = [
  'meditation_bell',
  'tibetan_bell',
  'tingsha',
  'gong',
  'singing_bowl',
] as const;

export type BellSound = (typeof BELL_SOUNDS)[number];

/** Where in a practice a bell rings. Each place has its own default bell. */
export type BellPlace = 'start' | 'halfway' | 'interval' | 'end';

/** The bell each place rings until the user picks another. */
export const DEFAULT_BELL_SOUND: Readonly<Record<BellPlace, BellSound>> = {
  // The small meditation bell is the classic call to begin.
  start: 'meditation_bell',
  // The shortest recording: a marker that ends nothing.
  halfway: 'tingsha',
  // Lighter than the bowl, so a strike reads as "still sitting", not "done".
  interval: 'tibetan_bell',
  // The deepest, longest ring closes the sit, and differs from every other
  // default so "was that an interval or the end?" is never a question.
  end: 'singing_bowl',
};

/** Picker copy for each bell. */
export const BELL_LABELS: Readonly<Record<BellSound, string>> = {
  meditation_bell: 'Meditation bell',
  tibetan_bell: 'Tibetan bell',
  tingsha: 'Tingsha',
  gong: 'Gong',
  singing_bowl: 'Singing bowl',
};

/** One line under each bell in the picker. */
export const BELL_DESCRIPTIONS: Readonly<Record<BellSound, string>> = {
  meditation_bell: 'A small bell, bright and clear, about 30 seconds of ring',
  tibetan_bell: 'A warm temple bell, about 15 seconds',
  tingsha: 'Two small cymbals, light and quick, about 8 seconds',
  gong: 'A deep, full gong, about 27 seconds',
  singing_bowl: 'A low Tibetan bowl with a long hum, about 20 seconds',
};

/**
 * Length of each recording in seconds. Lets a bell that is still ringing when
 * its session closes finish its ring instead of being cut off, even on a
 * platform that has not reported the player's own duration yet.
 * `bellAssets.test.ts` holds these to the bundled files.
 */
export const BELL_LENGTH_SECONDS: Readonly<Record<BellSound, number>> = {
  meditation_bell: 30.1,
  tibetan_bell: 14.8,
  tingsha: 8.2,
  gong: 27.5,
  singing_bowl: 20.5,
};

/**
 * The three synthesized tones saved configs may still name. They no longer
 * exist, so each maps to the recording nearest its role: "bowl" was the
 * shipped interval default rather than a choice most people made, so it takes
 * the new interval default; "chime" and "gong" were deliberate picks and keep
 * their character. "gong" is also a current bell, so it needs no entry.
 */
export const LEGACY_BELL_SOUNDS: Readonly<Record<string, BellSound>> = {
  bowl: 'tibetan_bell',
  chime: 'tingsha',
};

export function isBellSound(value: unknown): value is BellSound {
  return typeof value === 'string' && (BELL_SOUNDS as readonly string[]).includes(value);
}

/**
 * The bell a stored value means: itself if current, its successor if it names
 * a retired synthesized tone, else the place's default. Never throws, so a
 * config saved by an older or newer build still rings.
 */
export function resolveBellSound(value: unknown, place: BellPlace): BellSound {
  if (isBellSound(value)) return value;
  if (typeof value === 'string') {
    const successor = LEGACY_BELL_SOUNDS[value];
    if (successor !== undefined) return successor;
  }
  return DEFAULT_BELL_SOUND[place];
}
