import { describe, expect, it } from '@jest/globals';

import { withCurrentBells } from '../bellConfig';
import {
  BELL_DESCRIPTIONS,
  BELL_LABELS,
  BELL_LENGTH_SECONDS,
  BELL_SOUNDS,
  DEFAULT_BELL_SOUND,
  LEGACY_BELL_SOUNDS,
  isBellSound,
  resolveBellSound,
} from '../bells';
import { scheduledCues } from '../cues';
import type { IntervalBellConfig, MetronomeConfig, ModeConfig } from '../types';
import { validateCardMeditation, validateMeditationTimer, validateTarot } from '../validation';

describe('bell library', () => {
  it('offers five bells, each with a label, a description and a length', () => {
    expect(BELL_SOUNDS).toHaveLength(5);
    for (const bell of BELL_SOUNDS) {
      expect(BELL_LABELS[bell].length).toBeGreaterThan(0);
      expect(BELL_DESCRIPTIONS[bell].length).toBeGreaterThan(0);
      expect(BELL_LENGTH_SECONDS[bell]).toBeGreaterThan(0);
    }
  });

  it('keeps no synthesized tone among the bells', () => {
    expect(BELL_SOUNDS).not.toContain('bowl');
    expect(BELL_SOUNDS).not.toContain('chime');
  });

  it('defaults every place to a real bell', () => {
    for (const bell of Object.values(DEFAULT_BELL_SOUND)) expect(isBellSound(bell)).toBe(true);
  });
});

describe('resolveBellSound', () => {
  it.each([...BELL_SOUNDS])('keeps a current bell (%s) as it is', (bell) => {
    expect(resolveBellSound(bell, 'end')).toBe(bell);
  });

  it('maps each retired tone to its successor', () => {
    expect(resolveBellSound('bowl', 'interval')).toBe('tibetan_bell');
    expect(resolveBellSound('chime', 'interval')).toBe('tingsha');
    expect(resolveBellSound('gong', 'interval')).toBe('gong');
    for (const successor of Object.values(LEGACY_BELL_SOUNDS)) {
      expect(isBellSound(successor)).toBe(true);
    }
  });

  it.each([undefined, null, 42, 'kazoo', ''])(
    "falls back to the place's default for %p",
    (value) => {
      expect(resolveBellSound(value, 'start')).toBe(DEFAULT_BELL_SOUND.start);
      expect(resolveBellSound(value, 'end')).toBe(DEFAULT_BELL_SOUND.end);
    },
  );
});

describe('withCurrentBells', () => {
  it('returns an up-to-date config as the very same object', () => {
    const config: ModeConfig = { mode: 'meditation_timer', duration_minutes: 10 };
    expect(withCurrentBells(config)).toBe(config);
  });

  it('rewrites every retired bell field, and nothing else', () => {
    const legacy = {
      mode: 'interval_bell',
      duration_minutes: 20,
      interval_minutes: 5,
      bell_tone: 'bowl',
      end_bell_sound: 'chime',
    } as unknown as IntervalBellConfig;
    expect(withCurrentBells(legacy)).toEqual({
      mode: 'interval_bell',
      duration_minutes: 20,
      interval_minutes: 5,
      bell_tone: 'tibetan_bell',
      end_bell_sound: 'tingsha',
    });
  });

  it("reaches into a metronome's timer", () => {
    const legacy = {
      mode: 'metronome',
      bpm: 60,
      timer: { mode: 'meditation_timer', duration_minutes: 5, start_bell_sound: 'kazoo' },
    } as unknown as MetronomeConfig;
    const current = withCurrentBells(legacy);
    expect(current.timer.start_bell_sound).toBe(DEFAULT_BELL_SOUND.start);
    expect(current.bpm).toBe(60);
  });
});

describe('cues ring the bell each place was given', () => {
  const MIN = 60_000;

  it('meditation timer: start, halfway and end each ring their own choice', () => {
    const cues = scheduledCues({
      mode: 'meditation_timer',
      duration_minutes: 10,
      halfway_bell: true,
      start_bell_sound: 'gong',
      halfway_bell_sound: 'singing_bowl',
      end_bell_sound: 'tingsha',
    });
    expect(cues.map((cue) => [cue.kind, cue.bell])).toEqual([
      ['start_bell', 'gong'],
      ['halfway_bell', 'singing_bowl'],
      ['end_bell', 'tingsha'],
    ]);
  });

  it('interval bell: opening, strikes and closing ring their own choices', () => {
    const cues = scheduledCues({
      mode: 'interval_bell',
      duration_minutes: 10,
      interval_minutes: 5,
      bell_tone: 'gong',
      start_bell_sound: 'tingsha',
      end_bell_sound: 'meditation_bell',
    });
    expect(cues.map((cue) => [cue.atMs, cue.kind, cue.bell])).toEqual([
      [0, 'start_bell', 'tingsha'],
      [5 * MIN, 'interval_bell', 'gong'],
      [10 * MIN, 'end_bell', 'meditation_bell'],
    ]);
  });

  it('a saved config naming a retired tone still rings', () => {
    const cues = scheduledCues({
      mode: 'interval_bell',
      duration_minutes: 10,
      interval_minutes: 5,
      bell_tone: 'bowl',
    } as unknown as IntervalBellConfig);
    expect(cues.find((cue) => cue.kind === 'interval_bell')?.bell).toBe('tibetan_bell');
  });

  it('tarot and card meditation close on the chosen bell', () => {
    expect(
      scheduledCues({ mode: 'tarot', deck: 'major_arcana', end_bell_sound: 'gong' })[0]?.bell,
    ).toBe('gong');
    expect(
      scheduledCues({ mode: 'card_meditation', deck_id: 'rws', end_bell_sound: 'tingsha' })[0]
        ?.bell,
    ).toBe('tingsha');
  });
});

describe('validation rejects a bell the library lacks', () => {
  const kazoo = 'kazoo' as never;

  it('in a meditation timer', () => {
    expect(
      validateMeditationTimer({
        mode: 'meditation_timer',
        duration_minutes: 10,
        halfway_bell_sound: kazoo,
      }),
    ).toContain('Unknown bell sound');
  });

  it('in tarot and card meditation', () => {
    expect(validateTarot({ mode: 'tarot', deck: 'major_arcana', end_bell_sound: kazoo })).toContain(
      'Unknown bell sound',
    );
    expect(
      validateCardMeditation({ mode: 'card_meditation', deck_id: 'rws', end_bell_sound: kazoo }),
    ).toContain('Unknown bell sound');
  });

  it('accepts every current bell', () => {
    for (const bell of BELL_SOUNDS) {
      expect(
        validateMeditationTimer({
          mode: 'meditation_timer',
          duration_minutes: 10,
          start_bell_sound: bell,
          halfway_bell_sound: bell,
          end_bell_sound: bell,
        }),
      ).toEqual([]);
    }
  });
});
