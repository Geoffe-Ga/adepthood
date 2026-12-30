import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from '@jest/globals';

import { BELL_LENGTH_SECONDS, BELL_SOUNDS, type BellSound } from '../../bells';

/**
 * The bundled bell files themselves, read off disk.
 *
 * #1419 shipped six 0-byte `bell-*.mp3` files that resolved, built players
 * and played silence, and every test stayed green because none of them ever
 * opened a file. These do: each bell must be a real MPEG audio stream of the
 * length the app plans around, and the folder must hold exactly the five.
 */

// __dirname -> frontend/src/features/Practice/engine/adapters/__tests__
const BELLS_DIR = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
  'assets',
  'sounds',
  'bells',
);

const FILE_FOR: Readonly<Record<BellSound, string>> = {
  meditation_bell: 'meditation-bell.mp3',
  tibetan_bell: 'tibetan-bell.mp3',
  tingsha: 'tingsha.mp3',
  gong: 'gong.mp3',
  singing_bowl: 'singing-bowl.mp3',
};

/** Under this a file cannot hold seconds of 96 kbps audio; over it the app bloats. */
const MIN_BYTES = 50 * 1024;
const MAX_BYTES = 600 * 1024;
/** How far the measured length may drift from BELL_LENGTH_SECONDS. */
const LENGTH_TOLERANCE_SECONDS = 0.5;

// MPEG-1 Layer III frame header tables (ISO/IEC 11172-3).
const BITRATES_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const SAMPLE_RATES_HZ = [44_100, 48_000, 32_000];
const SAMPLES_PER_FRAME = 1152;
const FRAME_SYNC = 0xff;
const FRAME_SYNC_MASK = 0xe0;
const MPEG1_LAYER3 = 0x1a; // version bits 11 (MPEG-1), layer bits 01 (Layer III)
const HEADER_BYTES = 4;

interface Stream {
  frames: number;
  seconds: number;
}

/** Walk the file frame by frame; throws at the first byte that is not a frame. */
function readMp3(bytes: Buffer): Stream {
  let at = 0;
  let frames = 0;
  let seconds = 0;
  while (at + HEADER_BYTES <= bytes.length) {
    const b1 = bytes[at + 1] ?? 0;
    const b2 = bytes[at + 2] ?? 0;
    if (bytes[at] !== FRAME_SYNC || (b1 & FRAME_SYNC_MASK) !== FRAME_SYNC_MASK) {
      throw new Error(`no MPEG frame at byte ${at}`);
    }
    if ((b1 & 0x1e) !== MPEG1_LAYER3) throw new Error(`not MPEG-1 Layer III at byte ${at}`);
    const bitrate = BITRATES_KBPS[b2 >> 4];
    const sampleRate = SAMPLE_RATES_HZ[(b2 >> 2) & 0x03];
    if (!bitrate || !sampleRate) throw new Error(`bad frame header at byte ${at}`);
    const padding = (b2 >> 1) & 0x01;
    at += Math.floor((144 * bitrate * 1000) / sampleRate) + padding;
    frames += 1;
    seconds += SAMPLES_PER_FRAME / sampleRate;
  }
  return { frames, seconds };
}

describe('bundled bell recordings', () => {
  it('holds exactly the five bells and their credits', () => {
    expect(readdirSync(BELLS_DIR).sort()).toEqual(
      [...Object.values(FILE_FOR), 'CREDITS.md'].sort(),
    );
    expect(Object.keys(FILE_FOR).sort()).toEqual([...BELL_SOUNDS].sort());
  });

  it.each([...BELL_SOUNDS])('%s is a real MP3 of the length the app plans for', (bell) => {
    const file = path.join(BELLS_DIR, FILE_FOR[bell]);
    const size = statSync(file).size;
    expect(size).toBeGreaterThan(MIN_BYTES);
    expect(size).toBeLessThan(MAX_BYTES);

    const stream = readMp3(readFileSync(file));
    // The first frame may be the encoder's Xing/LAME tag, which carries no audio.
    expect(stream.frames).toBeGreaterThan(1);
    expect(Math.abs(stream.seconds - BELL_LENGTH_SECONDS[bell])).toBeLessThan(
      LENGTH_TOLERANCE_SECONDS,
    );
  });

  it('credits every bell with its source page and licence', () => {
    const credits = readFileSync(path.join(BELLS_DIR, 'CREDITS.md'), 'utf8');
    for (const file of Object.values(FILE_FOR)) {
      const section = credits.split('\n## ').find((block) => block.includes(`\`${file}\``));
      expect(section).toBeDefined();
      expect(section).toMatch(/https:\/\/freesound\.org\//);
      expect(section).toMatch(/CC0 1\.0/);
    }
  });
});
