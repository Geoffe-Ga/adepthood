import { describe, expect, it } from '@jest/globals';

import type {
  CardMeditationConfig,
  IntervalBellConfig,
  MeditationTimerConfig,
  MetronomeConfig,
  MindfulAnchorConfig,
  RepCounterConfig,
  SenseGroundingConfig,
  TalliedGroundingConfig,
  TarotConfig,
} from '../types';
import { CARD_MEDITATION_CARDS_MAX, CARD_MEDITATION_NAME_MAX } from '../types';
import {
  BPM_MAX,
  BPM_MIN,
  CUSTOM_NAME_MAX,
  DURATION_MAX_MINUTES,
  DURATION_MIN_MINUTES,
  INSTRUCTION_MAX,
  MIN_DURATION_SECONDS_MAX,
  MINDFUL_ANCHOR_OPTIONS_MAX,
  OPTION_DESCRIPTION_MAX,
  OPTION_LABEL_MAX,
  PROMPT_LABEL_MAX,
  TALLIED_CATEGORIES_MAX,
  TALLIED_LABEL_MAX,
  TALLIED_TARGET_MAX,
  UNIT_LABEL_MAX,
  validateCountUp,
  validateCustomName,
  validateIntervalBell,
  validateMeditationTimer,
  validateMetronome,
  validateMindfulAnchor,
  validateModeConfig,
  validateRepCounter,
  validateCardMeditation,
  validateSenseGrounding,
  validateTalliedGrounding,
  validateTarot,
} from '../validation';

describe('validateMeditationTimer', () => {
  const base: MeditationTimerConfig = {
    mode: 'meditation_timer',
    duration_minutes: 10,
  };

  it('accepts a valid duration', () => {
    expect(validateMeditationTimer(base)).toEqual([]);
  });

  it('rejects durations below 0.5', () => {
    expect(validateMeditationTimer({ ...base, duration_minutes: 0 })).toHaveLength(1);
    expect(validateMeditationTimer({ ...base, duration_minutes: 0.4 })[0]).toMatch(/Duration/);
  });

  it('rejects durations above 24h', () => {
    expect(
      validateMeditationTimer({ ...base, duration_minutes: DURATION_MAX_MINUTES + 1 }),
    ).toHaveLength(1);
  });

  it('rejects non-finite durations', () => {
    expect(validateMeditationTimer({ ...base, duration_minutes: Number.NaN })).toHaveLength(1);
  });

  it('accepts the exact 0.5 boundary', () => {
    expect(validateMeditationTimer({ ...base, duration_minutes: DURATION_MIN_MINUTES })).toEqual(
      [],
    );
  });
});

describe('validateCountUp', () => {
  it('accepts null soft cap', () => {
    expect(validateCountUp({ mode: 'count_up', soft_cap_minutes: null })).toEqual([]);
  });

  it('accepts omitted soft cap', () => {
    expect(validateCountUp({ mode: 'count_up' })).toEqual([]);
  });

  it('rejects negative soft cap', () => {
    expect(validateCountUp({ mode: 'count_up', soft_cap_minutes: -1 })).toHaveLength(1);
  });
});

describe('validateMetronome', () => {
  const base: MetronomeConfig = {
    mode: 'metronome',
    bpm: 60,
    timer: { mode: 'meditation_timer', duration_minutes: 10 },
  };

  it('accepts a valid metronome', () => {
    expect(validateMetronome(base)).toEqual([]);
  });

  it('rejects BPM below the floor', () => {
    expect(validateMetronome({ ...base, bpm: BPM_MIN - 1 })[0]).toMatch(/BPM/);
  });

  it('rejects BPM above the ceiling', () => {
    expect(validateMetronome({ ...base, bpm: BPM_MAX + 1 })[0]).toMatch(/BPM/);
  });

  it('rejects non-integer BPM', () => {
    const errors = validateMetronome({ ...base, bpm: 60.5 });
    expect(errors.some((e) => e.includes('whole'))).toBe(true);
  });

  it('aggregates inner-timer errors', () => {
    expect(
      validateMetronome({ ...base, timer: { mode: 'meditation_timer', duration_minutes: 0 } }),
    ).toHaveLength(1);
  });
});

describe('validateIntervalBell', () => {
  const evenBase: IntervalBellConfig = {
    mode: 'interval_bell',
    duration_minutes: 20,
    interval_minutes: 5,
    cue_offsets_minutes: null,
    bell_tone: 'tibetan_bell',
  };

  it('accepts even-interval config', () => {
    expect(validateIntervalBell(evenBase)).toEqual([]);
  });

  it('rejects interval ≥ duration', () => {
    expect(validateIntervalBell({ ...evenBase, interval_minutes: 20 })[0]).toMatch(/less than/);
  });

  it('rejects setting both interval and offsets with a "not both" message', () => {
    expect(validateIntervalBell({ ...evenBase, cue_offsets_minutes: [5] })[0]).toMatch(/not both/i);
  });

  it('rejects setting neither interval nor offsets with a "select one" message', () => {
    expect(
      validateIntervalBell({
        ...evenBase,
        interval_minutes: null,
        cue_offsets_minutes: null,
      })[0],
    ).toMatch(/choose/i);
  });

  it('accepts custom offsets within duration', () => {
    expect(
      validateIntervalBell({
        ...evenBase,
        interval_minutes: null,
        cue_offsets_minutes: [3, 7, 12],
      }),
    ).toEqual([]);
  });

  it('rejects offsets outside (0, duration]', () => {
    expect(
      validateIntervalBell({
        ...evenBase,
        interval_minutes: null,
        cue_offsets_minutes: [0, 30],
      })[0],
    ).toMatch(/after the start/);
  });

  it('rejects empty offset list', () => {
    expect(
      validateIntervalBell({
        ...evenBase,
        interval_minutes: null,
        cue_offsets_minutes: [],
      })[0],
    ).toMatch(/at least one bell/i);
  });

  it('rejects unknown bell tone', () => {
    const errors = validateIntervalBell({
      ...evenBase,
      bell_tone: 'kazoo' as IntervalBellConfig['bell_tone'],
    });
    expect(errors.some((e) => e.includes('Unknown bell sound'))).toBe(true);
  });
});

describe('validateRepCounter', () => {
  const base: RepCounterConfig = {
    mode: 'rep_counter',
    target_reps: 108,
    unit_label: 'breaths',
    time_cap_minutes: null,
  };

  it('accepts a valid rep counter', () => {
    expect(validateRepCounter(base)).toEqual([]);
  });

  it('rejects zero reps', () => {
    expect(validateRepCounter({ ...base, target_reps: 0 })[0]).toMatch(/Target reps/);
  });

  it('rejects fractional reps', () => {
    expect(validateRepCounter({ ...base, target_reps: 1.5 })[0]).toMatch(/whole/);
  });

  it('rejects blank unit label', () => {
    expect(validateRepCounter({ ...base, unit_label: '   ' })[0]).toMatch(/what you're counting/i);
  });

  it('rejects oversize unit label', () => {
    expect(validateRepCounter({ ...base, unit_label: 'a'.repeat(UNIT_LABEL_MAX + 1) })[0]).toMatch(
      new RegExp(`${UNIT_LABEL_MAX} characters or fewer`),
    );
  });

  it('validates the optional time cap', () => {
    expect(validateRepCounter({ ...base, time_cap_minutes: -1 })).toHaveLength(1);
    expect(validateRepCounter({ ...base, time_cap_minutes: 30 })).toEqual([]);
  });
});

describe('validateSenseGrounding', () => {
  const base: SenseGroundingConfig = {
    mode: 'sense_grounding',
    prompts: [{ sense: 'sight', label: 'Notice 5 colours' }],
  };

  it('accepts a valid sequence', () => {
    expect(validateSenseGrounding(base)).toEqual([]);
  });

  it('rejects empty prompts', () => {
    expect(validateSenseGrounding({ ...base, prompts: [] })[0]).toMatch(/At least one/);
  });

  it('rejects blank labels', () => {
    expect(
      validateSenseGrounding({ ...base, prompts: [{ sense: 'sight', label: '  ' }] })[0],
    ).toMatch(/empty/);
  });

  it('rejects oversize labels', () => {
    expect(
      validateSenseGrounding({
        ...base,
        prompts: [{ sense: 'sight', label: 'x'.repeat(PROMPT_LABEL_MAX + 1) }],
      })[0],
    ).toMatch(new RegExp(`≤ ${PROMPT_LABEL_MAX}`));
  });

  it('rejects unknown sense literals', () => {
    expect(
      validateSenseGrounding({
        ...base,
        prompts: [
          { sense: 'aura' as SenseGroundingConfig['prompts'][number]['sense'], label: 'x' },
        ],
      })[0],
    ).toMatch(/unknown sense/);
  });
});

describe('validateTalliedGrounding', () => {
  const base: TalliedGroundingConfig = {
    mode: 'tallied_grounding',
    rounds: 3,
    categories: [
      { key: 'squares', label: 'a square', target_count: 3 },
      { key: 'circles', label: 'a circle', target_count: 3 },
    ],
  };

  it('accepts a valid config', () => {
    expect(validateTalliedGrounding(base)).toEqual([]);
  });

  it('rejects a round count below 1', () => {
    expect(validateTalliedGrounding({ ...base, rounds: 0 })[0]).toMatch(/Rounds must be/);
  });

  it('rejects a non-integer round count', () => {
    expect(validateTalliedGrounding({ ...base, rounds: 2.5 })[0]).toMatch(/Rounds must be/);
  });

  it('rejects an empty category list', () => {
    expect(validateTalliedGrounding({ ...base, categories: [] })[0]).toMatch(/At least one/);
  });

  it('rejects too many categories', () => {
    const categories = Array.from({ length: TALLIED_CATEGORIES_MAX + 1 }, (_, i) => ({
      key: `cat_${i}`,
      label: `item ${i}`,
      target_count: 1,
    }));
    expect(validateTalliedGrounding({ ...base, categories })[0]).toMatch(/At most/);
  });

  it('rejects keys that break the slug pattern', () => {
    expect(
      validateTalliedGrounding({
        ...base,
        categories: [{ key: 'Bad-Key', label: 'a square', target_count: 3 }],
      })[0],
    ).toMatch(/went wrong/);
  });

  it('rejects blank labels', () => {
    expect(
      validateTalliedGrounding({
        ...base,
        categories: [{ key: 'squares', label: '  ', target_count: 3 }],
      })[0],
    ).toMatch(/label cannot be empty/);
  });

  it('rejects oversize labels', () => {
    expect(
      validateTalliedGrounding({
        ...base,
        categories: [{ key: 'squares', label: 'x'.repeat(TALLIED_LABEL_MAX + 1), target_count: 3 }],
      })[0],
    ).toMatch(new RegExp(`≤ ${TALLIED_LABEL_MAX}`));
  });

  it('rejects a target count outside range', () => {
    expect(
      validateTalliedGrounding({
        ...base,
        categories: [{ key: 'squares', label: 'a square', target_count: TALLIED_TARGET_MAX + 1 }],
      })[0],
    ).toMatch(/target count must be/);
  });

  it('rejects duplicate category keys', () => {
    expect(
      validateTalliedGrounding({
        ...base,
        categories: [
          { key: 'squares', label: 'a square', target_count: 3 },
          { key: 'squares', label: 'a circle', target_count: 3 },
        ],
      }).some((e) => /mixed up with an earlier one/.test(e)),
    ).toBe(true);
  });

  it('dispatches through validateModeConfig', () => {
    expect(validateModeConfig(base)).toEqual([]);
  });
});

describe('validateTarot', () => {
  const base: TarotConfig = {
    mode: 'tarot',
    deck: 'major_arcana',
    per_card_minutes: 5,
    hide_timer_during_meditation: true,
  };

  it('accepts a valid tarot config', () => {
    expect(validateTarot(base)).toEqual([]);
  });

  it('rejects per-card minutes outside range', () => {
    expect(validateTarot({ ...base, per_card_minutes: 0 })).toHaveLength(1);
    expect(validateTarot({ ...base, per_card_minutes: DURATION_MAX_MINUTES + 1 })).toHaveLength(1);
  });

  it('omits per_card_minutes check when undefined', () => {
    const partial: TarotConfig = { mode: 'tarot', deck: 'major_arcana' };
    expect(validateTarot(partial)).toEqual([]);
  });
});

describe('validateCardMeditation', () => {
  const bundled: CardMeditationConfig = {
    mode: 'card_meditation',
    deck_id: 'rws',
    cards: null,
    per_card_minutes: 5,
  };

  it('accepts a valid bundled-deck config', () => {
    expect(validateCardMeditation(bundled)).toEqual([]);
  });

  it('rejects per-card minutes outside range', () => {
    expect(validateCardMeditation({ ...bundled, per_card_minutes: 0 })).toHaveLength(1);
  });

  it('rejects an invalid deck id', () => {
    expect(validateCardMeditation({ ...bundled, deck_id: 'Bad Deck' })[0]).toMatch(
      /deck isn't available/i,
    );
  });

  it('rejects a custom deck with no cards', () => {
    const empty: CardMeditationConfig = { mode: 'card_meditation', deck_id: 'custom', cards: [] };
    expect(validateCardMeditation(empty)[0]).toMatch(/at least one card/i);
    expect(validateCardMeditation({ ...empty, cards: null })[0]).toMatch(/at least one card/i);
  });

  it('accepts a custom deck with a valid card', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [{ name: 'Sunrise', image_asset_key: null, image_uri: null, symbolism: null }],
    };
    expect(validateCardMeditation(config)).toEqual([]);
  });

  it('rejects a custom card with an empty name', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [{ name: '  ', image_asset_key: null, image_uri: null, symbolism: null }],
    };
    expect(validateCardMeditation(config)[0]).toMatch(/name cannot be empty/i);
  });

  it('rejects a custom card whose photo uri uses a network scheme', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [
        { name: 'Web', image_asset_key: null, image_uri: 'https://x/y.png', symbolism: null },
      ],
    };
    expect(validateCardMeditation(config)[0]).toMatch(/web link/i);
  });

  it('accepts a custom card with a device-file photo uri', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [
        { name: 'Photo', image_asset_key: null, image_uri: 'file:///p.jpg', symbolism: null },
      ],
    };
    expect(validateCardMeditation(config)).toEqual([]);
  });

  it('rejects a custom card that sets two image sources', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [
        { name: 'Both', image_asset_key: 'rws/the_fool', image_uri: 'file:///x', symbolism: null },
      ],
    };
    expect(validateCardMeditation(config)[0]).toMatch(/photo or a built-in picture/i);
  });

  it('rejects a custom card with an oversize name', () => {
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: [
        {
          name: 'x'.repeat(CARD_MEDITATION_NAME_MAX + 1),
          image_asset_key: null,
          image_uri: null,
          symbolism: null,
        },
      ],
    };
    expect(validateCardMeditation(config).some((e) => /≤/.test(e))).toBe(true);
  });

  it('rejects a custom deck above the card cap', () => {
    const card = { name: 'c', image_asset_key: null, image_uri: null, symbolism: null };
    const config: CardMeditationConfig = {
      mode: 'card_meditation',
      deck_id: 'custom',
      cards: Array.from({ length: CARD_MEDITATION_CARDS_MAX + 1 }, () => card),
    };
    expect(validateCardMeditation(config).some((e) => /at most/.test(e))).toBe(true);
  });
});

describe('validateMindfulAnchor', () => {
  const base: MindfulAnchorConfig = {
    mode: 'mindful_anchor',
    instruction: 'Rest a bare palm on the grass.',
    min_duration_seconds: 120,
    options: [
      { key: 'grass', label: 'Grass', description: 'A lawn or a verge.' },
      { key: 'soil', label: 'Soil' },
    ],
    require_option_choice: true,
  };

  it('accepts a valid config', () => {
    expect(validateMindfulAnchor(base)).toEqual([]);
  });

  it('accepts a config with no options when no choice is required', () => {
    expect(
      validateMindfulAnchor({
        ...base,
        options: [],
        require_option_choice: false,
      }),
    ).toEqual([]);
  });

  it('rejects an empty instruction', () => {
    expect(validateMindfulAnchor({ ...base, instruction: '   ' })[0]).toMatch(/empty/i);
  });

  it('rejects an oversize instruction', () => {
    expect(
      validateMindfulAnchor({ ...base, instruction: 'x'.repeat(INSTRUCTION_MAX + 1) }),
    ).toEqual([`Instruction must be ≤ ${INSTRUCTION_MAX} characters`]);
  });

  it('rejects a non-integer or out-of-range minimum duration', () => {
    expect(validateMindfulAnchor({ ...base, min_duration_seconds: 12.5 })).toHaveLength(1);
    expect(validateMindfulAnchor({ ...base, min_duration_seconds: -1 })).toHaveLength(1);
    expect(
      validateMindfulAnchor({ ...base, min_duration_seconds: MIN_DURATION_SECONDS_MAX + 1 }),
    ).toHaveLength(1);
  });

  it('rejects too many options', () => {
    const options = Array.from({ length: MINDFUL_ANCHOR_OPTIONS_MAX + 1 }, (_unused, index) => ({
      key: `opt_${index}`,
      label: `Option ${index}`,
    }));
    expect(validateMindfulAnchor({ ...base, options })[0]).toMatch(
      new RegExp(`At most ${MINDFUL_ANCHOR_OPTIONS_MAX}`),
    );
  });

  it('rejects malformed option keys, labels, and descriptions', () => {
    const errors = validateMindfulAnchor({
      ...base,
      options: [
        { key: 'Bad Key', label: 'ok' },
        { key: 'blank', label: '   ' },
        { key: 'long', label: 'x'.repeat(OPTION_LABEL_MAX + 1) },
        { key: 'desc', label: 'ok', description: 'x'.repeat(OPTION_DESCRIPTION_MAX + 1) },
      ],
    });
    expect(errors.some((e) => /Option 1: something went wrong/.test(e))).toBe(true);
    // The malformed key is an internal detail; the reader never sees it.
    expect(errors.some((e) => /Bad Key|slug/.test(e))).toBe(false);
    expect(errors.some((e) => /Option 2: label cannot be empty/.test(e))).toBe(true);
    expect(errors.some((e) => /Option 3: label must be/.test(e))).toBe(true);
    expect(errors.some((e) => /Option 4: description must be/.test(e))).toBe(true);
  });

  it('rejects duplicate option keys', () => {
    expect(
      validateMindfulAnchor({
        ...base,
        options: [
          { key: 'grass', label: 'Grass' },
          { key: 'grass', label: 'More grass' },
        ],
      }),
    ).toContain('Two of these options got mixed up — remove one and add it again');
  });

  it('rejects requiring a choice with no options', () => {
    expect(validateMindfulAnchor({ ...base, options: [], require_option_choice: true })).toContain(
      'Add at least one option when a choice is required',
    );
  });

  it('is reachable through validateModeConfig dispatch', () => {
    expect(validateModeConfig(base)).toEqual([]);
  });
});

describe('validateCustomName', () => {
  it('accepts a normal name', () => {
    expect(validateCustomName('My Morning Sit')).toEqual([]);
  });

  it('rejects an empty/whitespace-only name', () => {
    expect(validateCustomName('')[0]).toMatch(/empty/i);
    expect(validateCustomName('   ')[0]).toMatch(/empty/i);
  });

  it('rejects oversize names', () => {
    expect(validateCustomName('x'.repeat(CUSTOM_NAME_MAX + 1))[0]).toMatch(
      new RegExp(`≤ ${CUSTOM_NAME_MAX}`),
    );
  });

  it('accepts a name at the exact length boundary', () => {
    expect(validateCustomName('x'.repeat(CUSTOM_NAME_MAX))).toEqual([]);
  });
});

describe('validateModeConfig dispatch', () => {
  it('routes by discriminator for each mode', () => {
    expect(validateModeConfig({ mode: 'meditation_timer', duration_minutes: 10 })).toEqual([]);
    expect(validateModeConfig({ mode: 'count_up' })).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'metronome',
        bpm: 60,
        timer: { mode: 'meditation_timer', duration_minutes: 10 },
      }),
    ).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'interval_bell',
        duration_minutes: 20,
        interval_minutes: 5,
        cue_offsets_minutes: null,
        bell_tone: 'tibetan_bell',
      }),
    ).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'rep_counter',
        target_reps: 10,
        unit_label: 'reps',
      }),
    ).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'sense_grounding',
        prompts: [{ sense: 'taste', label: '1 thing' }],
      }),
    ).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'tarot',
        deck: 'major_arcana',
        per_card_minutes: 5,
      }),
    ).toEqual([]);
    expect(
      validateModeConfig({
        mode: 'card_meditation',
        deck_id: 'rws',
        cards: null,
      }),
    ).toEqual([]);
  });
});
