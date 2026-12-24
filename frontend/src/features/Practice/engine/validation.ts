// Mirrors the backend Pydantic constraints from
// ``backend/src/schemas/practice_mode_config.py`` so the configurator UI
// can short-circuit save attempts that would round-trip to a 422.  Each
// per-mode validator returns a list of human-readable errors; an empty
// list means the payload is acceptable.

import { BELL_SOUNDS, isBellSound } from './bells';
import type {
  BellSound,
  CardMeditationCard,
  CardMeditationConfig,
  CountUpConfig,
  IntervalBellConfig,
  MeditationTimerConfig,
  MetronomeConfig,
  MindfulAnchorConfig,
  MindfulAnchorOption,
  ModeConfig,
  RandomIntervalBellConfig,
  RepCounterConfig,
  SenseGroundingConfig,
  SenseKind,
  SensePrompt,
  TalliedCategory,
  TalliedGroundingConfig,
  TarotConfig,
} from './types';
import {
  CARD_DECK_ID_PATTERN,
  CARD_IMAGE_URI_PATTERN,
  CARD_MEDITATION_CARDS_MAX,
  CARD_MEDITATION_CUSTOM_DECK_ID,
  CARD_MEDITATION_NAME_MAX,
  CARD_MEDITATION_SYMBOLISM_MAX,
  RANDOM_BELL_INTERVAL_CEILING,
  RANDOM_BELL_MAX_BELLS_CEILING,
  RANDOM_BELL_MAX_INTERVAL_FLOOR,
  RANDOM_BELL_MIN_INTERVAL_FLOOR,
  SECONDS_PER_MINUTE,
} from './types';

export const BPM_MIN = 20;
export const BPM_MAX = 240;
export const DURATION_MIN_MINUTES = 0.5;
export const DURATION_MAX_MINUTES = 24 * 60;
export const PROMPT_LABEL_MAX = 255;
export const UNIT_LABEL_MAX = 64;
export const TARGET_REPS_MIN = 1;
/** Mirrors the backend ``UserPractice.custom_name`` column (ritual-03). */
export const CUSTOM_NAME_MAX = 255;

/** Tallied-grounding bounds — mirror ``practice_mode_config.py``. */
export const TALLIED_ROUNDS_MIN = 1;
export const TALLIED_ROUNDS_MAX = 10;
export const TALLIED_CATEGORIES_MIN = 1;
export const TALLIED_CATEGORIES_MAX = 12;
export const TALLIED_TARGET_MIN = 1;
export const TALLIED_TARGET_MAX = 20;
export const TALLIED_KEY_MAX = 64;
export const TALLIED_LABEL_MAX = 255;
export const TALLIED_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

// Mirror ``backend/src/schemas/practice_mode_config.py`` mindful-anchor caps.
export const INSTRUCTION_MAX = 500;
export const MIN_DURATION_SECONDS_MAX = 3_600;
export const MINDFUL_ANCHOR_OPTIONS_MAX = 20;
export const OPTION_KEY_MAX = 64;
export const OPTION_LABEL_MAX = 255;
export const OPTION_DESCRIPTION_MAX = 500;
export const OPTION_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

export const ALLOWED_SENSES: readonly SenseKind[] = ['sight', 'touch', 'hearing', 'smell', 'taste'];

/** Every bell a config may name; mirrors the backend ``BellSound`` literal. */
export const ALLOWED_BELL_SOUNDS = BELL_SOUNDS;

function pushIfOutOfDurationRange(
  errors: string[],
  field: string,
  value: number,
  min: number = DURATION_MIN_MINUTES,
): void {
  if (!Number.isFinite(value) || value < min || value > DURATION_MAX_MINUTES) {
    errors.push(`${field} must be between ${min} and ${DURATION_MAX_MINUTES} minutes`);
  }
}

export function validateMeditationTimer(config: MeditationTimerConfig): string[] {
  const errors: string[] = [];
  pushIfOutOfDurationRange(errors, 'Duration', config.duration_minutes);
  errors.push(
    ...checkBellSounds([config.start_bell_sound, config.halfway_bell_sound, config.end_bell_sound]),
  );
  return errors;
}

export function validateCountUp(config: CountUpConfig): string[] {
  const errors: string[] = [];
  if (config.soft_cap_minutes !== undefined && config.soft_cap_minutes !== null) {
    pushIfOutOfDurationRange(errors, 'Soft cap', config.soft_cap_minutes);
  }
  return errors;
}

export function validateMetronome(config: MetronomeConfig): string[] {
  const errors: string[] = [];
  if (!Number.isFinite(config.bpm) || config.bpm < BPM_MIN || config.bpm > BPM_MAX) {
    errors.push(`BPM must be between ${BPM_MIN} and ${BPM_MAX}`);
  }
  if (!Number.isInteger(config.bpm)) {
    errors.push('BPM must be a whole number');
  }
  errors.push(...validateMeditationTimer(config.timer));
  return errors;
}

function checkOffsetList(offsets: readonly number[], duration: number): string[] {
  const errors: string[] = [];
  if (offsets.length === 0) {
    errors.push('Add at least one bell time');
  }
  for (const offset of offsets) {
    if (!Number.isFinite(offset) || offset <= 0 || offset > duration) {
      errors.push('Each bell time has to be after the start and no later than the end');
      break;
    }
  }
  return errors;
}

function checkIntervalSpacing(interval: number, duration: number): string[] {
  if (!Number.isFinite(interval) || interval < DURATION_MIN_MINUTES) {
    return [`Interval must be at least ${DURATION_MIN_MINUTES} minute(s)`];
  }
  if (interval >= duration) {
    return ['Interval must be less than total duration'];
  }
  return [];
}

/** Reject any bell field that names a bell the library does not hold. */
function checkBellSounds(values: readonly (BellSound | undefined)[]): string[] {
  return values.every((value) => value === undefined || isBellSound(value))
    ? []
    : ['Unknown bell sound'];
}

export function validateIntervalBell(config: IntervalBellConfig): string[] {
  const errors: string[] = [];
  pushIfOutOfDurationRange(errors, 'Duration', config.duration_minutes);
  const interval = config.interval_minutes ?? null;
  const offsets = config.cue_offsets_minutes ?? null;
  // The two spacing strategies are mutually exclusive (mirrors the Pydantic
  // model_validator in ``backend/src/schemas/practice_mode_config.py``).
  // Split the two violation classes so the surfaced error tells the user
  // which side of the constraint they tripped.
  if (interval === null && offsets === null) {
    errors.push('Choose how the bells are spaced: evenly, or at times you pick');
    return errors;
  }
  if (interval !== null && offsets !== null) {
    errors.push('Pick evenly spaced bells or your own bell times — not both');
    return errors;
  }
  if (interval !== null) {
    errors.push(...checkIntervalSpacing(interval, config.duration_minutes));
  } else if (offsets !== null) {
    errors.push(...checkOffsetList(offsets, config.duration_minutes));
  }
  errors.push(
    ...checkBellSounds([config.bell_tone, config.start_bell_sound, config.end_bell_sound]),
  );
  return errors;
}

function checkRandomIntervalSecond(value: number, label: string, floor: number): string[] {
  if (!Number.isInteger(value) || value < floor || value > RANDOM_BELL_INTERVAL_CEILING) {
    return [
      `${label} must be a whole number between ${floor} and ${RANDOM_BELL_INTERVAL_CEILING} seconds`,
    ];
  }
  return [];
}

function checkRandomIntervalBounds(config: RandomIntervalBellConfig): string[] {
  const errors: string[] = [];
  if (config.max_interval_seconds < config.min_interval_seconds) {
    errors.push('Maximum interval must be greater than or equal to the minimum interval');
  }
  if (config.min_interval_seconds > config.duration_minutes * SECONDS_PER_MINUTE) {
    errors.push('Minimum interval must fit within the total duration');
  }
  return errors;
}

function checkMaxBells(maxBells: number | null | undefined): string[] {
  if (maxBells === undefined || maxBells === null) return [];
  if (!Number.isInteger(maxBells) || maxBells < 1 || maxBells > RANDOM_BELL_MAX_BELLS_CEILING) {
    return [`Max bells must be a whole number between 1 and ${RANDOM_BELL_MAX_BELLS_CEILING}`];
  }
  return [];
}

export function validateRandomIntervalBell(config: RandomIntervalBellConfig): string[] {
  const errors: string[] = [];
  pushIfOutOfDurationRange(errors, 'Duration', config.duration_minutes);
  errors.push(
    ...checkRandomIntervalSecond(
      config.min_interval_seconds,
      'Minimum interval',
      RANDOM_BELL_MIN_INTERVAL_FLOOR,
    ),
  );
  errors.push(
    ...checkRandomIntervalSecond(
      config.max_interval_seconds,
      'Maximum interval',
      RANDOM_BELL_MAX_INTERVAL_FLOOR,
    ),
  );
  errors.push(...checkRandomIntervalBounds(config));
  errors.push(...checkMaxBells(config.max_bells));
  errors.push(
    ...checkBellSounds([config.bell_tone, config.start_bell_sound, config.end_bell_sound]),
  );
  return errors;
}

export function validateRepCounter(config: RepCounterConfig): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(config.target_reps) || config.target_reps < TARGET_REPS_MIN) {
    errors.push(`Target reps must be a whole number ≥ ${TARGET_REPS_MIN}`);
  }
  if (config.unit_label.trim().length === 0) {
    errors.push("Say what you're counting (e.g. breaths, reps)");
  }
  if (config.unit_label.length > UNIT_LABEL_MAX) {
    errors.push(`Keep what you're counting to ${UNIT_LABEL_MAX} characters or fewer`);
  }
  if (config.time_cap_minutes !== undefined && config.time_cap_minutes !== null) {
    pushIfOutOfDurationRange(errors, 'Time cap', config.time_cap_minutes);
  }
  return errors;
}

function checkPrompt(prompt: SensePrompt, index: number): string[] {
  const errors: string[] = [];
  if (!ALLOWED_SENSES.includes(prompt.sense)) {
    errors.push(`Prompt ${index + 1}: unknown sense`);
  }
  const labelLen = prompt.label.trim().length;
  if (labelLen === 0) {
    errors.push(`Prompt ${index + 1}: label cannot be empty`);
  }
  if (prompt.label.length > PROMPT_LABEL_MAX) {
    errors.push(`Prompt ${index + 1}: label must be ≤ ${PROMPT_LABEL_MAX} characters`);
  }
  return errors;
}

export function validateSenseGrounding(config: SenseGroundingConfig): string[] {
  const errors: string[] = [];
  if (config.prompts.length === 0) {
    errors.push('At least one sense prompt is required');
    return errors;
  }
  config.prompts.forEach((prompt, index) => {
    errors.push(...checkPrompt(prompt, index));
  });
  return errors;
}

function checkAnchorOption(option: MindfulAnchorOption, index: number): string[] {
  const errors: string[] = [];
  const label = `Option ${index + 1}`;
  if (!OPTION_KEY_PATTERN.test(option.key) || option.key.length > OPTION_KEY_MAX) {
    errors.push(`${label}: something went wrong with this option — remove it and add it again`);
  }
  if (option.label.trim().length === 0) {
    errors.push(`${label}: label cannot be empty`);
  }
  if (option.label.length > OPTION_LABEL_MAX) {
    errors.push(`${label}: label must be ≤ ${OPTION_LABEL_MAX} characters`);
  }
  if (option.description !== undefined && option.description.length > OPTION_DESCRIPTION_MAX) {
    errors.push(`${label}: description must be ≤ ${OPTION_DESCRIPTION_MAX} characters`);
  }
  return errors;
}

export function validateMindfulAnchor(config: MindfulAnchorConfig): string[] {
  const errors: string[] = [];
  if (config.instruction.trim().length === 0) {
    errors.push('Instruction cannot be empty');
  }
  if (config.instruction.length > INSTRUCTION_MAX) {
    errors.push(`Instruction must be ≤ ${INSTRUCTION_MAX} characters`);
  }
  if (
    !Number.isInteger(config.min_duration_seconds) ||
    config.min_duration_seconds < 0 ||
    config.min_duration_seconds > MIN_DURATION_SECONDS_MAX
  ) {
    errors.push(
      `Minimum duration must be a whole number of seconds (0–${MIN_DURATION_SECONDS_MAX})`,
    );
  }
  if (config.options.length > MINDFUL_ANCHOR_OPTIONS_MAX) {
    errors.push(`At most ${MINDFUL_ANCHOR_OPTIONS_MAX} options are allowed`);
  }
  config.options.forEach((option, index) => {
    errors.push(...checkAnchorOption(option, index));
  });
  const keys = config.options.map((option) => option.key);
  if (new Set(keys).size !== keys.length) {
    errors.push('Two of these options got mixed up — remove one and add it again');
  }
  if (config.require_option_choice && config.options.length === 0) {
    errors.push('Add at least one option when a choice is required');
  }
  return errors;
}

export function validateTarot(config: TarotConfig): string[] {
  const errors: string[] = [];
  if (config.per_card_minutes !== undefined) {
    pushIfOutOfDurationRange(errors, 'Per-card minutes', config.per_card_minutes);
  }
  errors.push(...checkBellSounds([config.end_bell_sound]));
  return errors;
}

function checkCard(card: CardMeditationCard, index: number): string[] {
  const errors: string[] = [];
  const position = `Card ${index + 1}`;
  if (card.name.trim().length === 0) {
    errors.push(`${position}: name cannot be empty`);
  }
  if (card.name.length > CARD_MEDITATION_NAME_MAX) {
    errors.push(`${position}: name must be ≤ ${CARD_MEDITATION_NAME_MAX} characters`);
  }
  if (card.image_asset_key !== null && card.image_uri !== null) {
    errors.push(`${position}: choose a photo or a built-in picture, not both`);
  }
  if (card.image_uri !== null && !CARD_IMAGE_URI_PATTERN.test(card.image_uri)) {
    errors.push(`${position}: photo must be a device file, not a web link`);
  }
  if (card.symbolism !== null && card.symbolism.length > CARD_MEDITATION_SYMBOLISM_MAX) {
    errors.push(`${position}: symbolism must be ≤ ${CARD_MEDITATION_SYMBOLISM_MAX} characters`);
  }
  return errors;
}

function checkTalliedCategory(category: TalliedCategory, index: number): string[] {
  const errors: string[] = [];
  const position = `Category ${index + 1}`;
  if (!TALLIED_KEY_PATTERN.test(category.key) || category.key.length > TALLIED_KEY_MAX) {
    errors.push(`${position}: something went wrong with this one — remove it and add it again`);
  }
  const labelLen = category.label.trim().length;
  if (labelLen === 0) {
    errors.push(`${position}: label cannot be empty`);
  }
  if (category.label.length > TALLIED_LABEL_MAX) {
    errors.push(`${position}: label must be ≤ ${TALLIED_LABEL_MAX} characters`);
  }
  if (
    !Number.isInteger(category.target_count) ||
    category.target_count < TALLIED_TARGET_MIN ||
    category.target_count > TALLIED_TARGET_MAX
  ) {
    errors.push(
      `${position}: target count must be a whole number between ` +
        `${TALLIED_TARGET_MIN} and ${TALLIED_TARGET_MAX}`,
    );
  }
  return errors;
}

export function validateCardMeditation(config: CardMeditationConfig): string[] {
  const errors: string[] = [];
  if (config.per_card_minutes !== undefined) {
    pushIfOutOfDurationRange(errors, 'Per-card minutes', config.per_card_minutes);
  }
  if (!CARD_DECK_ID_PATTERN.test(config.deck_id)) {
    errors.push("That deck isn't available — pick another one");
  }
  errors.push(...checkBellSounds([config.end_bell_sound]));
  if (config.deck_id === CARD_MEDITATION_CUSTOM_DECK_ID) {
    const cards = config.cards ?? [];
    if (cards.length === 0) {
      errors.push('Add at least one card to use a custom deck');
      return errors;
    }
    if (cards.length > CARD_MEDITATION_CARDS_MAX) {
      errors.push(`A custom deck can hold at most ${CARD_MEDITATION_CARDS_MAX} cards`);
    }
    cards.forEach((card, index) => {
      errors.push(...checkCard(card, index));
    });
  }
  return errors;
}

export function validateTalliedGrounding(config: TalliedGroundingConfig): string[] {
  const errors: string[] = [];
  if (
    !Number.isInteger(config.rounds) ||
    config.rounds < TALLIED_ROUNDS_MIN ||
    config.rounds > TALLIED_ROUNDS_MAX
  ) {
    errors.push(
      `Rounds must be a whole number between ${TALLIED_ROUNDS_MIN} and ${TALLIED_ROUNDS_MAX}`,
    );
  }
  if (config.categories.length < TALLIED_CATEGORIES_MIN) {
    errors.push('At least one category is required');
    return errors;
  }
  if (config.categories.length > TALLIED_CATEGORIES_MAX) {
    errors.push(`At most ${TALLIED_CATEGORIES_MAX} categories are allowed`);
  }
  const seenKeys = new Set<string>();
  config.categories.forEach((category, index) => {
    errors.push(...checkTalliedCategory(category, index));
    if (seenKeys.has(category.key)) {
      errors.push(
        `Category ${index + 1} got mixed up with an earlier one — remove it and add it again`,
      );
    }
    seenKeys.add(category.key);
  });
  return errors;
}

const VALIDATORS: {
  [K in ModeConfig['mode']]: (config: Extract<ModeConfig, { mode: K }>) => string[];
} = {
  meditation_timer: validateMeditationTimer,
  count_up: validateCountUp,
  metronome: validateMetronome,
  interval_bell: validateIntervalBell,
  random_interval_bell: validateRandomIntervalBell,
  rep_counter: validateRepCounter,
  sense_grounding: validateSenseGrounding,
  tallied_grounding: validateTalliedGrounding,
  tarot: validateTarot,
  card_meditation: validateCardMeditation,
  mindful_anchor: validateMindfulAnchor,
};

/**
 * Validate the user-supplied ``custom_name`` override.  Trimmed length must
 * be non-empty; raw length is capped at :data:`CUSTOM_NAME_MAX` to match the
 * ``UserPractice.custom_name`` column added in ritual-03.
 */
export function validateCustomName(name: string): string[] {
  const errors: string[] = [];
  if (name.trim().length === 0) {
    errors.push('Name cannot be empty');
  }
  if (name.length > CUSTOM_NAME_MAX) {
    errors.push(`Name must be ≤ ${CUSTOM_NAME_MAX} characters`);
  }
  return errors;
}

export function validateModeConfig(config: ModeConfig): string[] {
  // The mapped-type ``VALIDATORS`` table guarantees every mode has a
  // validator. The double cast narrows the union per-mode without an
  // ``as`` chain at every call site. Unknown discriminators (e.g. a
  // newer server-side mode the client doesn't yet recognise) skip
  // validation here -- the configurator renders an "unsupported mode"
  // notice instead of attempting to edit.
  type AnyValidator = (config: ModeConfig) => string[];
  const validator = VALIDATORS[config.mode] as AnyValidator | undefined;
  return validator ? validator(config) : [];
}
