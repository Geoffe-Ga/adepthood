import { v4 as uuidv4 } from 'uuid';

import { STAGE_DURATIONS_DAYS } from '../../constants/program';
import { brightenColor, colors, STAGE_COLORS, STAGE_ORDER } from '../../design/tokens';
import {
  DEFAULT_TIMEZONE,
  addDaysInTZ,
  dayKeyInTZ,
  streakFromCompletions,
  subtractiveStreakFromCompletions,
  todayInUserTZ,
} from '../../utils/dateUtils';

import type { Goal, Habit, Completion } from './Habits.types';

// Re-exported for callers (and the onboarding suite) that cycle the ring below.
export { STAGE_ORDER };
// Re-export so existing call sites stay valid; canonical definition lives in src/constants/program.ts.
export { STAGE_DURATIONS_DAYS };

/** Number of Spiral-Dynamics stages — one full lap of the gradient. */
const STAGE_COUNT = STAGE_ORDER.length;

/**
 * Map a habit's list slot to its Spiral-Dynamics stage. Wraps with a Euclidean
 * modulo so positions past the tenth cycle back to Beige and negative signed
 * positions can still be described with a mirrored stage label.
 * The Euclidean result is always a valid `[0, STAGE_COUNT)` index, so the `??`
 * is a defensive no-op kept only to narrow the indexed type. The single source
 * of truth for program-slot stage identity shared by the Habits screen, the
 * reorder modal, and onboarding. Negative-slot presentation is resolved below:
 * carryover is deliberately unranked even though its position remains signed.
 *
 * This indexes ``STAGE_ORDER`` by ring slot, not by a stage's number: the
 * result is a persisted habit identity key, so it must not follow a served
 * stage's colour the way ``store/stageColorName.ts`` does (#2666).
 */
export const stageAtIndex = (index: number): string => {
  const wrapped = ((index % STAGE_COUNT) + STAGE_COUNT) % STAGE_COUNT;
  return STAGE_ORDER[wrapped] ?? STAGE_ORDER[STAGE_COUNT - 1]!;
};

/**
 * Resolve the presentation color for a signed habit slot. Program slots retain
 * the stage gradient; every negative carryover slot shares the caller's active
 * Candle & Ink accent so the pre-program lap does not imply a backwards rank.
 */
export const habitColorAtSlot = (slot: number, carryoverColor: string): string =>
  slot < 0 ? carryoverColor : (STAGE_COLORS[stageAtIndex(slot)] ?? colors.neutral);

/**
 * 1-based inclusive stage bounds for a habits page/lap: page 0 → stages 1..10,
 * page 1 → 11..20, and so on. Negative pages produce sign-mirrored carryover
 * ranges (page -1 → -10..-1, page -2 → -20..-11). Drives the pagination bar's
 * stage-range label and the lap-invite copy so both name the span a page covers.
 */
export const stageRangeForPage = (
  page: number,
  pageSize: number,
): { start: number; end: number } => {
  if (page < 0) {
    const lap = -page;
    return { start: -pageSize * lap, end: -(pageSize * lap - (pageSize - 1)) };
  }
  return { start: page * pageSize + 1, end: (page + 1) * pageSize };
};

/** Signed display slot for the nth carryover habit: index 0 → slot -1, the sign-mirror of positive slot 1. */
export const carryoverSlot = (carryoverIndex: number): number => -(carryoverIndex + 1);

/**
 * Whether the user brought this habit along from before the program rather than
 * taking it on as part of one. The distinction is dated, not cosmetic: a
 * carryover habit's ``start_date`` is when the user actually started it, so it
 * records their own history, while a program habit's is a position on the
 * program cadence. Anything deriving the program's own calendar must read only
 * the latter, or one brought-along habit drags every stage and week backwards.
 */
export const isCarryoverHabit = (habit: { is_carryover?: boolean }): boolean =>
  habit.is_carryover === true;

/**
 * The complement, named negatively to match ``isNotDemoSeed`` and because it is
 * honest: a row that is not carryover may still be a demo placeholder, so this
 * says only what it knows. Absent means not carryover -- the inbound mapper
 * passes the flag through undefined, so every row written before carryover
 * existed must keep counting as an ordinary one.
 */
export const isNotCarryoverHabit = (habit: { is_carryover?: boolean }): boolean =>
  !isCarryoverHabit(habit);

/** Range label text: negative carryover ranges read "-10 to -1"; positive program ranges keep the en-dash. */
export const formatStageRange = (start: number, end: number): string =>
  start < 0 || end < 0 ? `${start} to ${end}` : `${start}–${end}`;

/** Number of habits flagged as carryover — sizes the negative lap span. */
export const countCarryover = (habits: Habit[]): number => habits.filter(isCarryoverHabit).length;

/** A habit paired with its original position in the flat habits list. */
interface IndexedHabit {
  habit: Habit;
  flatIndex: number;
}

const partitionByCarryover = (
  allHabits: Habit[],
): { program: IndexedHabit[]; carryover: IndexedHabit[] } => {
  const program: IndexedHabit[] = [];
  const carryover: IndexedHabit[] = [];
  allHabits.forEach((habit, flatIndex) => {
    (isCarryoverHabit(habit) ? carryover : program).push({ habit, flatIndex });
  });
  return { program, carryover };
};

/**
 * Page view-model for the signed Habits grid. Negative pages slice the
 * carryover partition onto mirrored negative color slots, deepest first, so a
 * page reads forward in time the way its range label does; non-negative pages
 * slice the program partition onto its 0-based slots. `flatIndices` are each
 * habit's true position in `allHabits` (the seam icon editing writes through),
 * while `colorIndices` are the signed display slots the gradient reads.
 */
export const buildPagedHabits = (
  allHabits: Habit[],
  page: number,
  pageSize: number,
): { habits: Habit[]; flatIndices: number[]; colorIndices: number[] } => {
  const { program, carryover } = partitionByCarryover(allHabits);
  const negative = page < 0;
  const offset = (negative ? -page - 1 : page) * pageSize;
  const sliced = (negative ? carryover : program)
    .slice(offset, offset + pageSize)
    .map((entry, j) => ({ ...entry, slot: negative ? carryoverSlot(offset + j) : offset + j }));
  // Carryover is stored nearest-first (index 0 is -1) but read in time order,
  // matching the "-10 to -1" label: the deepest slot on the page comes first.
  const ordered = negative ? sliced.reverse() : sliced;
  return {
    habits: ordered.map((entry) => entry.habit),
    flatIndices: ordered.map((entry) => entry.flatIndex),
    colorIndices: ordered.map((entry) => entry.slot),
  };
};

/**
 * Calculate the start date for a habit based on its order in the onboarding
 * flow. Habits 1–8 begin 21 days apart while habits 9–10 begin 42 days apart.
 *
 * Returns a UTC-anchored `Date` so caller-side ms arithmetic stays
 * stable across DST.  The user-perception fix for BUG-FE-HABIT-206
 * (showing the right calendar day in the tile) lives at the display
 * layer via `dayKeyInTZ(habit.start_date, user.timezone)` — that is
 * tracked in Wave 4 (`14-frontend-feature-screens.md`) where every
 * Habits-screen render path is migrated to read the user's TZ from
 * the auth context.  Doing it here would break the time-of-day
 * preserving contract many call sites depend on for ordering.
 *
 * @param baseDate - The starting date selected by the user (UTC anchor)
 * @param index - Zero-based habit index in the ordered list
 * @returns A new Date offset by the cumulative stage durations
 */
export const calculateHabitStartDate = (baseDate: Date, index: number): Date => {
  const date = new Date(baseDate);
  const offset = STAGE_DURATIONS_DAYS.slice(0, index).reduce((sum, d) => sum + d, 0);
  date.setUTCDate(date.getUTCDate() + offset);
  return date;
};

export const getTierColor = (tier: 'low' | 'clear' | 'stretch') => {
  switch (tier) {
    case 'low':
      return colors.tier.low;
    case 'clear':
      return colors.tier.clear;
    case 'stretch':
      return colors.tier.stretch;
    default:
      return colors.tier.default;
  }
};

export const clampPercentage = (value: number): number => Math.min(100, Math.max(0, value));

export const isGoalAchieved = (
  goal: Goal,
  habit: Habit,
  tz: string = DEFAULT_TIMEZONE,
): boolean => {
  const periodProgress = unitsInCurrentPeriod(habit, goal, tz);
  const targetValue = getGoalTarget(goal);
  return goal.is_additive ? periodProgress >= targetValue : periodProgress <= targetValue;
};

/**
 * A goal set is subtractive iff **any** goal is non-additive. This
 * any-non-additive rule is the single shared source of habit polarity for the
 * "Achieved" badge, the visual helpers (markers/progress/color), and the
 * backend's `_subtractive_context`, so none of them can disagree. Probing a
 * single tier let them diverge when the tiers were not perfectly consistent.
 */
export const goalsAreSubtractive = (goals: ReadonlyArray<Goal>): boolean =>
  goals.some((g) => !g.is_additive);

/** Habit-level polarity: delegates to {@link goalsAreSubtractive} over `habit.goals`. */
export const isSubtractiveHabit = (habit: Habit): boolean => goalsAreSubtractive(habit.goals);

/** Minimum horizontal gap between separately interactive additive tier markers. */
const MIN_ADDITIVE_MARKER_GAP_PERCENT = 10;

/**
 * Far end of an additive bar: stretch until today's work carries it farther.
 *
 * Once progress dwarfs the goals, an unbounded scale compresses the three
 * fixed-size star controls into the same touch target. Saturate that visual
 * scale at the smallest value that preserves a 10% gap between adjacent,
 * distinct tiers. The fill is already capped at 100%, so no additional amount
 * of completed progress is encoded past this point; preserving three usable
 * controls is the truthful interaction.
 */
const additiveScaleEnd = (
  lowTarget: number,
  clearTarget: number,
  stretchTarget: number,
  periodProgress?: number,
): number => {
  const finiteProgress =
    periodProgress !== undefined && Number.isFinite(periodProgress)
      ? Math.max(0, periodProgress)
      : 0;
  const uncappedEnd = Math.max(stretchTarget, finiteProgress);
  // Equal adjacent tiers share a target, so one marker may sit directly over
  // the other; still preserve the gap to every *distinct* target beside them.
  const distinctGaps = [clearTarget - lowTarget, stretchTarget - clearTarget].filter(
    (gap) => gap > 0,
  );
  if (distinctGaps.length === 0) return uncappedEnd;
  const maximumSeparatedEnd = (Math.min(...distinctGaps) * 100) / MIN_ADDITIVE_MARKER_GAP_PERCENT;
  return Math.max(stretchTarget, Math.min(uncappedEnd, maximumSeparatedEnd));
};

/** LG/CG/SG on a unified 0-100 bar; missing-tier collapses to {0,0,0} as a failure signal. */
export const getMarkerPositions = (
  lowGoal?: Goal,
  clearGoal?: Goal,
  stretchGoal?: Goal,
  periodProgress?: number,
): { low: number; clear: number; stretch: number } => {
  if (!lowGoal || !clearGoal || !stretchGoal) {
    return { low: 0, clear: 0, stretch: 0 };
  }

  const lowTarget = getGoalTarget(lowGoal);
  const clearTarget = getGoalTarget(clearGoal);
  const stretchTarget = getGoalTarget(stretchGoal);

  if (!goalsAreSubtractive([lowGoal, clearGoal, stretchGoal])) {
    if (stretchTarget <= 0) return { low: 0, clear: 50, stretch: 100 };
    const scaleEnd = additiveScaleEnd(lowTarget, clearTarget, stretchTarget, periodProgress);
    return {
      low: clampPercentage((lowTarget / scaleEnd) * 100),
      clear: clampPercentage((clearTarget / scaleEnd) * 100),
      stretch: clampPercentage((stretchTarget / scaleEnd) * 100),
    };
  }

  const range = lowTarget - stretchTarget;
  if (range <= 0) return { low: 0, clear: 50, stretch: 100 };
  return {
    low: 0,
    clear: clampPercentage(((lowTarget - clearTarget) / range) * 100),
    stretch: 100,
  };
};

export type HabitPeriodKind = 'day' | 'week' | 'month';

/** Calendar bucket used by period-aware habit scoring. */
export interface HabitPeriod {
  kind: HabitPeriodKind;
  key: (dayKey: string) => string;
}

const DAY_PERIOD: HabitPeriod = {
  kind: 'day',
  key: (dayKey) => dayKey,
};

const MONTH_PERIOD: HabitPeriod = {
  kind: 'month',
  key: (dayKey) => dayKey.slice(0, 7),
};

const DAYS_IN_WEEK = 7;
const ISO_MONDAY_OFFSET = 6;

/** Resolve a calendar day to the Monday that starts its ISO week. */
const isoWeekKey = (dayKey: string): string => {
  // Noon UTC keeps the parsed calendar day clear of every DST boundary. The
  // value is calendar-only: account timezone conversion already happened in
  // ``completionDayKey`` / ``todayInUserTZ`` before this helper sees it.
  const weekday = new Date(`${dayKey}T12:00:00Z`).getUTCDay();
  const daysSinceMonday = (weekday + ISO_MONDAY_OFFSET) % DAYS_IN_WEEK;
  return addDaysInTZ(dayKey, -daysSinceMonday, DEFAULT_TIMEZONE);
};

const WEEK_PERIOD: HabitPeriod = {
  kind: 'week',
  key: isoWeekKey,
};

/**
 * Period a goal is scored over. Weekly periods start Monday; monthly periods
 * are calendar months. Daily and per-session goals retain day scoring.
 */
export const periodOf = (goal: Pick<Goal, 'frequency_unit'>): HabitPeriod => {
  if (goal.frequency_unit === 'per_week') return WEEK_PERIOD;
  if (goal.frequency_unit === 'per_month') return MONTH_PERIOD;
  return DAY_PERIOD;
};

export const getGoalTarget = (goal: Goal): number => {
  if (!goal) return 0;
  return periodOf(goal).kind === 'day' ? goal.target : goal.target * goal.frequency;
};

/** Smallest target a marker drop may propose; an empty goal is not a goal. */
const MIN_GOAL_TARGET = 1;

/**
 * Exact inverse of {@link getGoalTarget}: turn a period target back into the
 * goal's own per-occurrence units. `null` when the cadence has no frequency
 * to divide by, which no real goal has but a malformed row can.
 */
const rawTargetFor = (goal: Goal, periodTarget: number): number | null => {
  if (periodOf(goal).kind === 'day') return periodTarget;
  if (goal.frequency <= 0) return null;
  return periodTarget / goal.frequency;
};

/** Round a raw target to whole units, never below {@link MIN_GOAL_TARGET}. */
const roundedTarget = (raw: number | null): number | null =>
  raw === null ? null : Math.max(MIN_GOAL_TARGET, Math.round(raw));

/**
 * Inverse of {@link getMarkerPositions} for one draggable tier: the raw
 * target a marker dropped at `percent` should be saved with.
 *
 * Marker positions live in period-target space (`target × frequency`) while
 * `goal.target` is per occurrence, so a per_week or per_month habit needs the
 * round trip through {@link rawTargetFor} — reading the percentage straight
 * against the stretch target saves the wrong number in every non-daily cadence.
 *
 * Returns `null` when the position carries no target to invert: a degenerate
 * goal set, or a subtractive low marker, which {@link getMarkerPositions}
 * pins at 0% by construction regardless of its target.
 */
export const targetForMarkerPercent = (
  percent: number,
  tier: 'low' | 'clear',
  lowGoal: Goal,
  clearGoal: Goal,
  stretchGoal: Goal,
  periodProgress?: number,
): number | null => {
  const goal = tier === 'low' ? lowGoal : clearGoal;
  const fraction = clampPercentage(percent) / 100;

  if (goalsAreSubtractive([lowGoal, clearGoal, stretchGoal])) {
    if (tier === 'low') return null;
    const lowTarget = getGoalTarget(lowGoal);
    const range = lowTarget - getGoalTarget(stretchGoal);
    if (range <= 0) return null;
    return roundedTarget(rawTargetFor(goal, lowTarget - fraction * range));
  }

  const stretchTarget = getGoalTarget(stretchGoal);
  if (stretchTarget <= 0) return null;
  const lowTarget = getGoalTarget(lowGoal);
  const clearTarget = getGoalTarget(clearGoal);
  return roundedTarget(
    rawTargetFor(
      goal,
      fraction * additiveScaleEnd(lowTarget, clearTarget, stretchTarget, periodProgress),
    ),
  );
};

/** Resolve the durable calendar day, falling back only for legacy cached rows. */
export const completionDayKey = (
  completion: Pick<Completion, 'local_day' | 'timestamp'>,
  tz: string = DEFAULT_TIMEZONE,
): string => completion.local_day ?? dayKeyInTZ(completion.timestamp, tz);

/**
 * Sum signed completion units in the goal's current account-local period.
 * Canonical ``local_day`` wins over the audit timestamp; only legacy cached
 * rows without it are converted through the account timezone. The result is
 * floored at zero, matching the server's visible day-total contract.
 */
export const unitsInCurrentPeriod = (
  habit: Habit,
  goal: Pick<Goal, 'frequency_unit'>,
  tz: string = DEFAULT_TIMEZONE,
): number => {
  if (!habit.completions || habit.completions.length === 0) return 0;
  const period = periodOf(goal);
  const currentPeriodKey = period.key(todayInUserTZ(tz));
  let total = 0;
  for (const completion of habit.completions) {
    if (period.key(completionDayKey(completion, tz)) === currentPeriodKey) {
      total += completion.completed_units;
    }
  }
  return Math.max(0, total);
};

/**
 * Sum completion units in the user's current calendar day, floored at zero.
 *
 * Corrections stay as signed rows in optimistic state, but neither the server
 * nor the tile presents a negative day total when a subtraction exceeds what
 * was logged.
 */
export const calculateTodaysProgress = (habit: Habit, tz: string = DEFAULT_TIMEZONE): number => {
  if (!habit.completions || habit.completions.length === 0) {
    return 0;
  }
  const todayKey = todayInUserTZ(tz);
  let total = 0;
  for (const c of habit.completions) {
    if (completionDayKey(c, tz) === todayKey) {
      total += c.completed_units;
    }
  }
  return Math.max(0, total);
};

interface GoalTierResult {
  currentGoal: Goal;
  nextGoal: Goal | null;
  completedAllGoals: boolean;
}

const resolveAdditiveTier = (
  totalProgress: number,
  lowGoal: Goal,
  clearGoal: Goal,
  stretchGoal: Goal,
): GoalTierResult => {
  if (totalProgress >= getGoalTarget(stretchGoal)) {
    return { currentGoal: stretchGoal, nextGoal: null, completedAllGoals: true };
  }
  if (totalProgress >= getGoalTarget(clearGoal)) {
    return { currentGoal: clearGoal, nextGoal: stretchGoal, completedAllGoals: false };
  }
  if (totalProgress >= getGoalTarget(lowGoal)) {
    return { currentGoal: lowGoal, nextGoal: clearGoal, completedAllGoals: false };
  }
  return { currentGoal: lowGoal, nextGoal: null, completedAllGoals: false };
};

const resolveSubtractiveTier = (
  totalProgress: number,
  lowGoal: Goal,
  clearGoal: Goal,
  stretchGoal: Goal,
): GoalTierResult => {
  const lowLimit = getGoalTarget(lowGoal);
  const clearLimit = getGoalTarget(clearGoal);
  const stretchLimit = getGoalTarget(stretchGoal);

  const isUnderStretch = totalProgress <= stretchLimit;
  const isUnderClear = totalProgress <= clearLimit;
  const isUnderLow = totalProgress <= lowLimit;

  if (isUnderStretch) {
    return { currentGoal: stretchGoal, nextGoal: null, completedAllGoals: true };
  }
  if (isUnderClear) {
    return { currentGoal: clearGoal, nextGoal: stretchGoal, completedAllGoals: false };
  }
  if (isUnderLow) {
    return { currentGoal: lowGoal, nextGoal: clearGoal, completedAllGoals: false };
  }
  return { currentGoal: lowGoal, nextGoal: null, completedAllGoals: false };
};

const TIER_ORDER = { low: 1, clear: 2, stretch: 3 } as const;

export const getGoalTier = (habit: Habit, tz: string = DEFAULT_TIMEZONE): GoalTierResult => {
  const sortedGoals = [...habit.goals].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier]);

  const lowGoal = sortedGoals[0];
  const clearGoal = sortedGoals[1];
  const stretchGoal = sortedGoals[2];

  if (!lowGoal || !clearGoal || !stretchGoal) {
    return { currentGoal: habit.goals[0]!, nextGoal: null, completedAllGoals: false };
  }

  const periodProgress = unitsInCurrentPeriod(habit, stretchGoal, tz);
  const isSubtractive = isSubtractiveHabit(habit);
  return isSubtractive
    ? resolveSubtractiveTier(periodProgress, lowGoal, clearGoal, stretchGoal)
    : resolveAdditiveTier(periodProgress, lowGoal, clearGoal, stretchGoal);
};

/** Progress on the unified 0-100 scale shared with :func:`getMarkerPositions`. */
export const getProgressPercentage = (
  habit: Habit,
  currentGoal: Goal,
  tz: string = DEFAULT_TIMEZONE,
): number => {
  const stretchGoal = habit.goals.find((g) => g.tier === 'stretch') ?? currentGoal;
  const periodProgress = unitsInCurrentPeriod(habit, stretchGoal, tz);
  const stretchTarget = getGoalTarget(stretchGoal);

  if (!isSubtractiveHabit(habit)) {
    if (stretchTarget <= 0) return 100;
    return clampPercentage((periodProgress / stretchTarget) * 100);
  }

  const lowGoal = habit.goals.find((g) => g.tier === 'low') ?? currentGoal;
  const range = getGoalTarget(lowGoal) - stretchTarget;
  if (range <= 0) return periodProgress <= stretchTarget ? 100 : 0;
  return clampPercentage(100 - ((periodProgress - stretchTarget) / range) * 100);
};

/**
 * Progress-bar color for a habit: the stage color while the goal is
 * unmet, and a brighter shade of that same stage color once it is met.
 *
 * The tile renders its border from a position-derived color (see
 * ``HabitsScreen.renderHabitTile``) because ``habit.stage`` defaults to
 * an empty string on the backend. Callers that already resolved that
 * tile color should pass it via ``stageColorOverride`` so the bar
 * matches the border instead of collapsing to the black fallback.
 */
export const getProgressBarColor = (
  habit: Habit,
  tz: string = DEFAULT_TIMEZONE,
  stageColorOverride?: string,
): string => {
  const stageColor = stageColorOverride ?? STAGE_COLORS[habit.stage] ?? '#000';
  const clearGoal = habit.goals.find((g) => g.tier === 'clear');

  if (!clearGoal) return stageColor;

  const periodProgress = unitsInCurrentPeriod(habit, clearGoal, tz);

  if (!isSubtractiveHabit(habit)) {
    return periodProgress >= getGoalTarget(clearGoal) ? brightenColor(stageColor) : stageColor;
  }

  // Subtractive: victory when staying at or under stretch target
  const stretchGoal = habit.goals.find((g) => g.tier === 'stretch');
  if (stretchGoal && periodProgress <= getGoalTarget(stretchGoal)) {
    return brightenColor(stageColor);
  }

  return stageColor;
};

/**
 * The goal that speaks for a habit's streak cadence. Frequency is shared by
 * every tier, so the clear tier wins; without one, the polarity rule's
 * threshold goal (subtractive) or the first goal (additive) does — the same
 * choice as the backend ``period_cadence_for_goals`` / ``_cadence_goal``;
 * change both together.
 */
const streakCadenceGoal = (habit: Habit): Goal | undefined =>
  habit.goals.find((g) => g.tier === 'clear') ??
  habit.goals.find((g) => !g.is_additive) ??
  habit.goals[0];

/** The period a habit's streak is counted in: days, ISO weeks, or calendar months. */
export const streakPeriodKind = (habit: Habit): HabitPeriodKind => {
  const goal = streakCadenceGoal(habit);
  return goal ? periodOf(goal).kind : 'day';
};

/** Everything a weekly / monthly streak walk needs (#2819). */
export interface PeriodStreakCadence {
  kind: Exclude<HabitPeriodKind, 'day'>;
  /** The Low Grit goal's `target × frequency`: a floor (additive) or a limit (subtractive). */
  periodTarget: number;
  /**
   * The habit's start as a `YYYY-MM-DD` key. A subtractive walk starts at the
   * period containing it (judged on the days the habit existed) and never
   * counts an earlier period — the backend `PeriodCadence` rule.
   */
  startDay: string;
  subtractive: boolean;
}

/** One logged amount on a user-local calendar day. */
export interface DayUnits {
  day: string;
  units: number;
}

const MONTHS_PER_YEAR = 12;

/** First day (`YYYY-MM-DD`) of the period containing `dayKey`. */
const periodStartDay = (dayKey: string, kind: PeriodStreakCadence['kind']): string =>
  kind === 'week' ? isoWeekKey(dayKey) : `${dayKey.slice(0, 7)}-01`;

/** First day of the period `step` periods away from the one starting at `startDay`. */
const shiftPeriod = (startDay: string, kind: PeriodStreakCadence['kind'], step: 1 | -1): string => {
  if (kind === 'week') return addDaysInTZ(startDay, step * DAYS_IN_WEEK, DEFAULT_TIMEZONE);
  const year = Number.parseInt(startDay.slice(0, 4), 10);
  const monthIndex = Number.parseInt(startDay.slice(5, 7), 10) - 1 + step;
  const shiftedYear = year + Math.floor(monthIndex / MONTHS_PER_YEAR);
  const shiftedMonth = ((monthIndex % MONTHS_PER_YEAR) + MONTHS_PER_YEAR) % MONTHS_PER_YEAR;
  return `${String(shiftedYear).padStart(4, '0')}-${String(shiftedMonth + 1).padStart(2, '0')}-01`;
};

const periodMet = (total: number, cadence: PeriodStreakCadence): boolean =>
  cadence.subtractive ? total <= cadence.periodTarget : total >= cadence.periodTarget;

interface PeriodWalk {
  totals: Map<string, number>;
  first: string;
  open: string;
}

const periodWalk = (
  days: ReadonlyArray<DayUnits>,
  today: string,
  cadence: PeriodStreakCadence,
): PeriodWalk => {
  const totals = new Map<string, number>();
  let first = periodStartDay(cadence.startDay, cadence.kind);
  for (const { day, units } of days) {
    const key = periodStartDay(day, cadence.kind);
    totals.set(key, (totals.get(key) ?? 0) + units);
    // Additive history logged before the start still counts, like the day streak.
    if (!cadence.subtractive && key < first) first = key;
  }
  return { totals, first, open: periodStartDay(today, cadence.kind) };
};

/**
 * Current streak of consecutive met periods. Mirrors the backend owner
 * ``domain.streaks.period_current_streak``: the open period (containing
 * `today`) counts when already met and is grace otherwise; walking back from
 * the last closed period, the first unmet one ends the streak.
 */
export const periodCurrentStreak = (
  days: ReadonlyArray<DayUnits>,
  today: string,
  cadence: PeriodStreakCadence,
): number => {
  const { totals, first, open } = periodWalk(days, today, cadence);
  if (first > open) return 0;
  let streak = periodMet(totals.get(open) ?? 0, cadence) ? 1 : 0;
  let cursor = shiftPeriod(open, cadence.kind, -1);
  while (cursor >= first && periodMet(totals.get(cursor) ?? 0, cadence)) {
    streak += 1;
    cursor = shiftPeriod(cursor, cadence.kind, -1);
  }
  return streak;
};

/**
 * Longest run of consecutive met periods up to the open one. Mirrors
 * ``domain.streaks.period_longest_streak``; an unmet open period simply does
 * not extend the run.
 */
export const periodLongestStreak = (
  days: ReadonlyArray<DayUnits>,
  today: string,
  cadence: PeriodStreakCadence,
): number => {
  const { totals, first, open } = periodWalk(days, today, cadence);
  let longest = 0;
  let run = 0;
  for (let cursor = first; cursor <= open; cursor = shiftPeriod(cursor, cadence.kind, 1)) {
    if (periodMet(totals.get(cursor) ?? 0, cadence)) {
      run += 1;
      longest = Math.max(longest, run);
    } else if (cursor !== open) {
      run = 0;
    }
  }
  return longest;
};

/** The amount a day is held to: the goal's own target. */
const dayAmount = (goal: Goal): number => goal.target;

/** The amount a week or month is held to: `target × frequency`. */
const periodAmount = (goal: Goal): number => goal.target * goal.frequency;

/**
 * The most forgiving of a habit's Low Grit goals, or `undefined`. Low Grit
 * keeps the run alive, always, so with more than one low row the easiest one
 * wins rather than whichever loaded first: the lowest floor for an additive
 * habit, the highest limit for a subtractive one. `amount` is the very figure
 * the caller's streak compares against, so the row that wins is the most
 * forgiving by the number actually used (#3690).
 * Mirrors the backend ``_low_grit_goal``; change both together.
 */
const lowGritGoal = (
  lows: ReadonlyArray<Goal>,
  amount: (_goal: Goal) => number,
  subtractive: boolean,
): Goal | undefined =>
  lows.reduce<Goal | undefined>((best, goal) => {
    if (!best) return goal;
    const easier = subtractive ? amount(goal) > amount(best) : amount(goal) < amount(best);
    return easier ? goal : best;
  }, undefined);

/**
 * The habit's weekly / monthly streak cadence, or `null` for day cadences.
 * The period target is the Low Grit goal's own `target × frequency` for either
 * polarity (Low Grit keeps the run alive, always); a low tier counted in
 * another period unit falls back to the cadence goal's.
 */
export const periodStreakCadence = (habit: Habit, tz: string): PeriodStreakCadence | null => {
  const goal = streakCadenceGoal(habit);
  if (!goal) return null;
  const { kind } = periodOf(goal);
  if (kind === 'day') return null;
  const subtractive = isSubtractiveHabit(habit);
  const lows = habit.goals.filter(
    (g) => g.tier === 'low' && g.frequency_unit === goal.frequency_unit,
  );
  const targetGoal = lowGritGoal(lows, periodAmount, subtractive) ?? goal;
  return {
    kind,
    periodTarget: periodAmount(targetGoal),
    startDay: dayKeyInTZ(habit.start_date, tz),
    subtractive,
  };
};

const toDayUnits = (completions: ReadonlyArray<Completion>, tz: string): DayUnits[] =>
  completions.map((c) => ({ day: completionDayKey(c, tz), units: c.completed_units }));

/**
 * Subtractive habits (e.g. "abstain from sugar") count *no-log* days as
 * abstention successes, so the additive helper — which requires a row
 * per counted day — is wrong for them.  Returns `null` when the habit
 * is additive or lacks the clear-tier sibling to read the threshold
 * from, falling back to the additive code path.
 *
 * Subtractive iff **any** goal is non-additive — the single polarity rule
 * shared with ``getGoalTier`` (the badge) and the backend
 * ``_subtractive_context`` (BUG #768): probing one specific tier let the two
 * disagree, so a never-logged abstention habit reported a ``0`` streak while
 * the badge said "Achieved". The threshold is the Low Grit limit (Low Grit
 * keeps the run alive, always; the most forgiving low row wins), else the
 * ``clear``-tier goal, else the first non-additive goal — the backend
 * ``subtractive_context_for_goals`` order.
 */
const subtractiveStreakInputs = (
  habit: Habit,
  tz: string,
): { threshold: number; startDate: string } | null => {
  const nonAdditive = habit.goals.filter((g) => !g.is_additive);
  if (nonAdditive.length === 0) return null;
  const thresholdGoal =
    lowGritGoal(
      habit.goals.filter((g) => g.tier === 'low'),
      dayAmount,
      true,
    ) ??
    habit.goals.find((g) => g.tier === 'clear') ??
    nonAdditive[0]!;
  return {
    threshold: dayAmount(thresholdGoal),
    startDate: dayKeyInTZ(habit.start_date, tz),
  };
};

/** Whether the week or month holding today is met; `false` for a daily habit. */
const isPeriodMet = (habit: Habit, tz: string): boolean => {
  const goal = streakCadenceGoal(habit);
  const cadence = periodStreakCadence(habit, tz);
  if (!goal || !cadence) return false;
  return periodMet(unitsInCurrentPeriod(habit, goal, tz), cadence);
};

/** The amount an additive habit's day counts at. Mirrors the backend ``day_floor``. */
const dayFloor = (habit: Habit): number => {
  const lows = habit.goals.filter((g) => g.tier === 'low');
  const goal = lowGritGoal(lows, dayAmount, false) ?? streakCadenceGoal(habit);
  return goal ? dayAmount(goal) : 0;
};

/** Whether an additive day's total counts: something logged, and Low Grit reached. */
const isDayMet = (units: number, floor: number): boolean => units > 0 && units >= floor;

/** The days an additive daily run counts. Mirrors the backend ``met_days``. */
const metDays = (completions: ReadonlyArray<Completion>, floor: number, tz: string): string[] => {
  const totals = new Map<string, number>();
  for (const { day, units } of toDayUnits(completions, tz)) {
    totals.set(day, (totals.get(day) ?? 0) + units);
  }
  return [...totals].filter(([, units]) => isDayMet(units, floor)).map(([day]) => day);
};

/**
 * Whether today counts as done: something was logged, and it reaches Low Grit.
 * A day logged in an already met week or month counts too. A habit with a limit
 * counts while what was logged stays within it. So on a "3 a week, 1 at a time"
 * habit, half a session counts only when it completes the week, and a full one
 * always does; a weekly limit looks at the week alone. The additive rule mirrors the
 * backend ``_Ledger.status`` that Habit Goblin shows; change both together.
 */
export const isDoneToday = (habit: Habit, tz: string = DEFAULT_TIMEZONE): boolean => {
  const units = calculateTodaysProgress(habit, tz);
  if (units <= 0) return false;
  const limit = subtractiveStreakInputs(habit, tz);
  const dayMet = limit ? units <= limit.threshold : isDayMet(units, dayFloor(habit));
  if (streakPeriodKind(habit) === 'day') return dayMet;
  return isPeriodMet(habit, tz) || (!limit && dayMet);
};

/**
 * Wrap the centralized streak helper so this file's call sites keep their
 * existing signature.  The shared helper compares against "today" in the
 * user's TZ so a stale chain that ended a week ago no longer reports a
 * non-zero streak (BUG-FE-HABIT-207).
 *
 * For subtractive habits, delegates to the abstention-aware helper so a
 * habit with no log entries still accrues streak days — the user has
 * stayed clean since `habit.start_date`.
 *
 * A weekly / monthly habit counts met periods instead (#2819).
 */
export const computeCurrentStreak = (
  habit: Habit,
  completions: ReadonlyArray<Completion>,
  tz: string,
): number => {
  const cadence = periodStreakCadence(habit, tz);
  if (cadence) {
    return periodCurrentStreak(toDayUnits(completions, tz), todayInUserTZ(tz), cadence);
  }
  const subtractive = subtractiveStreakInputs(habit, tz);
  if (subtractive) {
    return subtractiveStreakFromCompletions(
      {
        completions: completions.map((c) => ({
          timestamp: c.local_day ?? c.timestamp,
          completed_units: c.completed_units,
        })),
        threshold: subtractive.threshold,
        startDate: subtractive.startDate,
      },
      tz,
    );
  }
  return streakFromCompletions(metDays(completions, dayFloor(habit), tz), tz);
};

/** How far going from the habit's own rows to `completions` moves its daily streak. */
const dayStreakChange = (
  habit: Habit,
  completions: ReadonlyArray<Completion>,
  day: string,
  tz: string,
): number => {
  if (isSubtractiveHabit(habit)) return 0;
  const floor = dayFloor(habit);
  const isMet = (rows: ReadonlyArray<Completion>): boolean =>
    metDays(rows, floor, tz).includes(day);
  return Number(isMet(completions)) - Number(isMet(habit.completions ?? []));
};

// Logs a number of units for the given habit. The additive optimistic streak
// moves when this log carries its day over the Low Grit amount, or a correction
// takes it back below; a subtractive streak is already earned by
// abstaining and is left for the server's check-in response to authoritatively
// reconcile. A weekly / monthly streak is recomputed from the period walk, since
// a log only moves it when it completes the open period. Returns the updated
// habit object.
export const logHabitUnits = (
  habit: Habit,
  amount: number,
  date: Date = new Date(),
  tz: string = DEFAULT_TIMEZONE,
): Habit => {
  const day = dayKeyInTZ(date, tz);
  const completion: Completion = {
    id: uuidv4(),
    timestamp: date,
    local_day: day,
    completed_units: amount,
  };

  const completions = habit.completions ? [...habit.completions, completion] : [completion];
  return {
    ...habit,
    streak: periodStreakCadence(habit, tz)
      ? computeCurrentStreak(habit, completions, tz)
      : habit.streak + dayStreakChange(habit, completions, day, tz),
    last_completion_date: date,
    completions,
  };
};

const STREAK_UNIT: Record<HabitPeriodKind, string> = { day: 'day', week: 'week', month: 'month' };

/**
 * "N days" / "N weeks" / "N months" for a streak counted in `kind` periods.
 * The day form keeps its long-standing always-plural copy.
 */
export const formatStreakCount = (streak: number, kind: HabitPeriodKind): string => {
  if (kind === 'day') return `${streak} days`;
  return `${streak} ${STREAK_UNIT[kind]}${streak === 1 ? '' : 's'}`;
};

/** "N-day" / "N-week" / "N-month" — the streak as a compound adjective. */
export const formatStreakAdjective = (streak: number, kind: HabitPeriodKind): string =>
  `${streak}-${STREAK_UNIT[kind]}`;

export const calculateNetEnergy = (cost: number, returnValue: number): number => {
  return returnValue - cost;
};

/**
 * A habit is UNLOCKED iff `revealed === true` — the single source of truth for
 * the lock state in the client. The backend reconciles calendar/start-date
 * eligibility into this flag during `GET /habits/` and persists a server-only
 * one-shot marker. The client deliberately does not repeat that calendar math:
 * a later manual re-lock stays `false`, while an active Metta Return release
 * also stays paused until the server records a recommit. Re-locking preserves
 * the habit's logged completions.
 */
export const isHabitUnlocked = (habit: Habit): boolean => habit.revealed === true;
