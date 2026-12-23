// Mirrors the backend `ModeConfig` Pydantic discriminated union (ritual-01);
// the runtime payload arrives as plain JSON, so we capture it here by shape.

import type { BellSound } from './bells';

export type { BellSound } from './bells';

export type EngineStatus = 'idle' | 'running' | 'paused' | 'complete';

export type CueKind =
  'start_bell' | 'halfway_bell' | 'end_bell' | 'interval_bell' | 'metronome_tick';

export interface Cue {
  readonly atMs: number;
  readonly kind: CueKind;
  /** The recording this cue rings; absent on `metronome_tick`, which is silent. */
  readonly bell?: BellSound;
}

export interface MeditationTimerConfig {
  mode: 'meditation_timer';
  duration_minutes: number;
  start_bell?: boolean;
  halfway_bell?: boolean;
  end_bell?: boolean;
  /** Which bell each boundary rings; unset rings that place's default. */
  start_bell_sound?: BellSound;
  halfway_bell_sound?: BellSound;
  end_bell_sound?: BellSound;
}

export interface CountUpConfig {
  mode: 'count_up';
  /** View-layer only: nudge copy after this much elapsed time. No engine effect. */
  soft_cap_minutes?: number | null;
}

export interface MetronomeConfig {
  mode: 'metronome';
  bpm: number;
  timer: MeditationTimerConfig;
}

export interface IntervalBellConfig {
  mode: 'interval_bell';
  duration_minutes: number;
  interval_minutes?: number | null;
  cue_offsets_minutes?: readonly number[] | null;
  /** The bell each interval strike rings (the name predates the bell library). */
  bell_tone: BellSound;
  start_bell_sound?: BellSound;
  end_bell_sound?: BellSound;
}

/** Meditation window with bells at random offsets in [min, max]; mirrors backend `RandomIntervalBellConfig`. */
export interface RandomIntervalBellConfig {
  mode: 'random_interval_bell';
  duration_minutes: number;
  min_interval_seconds: number;
  max_interval_seconds: number;
  /** The bell each random strike rings. */
  bell_tone: BellSound;
  /** Optional cap on total strikes; unset means "bounded only by duration". */
  max_bells?: number | null;
  start_bell?: boolean;
  end_bell?: boolean;
  start_bell_sound?: BellSound;
  end_bell_sound?: BellSound;
}

export interface RepCounterConfig {
  mode: 'rep_counter';
  target_reps: number;
  unit_label: string;
  time_cap_minutes?: number | null;
}

export type SenseKind = 'sight' | 'touch' | 'hearing' | 'smell' | 'taste';

export interface SensePrompt {
  sense: SenseKind;
  label: string;
}

export interface SenseGroundingConfig {
  mode: 'sense_grounding';
  prompts: readonly SensePrompt[];
}

export interface TarotConfig {
  mode: 'tarot';
  deck: 'major_arcana';
  per_card_minutes?: number;
  /** View-layer only: suppress the countdown ring during the sit. No engine effect. */
  hide_timer_during_meditation?: boolean;
  /** The bell that closes each card's sit. */
  end_bell_sound?: BellSound;
}

/**
 * One card in a `card_meditation` deck — bundled or user-curated.
 *
 * Mirrors the backend `CardMeditationCard`. `image_asset_key` and
 * `image_uri` are mutually exclusive: a card points at a bundled asset
 * *or* at a device-local file, never both. Both unset is valid for a
 * text-only card whose meaning rides on `name` and `symbolism`.
 */
export interface CardMeditationCard {
  name: string;
  /** Opaque handle resolved against a bundled deck manifest; null for device/text cards. */
  image_asset_key: string | null;
  /** Device-local URI (`file://`, `content://`, …); null for bundled/text cards. */
  image_uri: string | null;
  symbolism: string | null;
}

/**
 * Deck-agnostic card meditation — a bundled deck *or* user-curated cards.
 *
 * Mirrors the backend `CardMeditationConfig`. `deck_id` resolves a
 * bundled deck; the sentinel {@link CARD_MEDITATION_CUSTOM_DECK_ID}
 * signals a user-curated deck whose cards travel inline in `cards`.
 */
export interface CardMeditationConfig {
  mode: 'card_meditation';
  deck_id: string;
  per_card_minutes?: number;
  shuffle?: boolean;
  reveal_after_meditation?: boolean;
  /** View-layer only: suppress the countdown ring during the sit. No engine effect. */
  hide_timer_during_meditation?: boolean;
  cards?: readonly CardMeditationCard[] | null;
  /** The bell that closes each card's sit. */
  end_bell_sound?: BellSound;
}

/**
 * One category in a tallied-grounding round. `key` is the machine slug
 * used for analytics; `label` is the display string and is expected to
 * carry its own article (e.g. `"a square"`) so the view can render
 * `Find {label}` directly. Mirrors the backend `TalliedCategory`.
 */
export interface TalliedCategory {
  key: string;
  label: string;
  target_count: number;
}

/**
 * Rounds-by-categories-by-target-count shape shared by Find Shapes and
 * Find Colors. Total steps = `rounds × sum(category.target_count)`; the
 * view derives `(round, category, item)` from the linear
 * `currentStepIndex`. Mirrors the backend `TalliedGroundingConfig`.
 */
export interface TalliedGroundingConfig {
  mode: 'tallied_grounding';
  rounds: number;
  categories: readonly TalliedCategory[];
}

/** One pickable anchor for a single-action mindful practice (Touch Grass, etc.). */
export interface MindfulAnchorOption {
  /** Stable machine identifier recorded in session metadata. */
  key: string;
  /** Human-facing label rendered in the chooser. */
  label: string;
  /** Optional hint shown alongside the label. */
  description?: string;
}

export interface MindfulAnchorConfig {
  mode: 'mindful_anchor';
  instruction: string;
  /** Soft floor (seconds) the view nudges against; never a hard lock. */
  min_duration_seconds: number;
  options: readonly MindfulAnchorOption[];
  require_option_choice: boolean;
}

export type ModeConfig =
  | MeditationTimerConfig
  | CountUpConfig
  | MetronomeConfig
  | IntervalBellConfig
  | RandomIntervalBellConfig
  | RepCounterConfig
  | SenseGroundingConfig
  | TalliedGroundingConfig
  | TarotConfig
  | CardMeditationConfig
  | MindfulAnchorConfig;

/** Random-bell session metadata; `interval_seconds[i]` is the gap before struck bell `i`. */
export interface RandomIntervalBellMetadata {
  mode: 'random_interval_bell';
  bells_struck: number;
  interval_seconds: readonly number[];
}

/**
 * Per-session metadata emitted when a tallied-grounding ritual completes.
 * Mirrors the backend `TalliedGroundingMetadata`; `rounds_completed` never
 * exceeds `total_rounds`.
 */
export interface TalliedGroundingMetadata {
  mode: 'tallied_grounding';
  rounds_completed: number;
  total_rounds: number;
  items_completed: number;
}

/** Per-session payload emitted by `MindfulAnchorView` on save. */
export interface MindfulAnchorMetadata {
  mode: 'mindful_anchor';
  /** `key` of the chosen option, or `null` when none was offered/picked. */
  chosen_option_key: string | null;
  duration_seconds: number;
  /** Whether `duration_seconds` cleared the config's soft floor. */
  met_min_duration: boolean;
}

export interface RitualState {
  status: EngineStatus;
  elapsedMs: number;
  remainingMs: number | null;
  progress: number;
  repCount: number;
  currentStepIndex: number;
  nextCueAtMs: number | null;
  cuesStruck: number;
}

export interface RitualControls {
  start: () => void;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  complete: () => void;
  tap: () => void;
  advanceStep: () => void;
}

export interface AudioAdapter {
  /** Ring a cue's bell; a cue with no bell rings its place's default. */
  play: (kind: CueKind, bell?: BellSound) => void | Promise<void>;
  /** Free any loaded sound resources. Optional; safe to omit for no-op adapters. */
  dispose?: () => void;
}

export interface HapticsAdapter {
  cue: (kind: CueKind) => void;
}

export type IntervalHandle = ReturnType<typeof setInterval>;

export interface EngineDeps {
  now?: () => number;
  setIntervalMs?: (cb: () => void, ms: number) => IntervalHandle;
  clearIntervalMs?: (h: IntervalHandle) => void;
  audio?: AudioAdapter;
  haptics?: HapticsAdapter;
  startCardIndex?: number;
}

export interface EngineState extends RitualState {
  startedAtMs: number | null;
  pauseStartedAtMs: number | null;
  pausedTotalMs: number;
  cueIndex: number;
  cues: readonly Cue[];
}

export type EngineAction =
  | { type: 'START'; now: number }
  | { type: 'PAUSE'; now: number }
  | { type: 'RESUME'; now: number }
  | { type: 'CANCEL' }
  | { type: 'COMPLETE'; now: number }
  | { type: 'TICK'; now: number }
  | { type: 'TAP' }
  | { type: 'ADVANCE_STEP' }
  | { type: 'CONFIG_CHANGED' };

export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = 60_000;
export const SECONDS_PER_MINUTE = 60;
export const DEFAULT_TAROT_MINUTES = 5;

/** Lower bound on a random session's min interval; mirrors the backend
 * `_RANDOM_BELL_MIN_INTERVAL_FLOOR`. */
export const RANDOM_BELL_MIN_INTERVAL_FLOOR = 5;
/** Lower bound on a random session's max interval; mirrors the backend
 * `_RANDOM_BELL_MAX_INTERVAL_FLOOR`. */
export const RANDOM_BELL_MAX_INTERVAL_FLOOR = 10;
/** Upper bound on either random interval, in seconds; mirrors the backend
 * `_RANDOM_BELL_INTERVAL_CEILING`. */
export const RANDOM_BELL_INTERVAL_CEILING = 3_600;
/** Hard cap on bells per random session; mirrors the backend
 * `_RANDOM_BELL_MAX_BELLS_CEILING` and the metadata `_MAX_INTERVALS` bound. */
export const RANDOM_BELL_MAX_BELLS_CEILING = 1_000;
/** 22 cards in a major arcana deck; tarot's cycle wraps modulo this. */
export const TAROT_DECK_SIZE = 22;

/** Default per-card sit length for `card_meditation`; mirrors the backend default. */
export const DEFAULT_CARD_MEDITATION_MINUTES = 5;
/** Sentinel `deck_id` for a user-curated deck whose cards travel inline in the config. */
export const CARD_MEDITATION_CUSTOM_DECK_ID = 'custom';
/** Upper bound on a custom deck's card count; mirrors the backend `CARD_MEDITATION_CARDS_MAX`. */
export const CARD_MEDITATION_CARDS_MAX = 200;
/** Maximum card-name length; mirrors the backend `CARD_NAME_MAX`. */
export const CARD_MEDITATION_NAME_MAX = 120;
/** Maximum card-symbolism length; mirrors the backend `_CARD_SYMBOLISM_MAX`. */
export const CARD_MEDITATION_SYMBOLISM_MAX = 500;
/** Deck-id slug pattern; mirrors the backend `CARD_DECK_ID_PATTERN`. */
export const CARD_DECK_ID_PATTERN = /^[a-z][a-z0-9_]*$/;
/**
 * Allowed schemes for a card's `image_uri`; mirrors the backend
 * `_CARD_IMAGE_URI_PATTERN`. Network/script schemes are rejected so a
 * stored URI can never trigger a fetch when rendered as an image source.
 */
export const CARD_IMAGE_URI_PATTERN = /^(file|content|ph|asset):\/\/[^\s<>"]+$/;
