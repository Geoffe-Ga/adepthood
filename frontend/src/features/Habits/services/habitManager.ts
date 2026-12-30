/**
 * Habit service layer — a plain object with async methods that mutate the
 * Zustand `useHabitStore`, persist to AsyncStorage, and sync with the backend.
 *
 * This module intentionally avoids React hooks so it can be unit-tested in
 * isolation. Consumers read state via `useHabitStore` selectors and call the
 * service methods below to trigger side effects.
 */

import { Alert } from 'react-native';
import { v4 as uuidv4 } from 'uuid';

import {
  habits as habitsApi,
  goalCompletions as goalCompletionsApi,
  goalGroups as goalGroupsApi,
  goals as goalsApi,
  toLocalHabit,
} from '../../../api';
import type {
  ApiHabit,
  CheckInResult,
  GoalLogSource,
  GoalUnitsPayload,
  GoalUpdatePayload,
} from '../../../api';
import { formatApiError } from '../../../api/errorMessages';
import {
  captureAuthScope,
  captureSessionToken,
  getAuthSession,
  isAuthScopeCurrent,
  type AuthScope,
} from '../../../api/sessionToken';
import type { ToastConfig, ToastIcon } from '../../../components/Toast';
import { HABIT_DEMO_MODE } from '../../../config';
import { colors } from '../../../design/tokens';
import {
  clearCheckInReplayState,
  loadCheckInReplayState,
  saveCheckInReplayState,
} from '../../../storage/checkInReplayState';
import type { ReplayHeadState } from '../../../storage/checkInReplayState';
import {
  saveHabits as saveHabitsToDisk,
  loadHabits as loadCachedHabits,
  loadPendingCheckIns,
  clearDroppedCheckIns,
  capturePendingCheckInScope,
  loadDroppedCheckIns,
  recordDroppedCheckIn,
  removePendingCheckIns,
} from '../../../storage/habitStorage';
import type {
  DroppedCheckIn,
  DroppedCheckInReason,
  PendingCheckIn,
  PendingCheckInScope,
} from '../../../storage/habitStorage';
import { isUserTimezonePending } from '../../../storage/userCalendar';
import {
  getActiveUser,
  getActiveUserGeneration,
  isActiveUserTransitioning,
  parseUserId,
  subscribeActiveUser,
} from '../../../storage/userScope';
import { useDroppedCheckInStore } from '../../../store/useDroppedCheckInStore';
import { useHabitStore } from '../../../store/useHabitStore';
import { useProgramStore } from '../../../store/useProgramStore';
import { useWritingHabitLinkStore } from '../../../store/useWritingHabitLinkStore';
import {
  dayKeyInTZ,
  dayKeyToInstant,
  detectDeviceTimezone,
  MS_PER_DAY,
  todayInUserTZ,
} from '../../../utils/dateUtils';
import {
  commitPassStart,
  commitProgramStart,
  holdPendingProgramStart,
  PROGRAM_START_PENDING_COPY,
  type ProgramStartOutcome,
} from '../../Program/programAnchor';
import { HABIT_DEFAULTS } from '../HabitDefaults';
import type {
  AddHabitInput,
  Goal,
  Habit,
  HabitMergePlan,
  OnboardingHabit,
  SaveOrderOptions,
  ScaffoldSaveNotify,
  ScaffoldSaveOptions,
} from '../Habits.types';
import {
  getGoalTier,
  getGoalTarget,
  calculateHabitStartDate,
  completionDayKey,
  carryoverSlot,
  countCarryover,
  isNotCarryoverHabit,
  logHabitUnits,
  stageAtIndex,
  streakPeriodKind,
  unitsInCurrentPeriod,
} from '../HabitUtils';
import { updateHabitNotifications, cancelForHabit } from '../hooks/useHabitNotifications';

import type { HabitMergeOps } from './habitMerge';
import {
  buildTierGoals,
  deriveMergePlan,
  pickedHabits,
  planHabitMerge,
  toApiPayload,
} from './habitMerge';
import {
  clampPosition,
  insertAt,
  layProgramRows,
  recalculatePassRows,
  stampPositionalOrder,
} from './habitOrdering';
import { habitSyncScopeKey } from './habitSyncScope';
import {
  clearLogUnitRollbackBaseline,
  enqueueLogUnit,
  forgetLogUnit,
  laterOptimisticLogUnits,
  rememberLogUnit,
  rebasePendingLogUnitRollbacks,
  takeLogUnitRollbackBaseline,
} from './logUnitOrder';
import { milestoneLine } from './milestoneCopy';
import { ReplayCalendarRegistry } from './replayCalendarRegistry';
import type { ReplayCalendar } from './replayCalendarRegistry';
import { classifyReplayFailure, hasExhaustedRetries, nextHeadState } from './replayPolicy';
import { scaffoldOpensPassNow } from './scaffoldPass';
import {
  ClientMintedIdError,
  isNotDemoSeed,
  isServerBackedGoal,
  isServerBackedHabit,
  isServerIssuedId,
} from './serverIds';

import { reportDiagnostic } from '@/observability/diagnostics';
import { decodeJwtPayload } from '@/utils/token';

export type ShowToast = (_config: ToastConfig) => void;

// The demo seed is shown only in an explicitly configured demo build, when the
// server is unreachable and no real cache exists. Unlike server-seeded habits
// (locked by default), these tiles stay revealed so that deliberate demo is
// explorable rather than a wall of locked tiles.
const FALLBACK_HABITS: Habit[] = HABIT_DEFAULTS.map((habit) => ({
  ...habit,
  revealed: true,
  completions: [],
  // The sole construction site for the demo tiles, so this mark keeps their placeholder dates out of the program anchor however they are seeded.
  isDemoSeed: true,
}));

/**
 * The single write path to the habit cache. It always writes, even when the
 * filtered list is empty: an empty cache reads back as "no cache", which heals
 * a cache poisoned before this guard existed on the user's first mutation.
 */
const persistHabits = (habits: Habit[]): Promise<void> =>
  saveHabitsToDisk(habits.filter(isNotDemoSeed));

const INSTRUCTIONAL_TOAST_DURATION_MS = 5000;

/** The one title every write-failure alert carries; the fallback copy is what varies. */
const SYNC_FAILURE_TITLE = "Couldn't sync";

/** Milestone icon per goal tier. */
const MILESTONE_ICONS = {
  low: 'goal-low',
  clear: 'goal-clear',
  stretch: 'goal-stretch',
} as const satisfies Record<string, ToastIcon>;

/** Generic check-mark used for the "logged, no milestone yet" confirmation. */
const LOG_CONFIRMATION_ICON: ToastIcon = 'logged';

// ---------------------------------------------------------------------------
// Pure helpers — safe to unit-test without React or the store.
// ---------------------------------------------------------------------------

// Delegate field mapping + tier/notification-frequency sanitizing to the
// canonical ``toLocalHabit`` boundary; ``sort_order`` is the one Habits-only
// field it does not carry, so preserve it via the spread override.
const mapApiHabits = (
  apiHabits: Awaited<ReturnType<typeof habitsApi.listAll>>,
  tz: string,
): Habit[] => apiHabits.map((h) => ({ ...toLocalHabit(h, tz), sort_order: h.sort_order ?? null }));

// is_additive is propagated so single-tier flips can't leave the store half-additive (normalizeGoalTiers keys off low.is_additive).
const normalizeGoalUnits = (goals: Goal[], updatedGoal: Goal): void => {
  const {
    target_unit: unit,
    frequency: freq,
    frequency_unit: freqUnit,
    is_additive: additive,
  } = updatedGoal;
  for (const g of goals) {
    g.target_unit = unit;
    g.frequency = freq;
    g.frequency_unit = freqUnit;
    g.is_additive = additive;
  }
};

const clampAdditiveTargets = (low: Goal, clear: Goal, stretch: Goal): void => {
  if (low.target > clear.target) clear.target = low.target;
  if (clear.target > stretch.target) stretch.target = clear.target;
};

const clampSubtractiveTargets = (low: Goal, clear: Goal, stretch: Goal): void => {
  if (clear.target < stretch.target) clear.target = stretch.target;
  if (low.target < clear.target) low.target = clear.target;
};

const normalizeGoalTiers = (goals: Goal[], updatedGoal: Goal): void => {
  const low = goals.find((g) => g.tier === 'low');
  const clear = goals.find((g) => g.tier === 'clear');
  const stretch = goals.find((g) => g.tier === 'stretch');
  if (!low || !clear || !stretch) return;

  normalizeGoalUnits(goals, updatedGoal);
  if (low.is_additive) clampAdditiveTargets(low, clear, stretch);
  else clampSubtractiveTargets(low, clear, stretch);
};

export const applyGoalUpdate = (habits: Habit[], habitId: number, updatedGoal: Goal): Habit[] =>
  habits.map((h) => {
    if (h.id !== habitId) return h;
    // Copy every goal before normalizing — the caller's ``prev`` rollback
    // snapshot shares these object refs, so mutating in place would corrupt
    // the untouched tiers of the pre-edit state.
    const goals = h.goals.map((goal) => ({ ...(goal.id === updatedGoal.id ? updatedGoal : goal) }));
    normalizeGoalTiers(goals, updatedGoal);
    return { ...h, goals };
  });

const buildMilestoneToast = (
  habitName: string,
  oldProgress: number,
  newProgress: number,
  currentGoal: Goal,
  nextGoal: Goal | null,
): ToastConfig | null => {
  if (!currentGoal.is_additive) return null;

  const currentTarget = getGoalTarget(currentGoal);
  const justReached = oldProgress < currentTarget && newProgress >= currentTarget;
  if (!justReached) return null;

  if (currentGoal.tier === 'low') {
    return {
      message: `Low Goal met for ${habitName}. That counts — the Clear Goal is there if you want it.`,
      icon: MILESTONE_ICONS.low,
      color: colors.tier.low,
    };
  } else if (currentGoal.tier === 'clear' && nextGoal) {
    return {
      message: `Clear Goal met for ${habitName}. The Stretch Goal is optional from here.`,
      icon: MILESTONE_ICONS.clear,
      color: colors.tier.clear,
    };
  } else if (currentGoal.tier === 'stretch') {
    return {
      message: `Stretch Goal achieved for ${habitName}! Amazing!`,
      icon: MILESTONE_ICONS.stretch,
      color: colors.tier.stretch,
    };
  }
  return null;
};

/**
 * Name a run milestone the server says this check-in crossed (D18), as one
 * line under whatever the log's own toast already says.
 */
const withRunMilestone = (
  toast: ToastConfig,
  ctx: LogUnitContext,
  result: CheckInResult | undefined,
): ToastConfig => {
  const habit = ctx.next.find((candidate) => candidate.id === ctx.habitId);
  const line = milestoneLine(
    result?.milestones,
    ctx.habitName,
    habit ? streakPeriodKind(habit) : 'day',
  );
  return line === null ? toast : { ...toast, message: `${toast.message}\n${line}` };
};

/**
 * Generic "we recorded your log" toast. Surfaces when a unit log doesn't
 * cross a tier threshold so the user always gets explicit confirmation,
 * not just a few-pixel progress-bar redraw — closes the user-reported
 * "logging units is doing nothing" feedback gap on mobile.
 */
const buildLogConfirmationToast = (habitName: string, amount: number): ToastConfig => ({
  message: `Logged ${amount} for ${habitName}`,
  icon: LOG_CONFIRMATION_ICON,
  color: colors.success,
});

/**
 * Where the program's ladder starts, for a row about to be laid on it. The
 * held anchor -- the server's, mirrored (#3097) -- when there is one; otherwise the same lossy inverse
 * ``syncProgramAnchorFromHabits`` would take at the next load, so an add made
 * with no anchor stored lands AFTER the rows that already exist rather than
 * becoming a new, earlier minimum — which is the whole defect. ``null`` only
 * when neither exists: this row is itself the first rung, and today is what
 * defines the ladder.
 */
const programCadenceBase = (prev: readonly Habit[], tz: string): Date | null => {
  const { programStartDay, programStartDate } = useProgramStore.getState();
  if (programStartDay !== null) return dayKeyToInstant(programStartDay, tz);
  return programStartDate ?? deriveProgramAnchor(prev);
};

/**
 * A carryover row's date is the day the user actually began that habit — their
 * own history, not a slot on the cadence — so it is stamped today and never
 * laid on the ladder, the same exclusion ``deriveProgramAnchor`` already makes.
 */
const startDateForAdd = (
  prev: readonly Habit[],
  isCarryover: boolean,
  slotIndex: number,
  tz: string,
): Date => {
  if (isCarryover) return new Date();
  const base = programCadenceBase(prev, tz);
  return base === null ? new Date() : calculateHabitStartDate(base, slotIndex);
};

/** Keep the optimistic ladder consistent with an atomic timer-habit create. */
const buildAddedGoals = (name: string, tempId: number, input: AddHabitInput): Goal[] =>
  buildTierGoals(name, (ti) => tempId - ti - 1).map((goal) => {
    if (!input.goals) return goal;
    const { target_unit, frequency, frequency_unit } = input.goals;
    return { ...goal, target_unit, frequency, frequency_unit, target: input.goals[goal.tier] };
  });

/**
 * Build a brand-new habit row from a minimal user input. Stage cycles through
 * the ring of ``HabitUtils.stageAtIndex`` (the ten colour names as persisted
 * habit identity keys, not a served-stage lookup) so habits added after the
 * original ten still pick up an aptitude color; the ids are placeholders replaced when the server round-trip
 * succeeds and `loadHabits` rehydrates from the API.
 *
 * `hasClientMintedIds` — not the negative sign — is what keeps those ids off
 * the wire; the timestamp-derived sign convention survives as belt-and-braces
 * and as a readable "this is not a real id" cue in a debugger.
 *
 * The new row's slot comes from its own partition of ``prev``: a program add
 * takes the next non-carryover index, while a carryover add takes the next
 * carryover index and colors from its negative display slot — so mixed lists
 * never inflate either side's slot with the other's count.
 *
 * The date follows that same slot. A program add joins the ladder at its own
 * rung, so it carries exactly the date ``updateStartDates`` in the reorder
 * modal would stamp for that slot — the date its stage badge has always
 * implied — instead of the wall clock, which put the row somewhere no reorder
 * pass would ever leave it and, worse, let a row stamped today undercut the
 * minimum a future anchor is re-derived from. A carryover add keeps today,
 * because its date is the user's own history rather than a slot on the ladder.
 * Past the tenth rung the date saturates at anchor + 252 days while the stage
 * keeps wrapping; that is ``calculateHabitStartDate``'s own behaviour, shared
 * with ``updateStartDates``, and matching it here is the point.
 */
const buildAddedHabitAtSlot = (
  input: AddHabitInput,
  prev: Habit[],
  isCarryover: boolean,
  slotIndex: number,
  tz: string,
): Habit => {
  const stage = stageAtIndex(isCarryover ? carryoverSlot(slotIndex) : slotIndex);
  const tempId = -Date.now();
  const name = input.name.trim();
  return {
    id: tempId,
    stage,
    name,
    icon: input.icon,
    streak: 0,
    energy_cost: input.energy_cost ?? 5,
    energy_return: input.energy_return ?? 5,
    start_date: startDateForAdd(prev, isCarryover, slotIndex, tz),
    goals: buildAddedGoals(name, tempId, input),
    completions: [],
    revealed: input.revealed ?? false,
    hasClientMintedIds: true,
    // Partition-scoped ordinal, not a global one: carryover and program slots
    // each restart at 0, so read sort_order only after splitting by is_carryover.
    sort_order: slotIndex,
    ...(isCarryover ? { is_carryover: true } : {}),
  };
};

/** The slot an append takes: one past the end of the row's own partition. */
const appendSlot = (prev: Habit[], isCarryover: boolean): number =>
  isCarryover ? countCarryover(prev) : prev.filter(isNotCarryoverHabit).length;

/**
 * A brand-new habit at the end of its own partition — the shape every add
 * outside ``insertHabitAt`` takes.
 */
const buildAddedHabit = (
  input: AddHabitInput,
  prev: Habit[],
  isCarryover: boolean,
  tz: string,
): Habit => buildAddedHabitAtSlot(input, prev, isCarryover, appendSlot(prev, isCarryover), tz);

/**
 * The universal program anchor, derived from the habits the program actually
 * governs. It takes the min rather than index 0 in case the list is unsorted,
 * but the min is over an excluded set, which is why this is not named for the
 * minimum it computes: two whole categories of row carry a ``start_date`` that
 * is not a program date at all.
 *
 * Demo-seed tiles are excluded because their hard-coded placeholder dates would
 * otherwise anchor a day-one user's calendar years into the program. Carryover
 * habits are excluded because their date is when the user began that habit in
 * their own life, before the program; letting one win would move every screen's
 * stage and week back to a day the program had not started. A store holding
 * nothing but those two kinds yields no anchor at all, which is the correct
 * answer -- there is no program date in it to find.
 */
const deriveProgramAnchor = (
  habits: ReadonlyArray<{ start_date: Date; isDemoSeed?: boolean; is_carryover?: boolean }>,
): Date | null => {
  let earliest: number | null = null;
  for (const habit of habits.filter(isNotDemoSeed).filter(isNotCarryoverHabit)) {
    const time = new Date(habit.start_date).getTime();
    if (Number.isNaN(time)) continue;
    if (earliest === null || time < earliest) earliest = time;
  }
  return earliest === null ? null : new Date(earliest);
};

/**
 * Fill a MISSING universal program anchor by re-deriving it from the live
 * habits -- the offline / no-server-row fallback, and nothing more.
 *
 * The anchor is the SERVER's (#3097): ``program_started_at`` on
 * ``backend/src/models/stage_progress.py``, which the person picks through
 * ``PUT /stages/program-calendar`` and every reader -- habit reveal, Course
 * drip, prompts, the Map -- counts from. The client store is its cached mirror,
 * written from the server only by ``src/features/Program`` (the session
 * reconcile, the PUT's echo after the scaffolding pick, the reorder modal's
 * date and the Settings edit), so Map, Practice, Course and Journal agree with
 * the server rather than with a second, client-only anchor.
 *
 * This one is DERIVED and subordinate: it writes only when no anchor is held
 * at all -- a returning user whose cached anchor was wiped on logout and whose
 * reconcile has not answered (offline, or no server row yet). A server-adopted
 * anchor is never null, so this can never overwrite one.
 *
 * Program habit dates are laid out FROM the anchor, so the anchor is the input
 * and those dates are its output; deriving it back out of them is a lossy
 * inverse, worth doing only when the input is lost.
 *
 * Demo FALLBACK seeds and carryover habits are filtered out inside
 * ``deriveProgramAnchor``, so a store holding only those yields no anchor and
 * nothing is written.
 *
 * ``useHydrateProgramStore`` (``src/store/useProgramStore.ts``) restores the
 * cached anchor from AsyncStorage on cold start -- a no-op once the server's
 * answer has landed -- which is what makes "no anchor held" here mean
 * "genuinely lost" rather than "not read yet".
 *
 * The ROWS the inverse reads from have three writers of their own, and all
 * three must lay a program row on the cadence for the inverse to be a fixed
 * point: ``OnboardingModal``'s scaffold layout, ``layProgramRows`` (the reorder
 * modal and the Settings edit), and ``buildAddedHabit`` above.
 */
const syncProgramAnchorFromHabits = (tz: string): void => {
  if (useProgramStore.getState().programStartDate !== null) return;
  const anchor = deriveProgramAnchor(getHabits());
  if (anchor === null) return;
  useProgramStore.getState().setProgramStartDay(dayKeyInTZ(anchor, tz));
};

/**
 * The day a scaffolding pass lays its new program rows from, as a
 * ``YYYY-MM-DD`` in the account zone -- or null when it lays none.
 *
 * The picked day is the source of truth: the modal hands over the very
 * ``YYYY-MM-DD`` its picker showed, exactly as the Reorder modal and Settings
 * do, so no instant is ever converted back into a day. A caller that hands
 * over none gets the earliest laid pick read on the DEVICE calendar it was
 * built on (the modal lays from a device midnight) -- never in the account
 * zone, which would read a device-east-of-account pick as the day before and
 * move it back again on every re-scaffold (#3097 review). Seeding the picker
 * from the held anchor and keying the pick are then exact inverses.
 */
const laidStartDay = (
  picks: readonly OnboardingHabit[],
  pickedDay: string | undefined,
): string | null => {
  // ``deriveProgramAnchor`` drops carryover picks, whose dates predate the program.
  const laidAnchor = deriveProgramAnchor(picks.filter((p) => p.keepsOwnBeginning !== true));
  if (laidAnchor === null) return null;
  return pickedDay ?? dayKeyInTZ(laidAnchor, detectDeviceTimezone());
};

/**
 * The day a scaffolding pass starts the program on: the day its new rows are
 * laid from, unless a habit whose beginning is kept began earlier. Such a habit
 * carries the server's own date, an account-zone midnight, so it is read in the
 * account zone; an earlier one still anchors the program, as the earliest pick
 * always has.
 */
const scaffoldStartDay = (
  picks: readonly OnboardingHabit[],
  laidDay: string | null,
  zone: string,
): string | null => {
  const days = picks
    .filter((p) => p.keepsOwnBeginning === true)
    .map((p) => deriveProgramAnchor([p]))
    .filter((anchor): anchor is Date => anchor !== null)
    .map((anchor) => dayKeyInTZ(anchor, zone));
  if (laidDay !== null) days.push(laidDay);
  return days.reduce<string | null>(
    (earliest, day) => (earliest === null || day < earliest ? day : earliest),
    null,
  );
};

/**
 * Re-lay the pass's new rows from the account-zone instant of ``laidDay``, the
 * way ``layProgramRows`` lays them for the reorder modal and Settings (#3097
 * re-review). The modal lays its picks from the DEVICE midnight of that day;
 * keyed in the account zone, a device east of the account would post every row
 * a day before the anchor the PUT just fixed. Each row keeps its whole-day
 * place on the cadence -- only the base instant moves. A habit whose beginning
 * is kept is left exactly as it is.
 */
const layFromAccountDay = (plan: HabitMergePlan, laidDay: string, zone: string): HabitMergePlan =>
  layOntoDay(plan, laidDay, laidDay, zone);

/**
 * ``layFromAccountDay`` with the base moved: rows the modal laid from the
 * device midnight of ``pickedDay`` keep their whole-day place on the cadence
 * and are laid from the account-zone instant of ``ontoDay`` instead. A habit
 * whose beginning is kept is left exactly as it is.
 */
const layOntoDay = (
  plan: HabitMergePlan,
  pickedDay: string,
  ontoDay: string,
  zone: string,
): HabitMergePlan => {
  const deviceStart = new Date(`${pickedDay}T00:00:00`).getTime();
  const accountStart = dayKeyToInstant(ontoDay, zone).getTime();
  const relay = (start: Date): Date => {
    const days = Math.floor((new Date(start).getTime() - deviceStart) / MS_PER_DAY);
    return new Date(accountStart + days * MS_PER_DAY);
  };
  return plan.map((disposition) =>
    'habit' in disposition && disposition.habit.keepsOwnBeginning !== true
      ? {
          ...disposition,
          habit: { ...disposition.habit, start_date: relay(disposition.habit.start_date) },
        }
      : disposition,
  );
};

/** What a scaffolding save's anchor write came to, as the row save reads it. */
type ScaffoldAnchorResult =
  /** The picked day stands -- sent, not needed, or held/unsent: rows keep it. */
  | 'stands'
  /** The server refused the day: the running anchor stands, and rows follow it (#3748). */
  | 'refused'
  /** The session that saved ended while the write was out: write nothing more. */
  | 'ended';

/**
 * The merge a scaffolding save writes once its anchor write has answered. When
 * the picked day stands that is the merge already laid. A REFUSED day (#3748)
 * leaves the new rows laid from the running pass's own day instead, exactly as
 * a save that picked no new day would lay them, and moves the optimistic store
 * onto those dates. Nothing changes when no rows were laid, the device holds no
 * running day, or the running day is the one picked. Only ``start_date`` is reconciled, by id: the
 * re-plan mints the same ids over the same snapshot and differs in nothing
 * else, so no row is added, dropped or duplicated.
 */
const layFromRunningPass = (
  anchored: ScaffoldAnchorResult,
  picked: HabitMergePlan,
  existing: readonly Habit[],
  laid: { ops: HabitMergeOps; laidDay: string | null; zone: string },
): HabitMergeOps => {
  const runningDay = useProgramStore.getState().programStartDay;
  if (
    anchored !== 'refused' ||
    laid.laidDay === null ||
    runningDay === null ||
    runningDay === laid.laidDay
  )
    return laid.ops;
  const relaid = planHabitMerge(layOntoDay(picked, laid.laidDay, runningDay, laid.zone), existing);
  const laidAt = new Map(laid.ops.nextStore.map((row) => [row.id, row.start_date]));
  const moved = new Map(
    relaid.nextStore
      .filter((row) => laidAt.get(row.id) !== row.start_date)
      .map((row) => [row.id, row.start_date]),
  );
  setHabits(
    getHabits().map((row) => {
      const start = moved.get(row.id);
      return start === undefined ? row : { ...row, start_date: start };
    }),
  );
  return relaid;
};

/**
 * Send the scaffolding pass's start date to the server before any row is
 * created (#3097), so the anchor every reader counts from is the day the person
 * picked rather than the day the server would otherwise stamp. Skipped once
 * begin-again has fixed the date, and when the server already holds this day.
 *
 * A REFUSAL keeps the prior anchor, says so, and resolves ``'refused'``: the
 * habits still save, laid from that prior anchor rather than the refused day
 * (#3748), so they are exactly what a save that picked no new day would write.
 * A dropped connection keeps the prior anchor and says so too, but resolves
 * ``'stands'``: the PUT may have landed, and the habits keep the day picked.
 *
 * A FIRST pick that could not be sent has no prior anchor to keep: it is held
 * for the next session's reconcile to send again, the device counts from it
 * meanwhile -- so the habits keep it (``'stands'``) -- and the copy says so
 * rather than promising an earlier date that does not exist.
 *
 * Resolves ``'ended'`` when the session that made the pick ended while the PUT
 * was out (#3097 re-review): nothing is held, written or said, because the
 * device -- and the pending key -- may now belong to someone else, and the
 * caller writes nothing further for an account that is no longer here.
 */
const commitScaffoldStart = async (
  day: string | null,
  zone: string,
  notify: ScaffoldSaveNotify,
): Promise<ScaffoldAnchorResult> => {
  if (day === null || !needsScaffoldPut(day)) return 'stands';
  const firstPick = useProgramStore.getState().programStartDay === null;
  const scope = captureAuthScope();
  const outcome = await commitProgramStart(day, { tz: zone });
  if (!isAuthScopeCurrent(scope)) return 'ended';
  if (outcome.kind === 'saved') return 'stands';
  if (outcome.kind === 'unsaved' && firstPick) {
    return (await holdFirstPick(day, scope, notify)) ? 'stands' : 'ended';
  }
  notify(outcome.message);
  return outcome.kind === 'refused' ? 'refused' : 'stands';
};

/** Whether ``day`` needs sending: not once begin-again fixed it, nor when the server holds it. */
const needsScaffoldPut = (day: string): boolean => {
  const { programStartLocked, programStartDay, anchorSource } = useProgramStore.getState();
  return !programStartLocked && !(anchorSource === 'server' && day === programStartDay);
};

/**
 * Hold an unsent first pick for the account that made it, and count from it
 * meanwhile. ``false`` when that session ended while the hold was written.
 */
const holdFirstPick = async (
  day: string,
  scope: AuthScope,
  notify: ScaffoldSaveNotify,
): Promise<boolean> => {
  const held = useProgramStore.getState();
  await holdPendingProgramStart({
    owner: scope.owner,
    day,
    priorServerDay: held.anchorSource === 'server' ? held.programStartDay : null,
  });
  if (!isAuthScopeCurrent(scope)) return false;
  useProgramStore.getState().setProgramStartDay(day);
  notify(PROGRAM_START_PENDING_COPY);
  return true;
};

/**
 * Where a scaffolding save's start-day message goes when its caller names no
 * place: a native alert. The modal always names one -- ``Alert.alert`` shows
 * nothing on react-native-web (#3728) -- so this is the fallback for callers
 * that drive the save directly.
 */
const alertScaffoldNotice: ScaffoldSaveNotify = (message) => {
  Alert.alert(SYNC_FAILURE_TITLE, message);
};

/**
 * Open the pass a scaffolding save asks for (#3728): ``POST /stages/passes``
 * with the picked day, exactly once, before any habit row is written. Every
 * such save opens one -- the same day the server already holds included --
 * so nothing is skipped.
 *
 * A REFUSAL leaves the running pass running, says so, and resolves
 * ``'refused'``: the habits still save, laid from the running pass's own day
 * rather than the refused one (#3748), so a refusal leaves them exactly as a
 * save that picked no new day would. A dropped connection says so too but
 * resolves ``'stands'``: the POST may have landed, so the habits keep the day
 * picked. Nothing is held for replay: unlike a first pick there is a pass to
 * fall back on, and the person who saw it fail can save again.
 *
 * Resolves ``'ended'`` when the session that saved ended while the POST was out.
 */
const commitScaffoldPass = async (
  day: string | null,
  zone: string,
  notify: ScaffoldSaveNotify,
): Promise<ScaffoldAnchorResult> => {
  if (day === null) return 'stands';
  const scope = captureAuthScope();
  const outcome = await commitPassStart(day, { tz: zone });
  if (!isAuthScopeCurrent(scope)) return 'ended';
  if (outcome.kind === 'saved') return 'stands';
  notify(outcome.message);
  return outcome.kind === 'refused' ? 'refused' : 'stands';
};

interface ScaffoldAnchorWrite {
  /** The save opens a new pass (#3728) rather than correcting pass 1's start. */
  opensPass: boolean;
  /** The day the picker showed: what a new pass opens on, as picked. */
  pickedDay: string | null;
  /** The day a correction anchors pass 1 to (an earlier kept habit's, if any). */
  correctionDay: string | null;
  zone: string;
  notify: ScaffoldSaveNotify;
}

/**
 * Send a scaffolding save's day before any row is written: as a new pass on
 * the picked day once there is a pass to keep (#3728) -- a save that keeps
 * every habit and adds none included -- else as pass 1's own start, so the
 * Map, Practice, Course, Journal and habit reveal all count from the day the
 * person chose. ``'refused'`` when the server turned the day down, so the rows
 * are laid from the running anchor instead (#3748); ``'ended'`` when the
 * session that saved has ended.
 */
const commitScaffoldAnchor = (write: ScaffoldAnchorWrite): Promise<ScaffoldAnchorResult> =>
  write.opensPass
    ? commitScaffoldPass(write.pickedDay, write.zone, write.notify)
    : commitScaffoldStart(write.correctionDay, write.zone, write.notify);

const syncOnboardingHabits = async (fullHabits: readonly Habit[], tz: string): Promise<void> => {
  for (const habit of fullHabits) {
    try {
      await habitsApi.create(toApiPayload(habit, tz));
    } catch {
      reportDiagnostic('habit_save_failed');
    }
  }
};

/**
 * Let a habit go, everywhere it lives. The reminder cancellation runs for every
 * released row — the user asked for the tile to go — while the DELETE is
 * withheld from a row the server never issued ids for, because a demo tile's
 * fabricated id collides with a real habit's and the delete cascades that
 * habit's goals and completions irreversibly.
 */
const releaseOne = async (habit: Habit): Promise<void> => {
  // Fire-and-forget, exactly as ``deleteHabit`` does it: the reminder is device
  // state, and awaiting it here would let a local scheduling failure be read as
  // a failed release — putting back a habit the user let go of, or, for a row
  // with no server id at all, reporting a sync failure for something that was
  // never going to leave the device.
  void cancelForHabit(habit.id);
  if (!isServerBackedHabit(habit)) return;
  await habitsApi.delete(habit.id);
};

/**
 * Run the releases and report which rows are still there. The blanket
 * ``revertOnFailure`` restore is deliberately not used: by the time a release
 * can fail, later phases of the same pass may already have committed, and
 * restoring the whole pre-merge array would throw those away and leave the
 * store further from the server than the failure did. So the repair is scoped
 * to the row that did not go, and the trailing reload reconciles the rest.
 */
const releaseHabits = async (releases: readonly Habit[]): Promise<Habit[]> => {
  if (releases.length === 0) return [];
  const results = await Promise.allSettled(releases.map(releaseOne));
  const stillHere: Habit[] = [];
  let firstError: unknown = null;
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return;
    const habit = releases[index];
    if (habit !== undefined) stillHere.push(habit);
    firstError ??= result.reason;
  });
  if (stillHere.length > 0) {
    Alert.alert(
      SYNC_FAILURE_TITLE,
      formatApiError(firstError, {
        fallback:
          "We couldn't let go of every habit on the server. The ones that stayed are back in " +
          'your list — check your connection and try again.',
      }),
    );
  }
  return stillHere;
};

/** Per-row tolerance, matching the create loop: one bad row does not stop the pass. */
const pushHabitUpdates = async (
  { updates, offeredAgain }: HabitMergeOps,
  tz: string,
): Promise<void> => {
  for (const habit of updates) {
    try {
      await habitsApi.update(habit.id, {
        ...toApiPayload(habit, tz),
        ...(offeredAgain.has(habit.id) ? { offer_again: true } : {}),
      });
    } catch {
      reportDiagnostic('habit_update_failed');
    }
  }
};

/**
 * Accept the modal's picks or a caller's own plan. A pick is a chip the user
 * tapped and carries a string key; a disposition names a `kind`. An empty list
 * is the same pass either way — every existing row is retained — so the
 * ambiguity at zero length has no consequence.
 */
const asMergePlan = (
  input: readonly OnboardingHabit[] | HabitMergePlan,
  existing: readonly Habit[],
): HabitMergePlan => {
  const [first] = input;
  if (first !== undefined && 'kind' in first) return input as HabitMergePlan;
  return deriveMergePlan(input as readonly OnboardingHabit[], existing);
};

/**
 * The three phases, in the one order that works. Each is awaited to completion
 * before the next begins, because a released name is only free for a create to
 * reuse once its DELETE has landed — the server's unique index on
 * ``lower(trim(name))`` does not know the row is on its way out, and a
 * create-first order turns the reuse back into the swallowed 409 the merge
 * exists to remove.
 */
const commitHabitMerge = async (ops: HabitMergeOps, tz: string): Promise<Habit[]> => {
  const stillHere = await releaseHabits(ops.releases);
  await pushHabitUpdates(ops, tz);
  await syncOnboardingHabits(ops.creates, tz);
  return stillHere;
};

/** Cadence for a habit with no goals yet: score by the day, as before. */
const DAILY_CADENCE: Pick<Goal, 'frequency_unit'> = { frequency_unit: 'per_day' };

const applyLogUnit = (
  habit: Habit,
  amount: number,
  tz: string,
  date?: Date,
): { updatedHabit: Habit; oldProgress: number; newProgress: number } => {
  // Current-period progress -- the same total ``getGoalTarget`` scores --
  // so a milestone toast fires when this log crosses a tier *in the goal's
  // own period*: today for a daily goal, this ISO week / calendar month for a
  // weekly / monthly one (every tier shares one cadence). The caller forwards
  // the user's IANA zone so the bucket boundary matches the tile. ``date``
  // backfills a missed day; a log outside the current period leaves its
  // progress untouched so no milestone celebration fires for it.
  const cadence = habit.goals[0] ?? DAILY_CADENCE;
  const oldProgress = unitsInCurrentPeriod(habit, cadence, tz);
  const updatedHabit = logHabitUnits(habit, amount, date, tz);
  const newProgress = unitsInCurrentPeriod(updatedHabit, cadence, tz);
  return { updatedHabit, oldProgress, newProgress };
};

/**
 * Closed-over snapshot for one logUnit operation. Capturing `prev` and
 * `next` here (rather than re-reading the store inside `rollback`) is
 * what lets BUG-FE-HABIT-001 stay closed under concurrent mutations: if
 * a second log lands while the first is in flight, each mutate has its
 * own context and rolls back to the right baseline.
 */
export interface LogUnitContext {
  /** Captured before computation; later account lifecycles cannot reuse this act. */
  scope: HabitMutationScope;
  /** Habit whose optimistic row and authoritative server streak this operation owns. */
  habitId: number;
  prev: Habit[];
  next: Habit[];
  habitName: string;
  /** Amount of units the caller logged in this operation. */
  amount: number;
  /** Stable identity shared by the optimistic row, foreground request, and queued replay. */
  operationId: string;
  oldProgress: number;
  newProgress: number;
  currentGoal: Goal;
  nextGoal: Goal | null;
  /**
   * ``YYYY-MM-DD`` day to backfill, sent to the API as ``completed_on``.
   * ``undefined`` when the log is for today — the server then defaults
   * the completion to the current wall-clock time.
   */
  completedOn?: string;
  /** Calendar day whose optimistic rows the authoritative response replaces. */
  dayKey: string;
  /** Account timezone used to bucket those rows. */
  timezone: string;
  /** Demo-seed tile: its goal id is client-fabricated, so a queued check-in could never post. */
  isDemoSeed?: boolean;
  /** The current goal's id when the server issued it; null when this device minted it. */
  serverGoalId: number | null;
}

/**
 * Tail promise for each habit/day's signed-unit stream.
 *
 * The backend serializes the arithmetic, but the two HTTP responses from rapid
 * taps can still arrive in reverse order. Reconciliation uses each response's
 * authoritative ``day_units``; allowing an older response to run last would
 * therefore move the tile backwards until the next refresh. Chaining only
 * matching habit/day commits preserves the writer's order without delaying a
 * log for another habit or calendar day. A rejected predecessor is deliberately
 * swallowed only for sequencing: its own caller still receives that rejection,
 * while the later log remains independently eligible to post.
 */
const logUnitCommitTails = new Map<string, Promise<unknown>>();

const serializeLogUnitCommit = <T>(key: string, operation: () => Promise<T>): Promise<T> => {
  const predecessor = logUnitCommitTails.get(key) ?? Promise.resolve();
  const current = predecessor.catch(() => undefined).then(operation);
  let tracked!: Promise<T>;
  tracked = current.finally(() => {
    if (logUnitCommitTails.get(key) === tracked) logUnitCommitTails.delete(key);
  });
  logUnitCommitTails.set(key, tracked);
  return tracked;
};

/** Namespace one durable log act for the route's ``Idempotency-Key`` header. */
const logUnitIdempotencyKey = (operationId: string): string => `log-unit:${operationId}`;

// ---------------------------------------------------------------------------
// Store bindings — tiny adapters so service methods read/write the store
// without forcing consumers to thread it through. `useHabitStore.getState()`
// gives us plain-object access suitable for testing with mocks.
// ---------------------------------------------------------------------------

const setHabits = (habits: Habit[]): void => {
  useHabitStore.getState().setHabits(habits);
};

const setLoading = (loading: boolean): void => {
  useHabitStore.getState().setLoading(loading);
};

const setError = (error: string | null): void => {
  useHabitStore.getState().setError(error);
};

const getHabits = (): Habit[] => useHabitStore.getState().habits;

/** Collapse one habit/day to the authoritative total returned by the server. */
const withConfirmedHabitDay = (
  habit: Habit,
  dayKey: string,
  timezone: string,
  result: CheckInResult,
  optimisticCompletionId?: string,
): Habit => {
  const completions = habit.completions ?? [];
  const affected = completions.filter((entry) => completionDayKey(entry, timezone) === dayKey);
  const unaffected = completions.filter((entry) => completionDayKey(entry, timezone) !== dayKey);
  const confirmedIndex = optimisticCompletionId
    ? affected.findIndex((entry) => entry.id === optimisticCompletionId)
    : affected.length - 1;
  const confirmed = confirmedIndex >= 0 ? affected[confirmedIndex] : affected.at(-1);
  // A later tap is applied optimistically before this request can settle. Keep
  // those rows on top of the server's answer; otherwise confirmation of a
  // preceding `set` visibly erases the following +/− until its queued request
  // completes, making an immediate log look several network round-trips slow.
  const stillOptimistic = confirmedIndex >= 0 ? affected.slice(confirmedIndex + 1) : [];
  return {
    ...habit,
    streak: result.streak,
    completions: [
      ...unaffected,
      {
        id: confirmed?.id ?? uuidv4(),
        timestamp: confirmed?.timestamp ?? dayKeyToInstant(dayKey, timezone),
        local_day: dayKey,
        completed_units: result.day_units,
      },
      ...stillOptimistic,
    ],
  };
};

/** Reconcile and persist one server-confirmed habit/day in the live store. */
const reconcileStoredHabitDay = (
  habitId: number,
  dayKey: string,
  timezone: string,
  result: CheckInResult,
  optimisticCompletionId?: string,
): void => {
  const next = getHabits().map((habit) =>
    habit.id === habitId
      ? withConfirmedHabitDay(habit, dayKey, timezone, result, optimisticCompletionId)
      : habit,
  );
  setHabits(next);
  void persistHabits(next);
};

/** Confirm measured time without inventing an optimistic history row. */
const withQuietLogConfirmation = (
  habits: Habit[],
  ctx: LogUnitContext,
  result: CheckInResult,
  later: ReadonlySet<string>,
): Habit[] => {
  const prepared = ctx.next.find((habit) => habit.id === ctx.habitId)!;
  const timestamp = prepared.completions!.find(
    (completion) => completion.id === ctx.operationId,
  )!.timestamp;
  const confirm = (habit: Habit): Habit => ({
    ...habit,
    streak: result.streak,
    last_completion_date:
      habit.last_completion_date && new Date(habit.last_completion_date) > new Date(timestamp)
        ? habit.last_completion_date
        : timestamp,
    completions: [
      ...(habit.completions ?? []).filter(
        (completion) => completionDayKey(completion, ctx.timezone) !== ctx.dayKey,
      ),
      { id: ctx.operationId, timestamp, local_day: ctx.dayKey, completed_units: result.day_units },
      ...(habit.completions ?? []).filter(
        (completion) => completion.id !== undefined && later.has(completion.id),
      ),
    ],
  });
  if (!habits.some((habit) => habit.id === ctx.habitId)) return [...habits, confirm(prepared)];
  return habits.map((habit) => (habit.id === ctx.habitId ? confirm(habit) : habit));
};

/**
 * Per-habit promise mutex for notification rescheduling (BUG-FE-HABIT-005).
 *
 * Two rapid ``updateHabit`` calls on the same habit used to interleave:
 * the second would read the pre-first-edit ``notificationIds`` (still in
 * the store because the first call had not yet flushed its return value)
 * and double-schedule on the device.  Chaining each habit's reschedule
 * onto the prior one and then writing the returned ids back into the
 * store before persisting closes both halves of the race.
 */
const rescheduleQueue: Map<number, Promise<void>> = new Map();

const rescheduleAndPersist = (habit: Habit, scope: HabitMutationScope): Promise<void> => {
  if (!habit.id) return Promise.resolve();
  const habitId = habit.id;
  const prior = rescheduleQueue.get(habitId) ?? Promise.resolve();
  const next = prior
    .catch(() => undefined)
    .then(async () => {
      if (!scope.current()) return;
      const live = getHabits().find((h) => h.id === habitId);
      const target: Habit = live ?? habit;
      const ids = await updateHabitNotifications(target);
      if (!scope.current()) return;
      const refreshed: Habit = { ...target, notificationIds: ids };
      setHabits(getHabits().map((h) => (h.id === habitId ? refreshed : h)));
      await persistHabits(getHabits());
    });
  rescheduleQueue.set(habitId, next);
  return next;
};

// ---------------------------------------------------------------------------
// API sync helpers — every mutation optimistically updates the store and
// rolls back on network failure.
// ---------------------------------------------------------------------------

const handleApiSuccess = async (
  apiHabits: Awaited<ReturnType<typeof habitsApi.listAll>>,
  tz: string,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  // A 200 is authoritative even when it is empty. Strip any demo tiles left by
  // an earlier failed request so recovered connectivity cannot keep presenting
  // fictional history as though the server returned it. Real optimistic/cache
  // rows remain for the stuck-user recovery below.
  const live = getHabits();
  const liveWithoutDemo = live.filter(isNotDemoSeed);
  if (liveWithoutDemo.length !== live.length) {
    setHabits(liveWithoutDemo);
    await persistHabits(liveWithoutDemo);
  }
  if (!scope.current()) return;
  if (apiHabits.length > 0) {
    const mapped = mapApiHabits(apiHabits, tz);
    setHabits(mapped);
    await persistHabits(mapped);
  }
};

const handleApiError = (err: unknown, hasCachedData: boolean): void => {
  reportDiagnostic('habits_load_failed');
  // A legacy cache or an earlier demo request may still have fixture rows in
  // memory. Outside explicit demo mode they are not data and cannot suppress
  // the real error state.
  const live = getHabits();
  const liveWithoutDemo = live.filter(isNotDemoSeed);
  if (!HABIT_DEMO_MODE && liveWithoutDemo.length !== live.length) {
    setHabits(liveWithoutDemo);
  }
  if (hasCachedData || liveWithoutDemo.length > 0) return;
  setError(
    formatApiError(err, {
      fallback: "We couldn't load your habits. Check your connection, then pull down to try again.",
    }),
  );
  if (HABIT_DEMO_MODE) setHabits(FALLBACK_HABITS);
};

type FetchResult = { kind: 'ok'; count: number } | { kind: 'error' } | { kind: 'stale' };

const fetchFromApi = async (
  hasCachedData: boolean,
  tz: string,
  scope: HabitMutationScope,
): Promise<FetchResult> => {
  try {
    if (!scope.current()) return { kind: 'stale' };
    const apiHabits = await habitsApi.listAll(...scope.credentials);
    if (!scope.current()) return { kind: 'stale' };
    await handleApiSuccess(apiHabits, tz, scope);
    if (!scope.current()) return { kind: 'stale' };
    setError(null);
    return { kind: 'ok', count: apiHabits.length };
  } catch (err) {
    if (!scope.current()) return { kind: 'stale' };
    handleApiError(err, hasCachedData);
    return { kind: 'error' };
  }
};

/** Re-push cached habits when the server has none — the caller re-fetches. */
const recoverStuckHabits = async (
  cached: Habit[],
  tz: string,
  scope: HabitMutationScope,
): Promise<void> => {
  for (const habit of cached) {
    if (!scope.current()) return;
    try {
      // ``POST /habits/`` seeds default goal targets; the caller re-fetches
      // and then replays cached customizations via
      // ``replayCachedGoalTargets`` (#286).
      await habitsApi.create(toApiPayload(habit, tz), ...scope.credentials);
    } catch {
      // Best-effort; partial recovery is still better than the stuck state.
      // Surface to console so Sentry / CI can flag chronic recovery failures.
      if (scope.current()) reportDiagnostic('habit_recovery_failed');
    }
  }
};

/** Order-sensitive equality with null/undefined/empty treated as "every day". */
const sameDaysOfWeek = (a: string[] | undefined, b: string[] | undefined): boolean => {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((day, i) => day === right[i]);
};

/**
 * The cached group association, kept only if that group still exists
 * server-side — recovery may have outlived the groups the id pointed at,
 * and PUTting a dead id would fail the whole goal replay.
 */
const sanitizedGroupId = (cached: Goal, validGroupIds: Set<number>): number | null =>
  cached.goal_group_id != null && validGroupIds.has(cached.goal_group_id)
    ? cached.goal_group_id
    : null;

/** Server-side goal-group ids, for validating cached associations. */
const fetchServerGroupIds = async (scope: HabitMutationScope): Promise<Set<number>> => {
  try {
    const groups = await goalGroupsApi.list(...scope.credentials);
    return new Set(groups.map((g) => g.id));
  } catch {
    // Best-effort: with no list, replay proceeds without associations.
    return new Set();
  }
};

/** True when the cached goal carries values the freshly-seeded one lacks. */
const goalNeedsReplay = (cached: Goal, fresh: Goal, validGroupIds: Set<number>): boolean =>
  cached.target !== fresh.target ||
  cached.target_unit !== fresh.target_unit ||
  cached.frequency !== fresh.frequency ||
  cached.frequency_unit !== fresh.frequency_unit ||
  cached.is_additive !== fresh.is_additive ||
  sanitizedGroupId(cached, validGroupIds) !== (fresh.goal_group_id ?? null) ||
  !sameDaysOfWeek(cached.days_of_week, fresh.days_of_week);

/** PUT one cached customization onto its freshly-seeded server goal. */
const replayOneGoal = async (
  cached: Goal,
  freshGoalId: number,
  title: string,
  validGroupIds: Set<number>,
  scope: HabitMutationScope,
): Promise<void> => {
  await goalsApi.update(
    freshGoalId,
    {
      title,
      tier: cached.tier,
      target: cached.target,
      target_unit: cached.target_unit,
      frequency: cached.frequency,
      frequency_unit: cached.frequency_unit,
      is_additive: cached.is_additive,
      // Full-replace PUT: omitting these would wipe surviving values.
      goal_group_id: sanitizedGroupId(cached, validGroupIds),
      days_of_week: cached.days_of_week ?? null,
    },
    ...scope.credentials,
  );
};

/** Copy cached values onto each fresh goal whose tier the server accepted. */
const mergeReplayedGoals = (
  habit: Habit,
  cachedHabit: Habit,
  replayedTiers: Set<string>,
  validGroupIds: Set<number>,
): Habit => ({
  ...habit,
  goals: habit.goals.map((fg) => {
    if (!replayedTiers.has(fg.tier)) return fg;
    const cg = cachedHabit.goals.find((g) => g.tier === fg.tier);
    if (!cg) return fg;
    return {
      ...fg,
      target: cg.target,
      target_unit: cg.target_unit,
      frequency: cg.frequency,
      frequency_unit: cg.frequency_unit,
      is_additive: cg.is_additive,
      // Mirror what the PUT actually sent, not the raw cached value.
      goal_group_id: sanitizedGroupId(cg, validGroupIds),
      days_of_week: cg.days_of_week,
    };
  }),
});

/** Replay one habit's customized goals; returns the tiers the server accepted. */
const replayHabitGoals = async (
  cachedHabit: Habit,
  freshHabit: Habit,
  validGroupIds: Set<number>,
  scope: HabitMutationScope,
): Promise<Set<string>> => {
  const replayedTiers = new Set<string>();
  for (const cachedGoal of cachedHabit.goals) {
    if (!scope.current()) return replayedTiers;
    const freshGoal = freshHabit.goals.find((g) => g.tier === cachedGoal.tier);
    if (!freshGoal?.id || !goalNeedsReplay(cachedGoal, freshGoal, validGroupIds)) continue;
    try {
      await replayOneGoal(cachedGoal, freshGoal.id, freshGoal.title, validGroupIds, scope);
      replayedTiers.add(cachedGoal.tier);
    } catch {
      if (scope.current()) reportDiagnostic('goal_recovery_failed');
    }
  }
  return replayedTiers;
};

/**
 * Replay cached goal customizations onto freshly-recovered habits (#286),
 * matched by (habit name, tier). Best-effort per goal; the store merges
 * only server-accepted tiers. Reads the immutable ``fresh`` snapshot —
 * deliberately NOT ``applyGoalUpdate``, whose in-place tier normalization
 * would cascade phantom replays. Goal-group associations replay only when
 * the group still exists server-side; days_of_week replays verbatim.
 */
const replayCachedGoalTargets = async (
  cached: Habit[],
  fresh: Habit[],
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  const validGroupIds = await fetchServerGroupIds(scope);
  for (const cachedHabit of cached) {
    if (!scope.current()) return;
    const freshHabit = fresh.find((h) => h.name === cachedHabit.name);
    if (!freshHabit?.id) continue;
    const replayedTiers = await replayHabitGoals(cachedHabit, freshHabit, validGroupIds, scope);
    if (!scope.current()) return;
    if (replayedTiers.size === 0) continue;
    const next = getHabits().map((h) =>
      h.id === freshHabit.id ? mergeReplayedGoals(h, cachedHabit, replayedTiers, validGroupIds) : h,
    );
    setHabits(next);
    void persistHabits(next);
  }
};

interface HabitMutationScope {
  credentials: [] | [string];
  current: () => boolean;
  authorized: boolean;
  /** `habitSyncScopeKey` of the account and session captured (#3328). */
  syncKey: string;
}

/**
 * Pin a mutation to the account AND the authentication session that started
 * it. The account generation alone misses an in-place reauthentication: a 401
 * keeps the active account, and the same account signing back in is a no-op
 * for the generation, so an old create/log could roll back or confirm over the
 * rows the new session hydrated (#3326). The auth session moves at
 * reauthentication entry and on every sign-in, but not on a token refresh, so
 * a renewed credential keeps its in-flight work.
 */
const captureHabitMutationScope = (): HabitMutationScope => {
  const generation = getActiveUserGeneration();
  const session = getAuthSession();
  const token = captureSessionToken();
  const owner = getActiveUser();
  return {
    credentials: token === undefined ? [] : [token],
    current: () => generation === getActiveUserGeneration() && session === getAuthSession(),
    syncKey: habitSyncScopeKey(generation, session),
    authorized:
      !isActiveUserTransitioning() &&
      (owner === null
        ? token === undefined
        : token !== undefined && parseUserId(decodeJwtPayload(token)?.sub) === owner),
  };
};

/**
 * On write failure, roll the optimistic state back and explain to the user
 * what happened + what to do next. The fallback copy is intentionally
 * specific to the operation (e.g. "couldn't save that check-in") rather
 * than a generic "something went wrong" — users need to know whether to
 * retry or just refresh.
 *
 * Restores BOTH the in-memory store AND the on-disk snapshot. The
 * mutation paths that call this helper (``updateHabit``, ``deleteHabit``,
 * ``updateGoal``, ``setEmojiForHabit``, ``saveHabitOrder``) all
 * optimistically ``persistHabits(next)`` before the API round-trip, so a
 * pure ``setHabits(prev)`` rollback would leave AsyncStorage holding the
 * failed write. A cold relaunch (process kill + reopen) would then
 * rehydrate from disk and silently diverge from the server — exactly
 * the cold-rehydrate failure mode this PR's emoji/order fixes set out
 * to close. Mirrors the pattern in ``rollbackLogUnitContext``.
 */
const revertOnFailure = (
  prev: Habit[],
  fallback: string,
  scope = captureHabitMutationScope(),
): ((err: unknown) => void) => {
  const restore = restoreRows(prev, scope);
  return (err: unknown) => {
    if (!restore()) return;
    Alert.alert(SYNC_FAILURE_TITLE, formatApiError(err, { fallback }));
  };
};

/**
 * The silent half of ``revertOnFailure``: put ``prev`` back in the store and on
 * disk, for a caller that tells the person itself. The returned function says
 * whether it ran -- a write from a lifecycle that has since ended restores
 * nothing.
 */
function restoreRows(prev: Habit[], scope = captureHabitMutationScope()): () => boolean {
  return () => {
    if (!scope.current()) return false;
    setHabits(prev);
    void persistHabits(prev);
    return true;
  };
}

/** The alert a refused reorder raises when no start date moved with it. */
export const HABIT_ORDER_NOT_SAVED_COPY =
  "We couldn't save the new habit order. Your previous order was restored — check your connection and try again.";

/**
 * Copy for a start date the server took whose habit rows could not be moved to
 * match. Saving the same date again is safe: the anchor PUT is idempotent and
 * the rows are re-laid from it.
 */
export const HABIT_ROWS_NOT_MOVED_COPY =
  "Your new start date saved, but your habits' start dates didn't move to match. Check your connection and save the date again.";

/**
 * What a Settings start-date change came to: the anchor's own outcome, or --
 * when the server took the date but the program rows could not follow --
 * ``rows_unsaved``, so the screen never reports a plain "saved" over rows still
 * laid from the old day (#3097 review).
 */
export type ProgramStartChangeOutcome =
  ProgramStartOutcome | { kind: 'rows_unsaved'; message: string };

/**
 * Stamp ``ordered`` into the store and on disk, then PUT every server-backed
 * row. Resolves whether every PUT landed; on a refusal ``onFailure`` runs once
 * (one deterministic rollback, never one per failed PUT) and it resolves
 * false. Never rejects.
 */
const commitOrderedRows = async (
  ordered: Habit[],
  zone: string,
  onFailure: (_err: unknown) => unknown,
): Promise<boolean> => {
  const stamped = stampPositionalOrder(ordered);
  setHabits(stamped);
  void persistHabits(stamped);
  const updates: Array<Promise<unknown>> = [];
  for (const habit of stamped) {
    if (!isServerBackedHabit(habit)) continue;
    updates.push(habitsApi.update(habit.id, toApiPayload(habit, zone)));
  }
  if (updates.length === 0) return true;
  return Promise.all(updates).then(
    () => true,
    (err: unknown) => {
      onFailure(err);
      return false;
    },
  );
};

/**
 * Copy for a pending pass the server moved whose habit rows could not follow
 * (#3762). Saving again is safe: the move is not sent twice, and the rows are
 * re-cascaded from the day the pass now begins.
 */
export const PASS_HABITS_NOT_MOVED_COPY =
  "Your next pass moved, but its habits' start dates didn't move with it. Check your connection and save again.";

/**
 * Move the habits waiting for a pending pass with it (#3762): every row being
 * recalculated -- a locked program habit -- is re-cascaded from ``toDay`` at
 * its own slot's interval (``recalculatePassRows``), in the store, on disk and
 * on the server. Only the rows that moved are PUT, each once; an unlocked habit
 * keeps its own date whatever that date is. Resolves whether every PUT landed;
 * a refusal puts every row back silently, for the caller to say so. Never
 * rejects.
 */
const movePassHabits = async (toDay: string, zone: string): Promise<boolean> => {
  const scope = captureHabitMutationScope();
  if (!scope.authorized) return false;
  const prev = getHabits();
  const next = recalculatePassRows(prev, toDay, zone);
  const moved = next.filter((habit, index) => habit !== prev[index]);
  if (moved.length === 0) return true;
  setHabits(next);
  void persistHabits(next);
  const updates = moved
    .filter(isServerBackedHabit)
    .map((habit) => habitsApi.update(habit.id, toApiPayload(habit, zone), ...scope.credentials));
  return Promise.all(updates).then(
    () => true,
    () => {
      restoreRows(prev, scope)();
      return false;
    },
  );
};

/**
 * Optimistically apply a new unlock (``revealed``) state and PUT each affected
 * row to the API. Shared by the bulk reveal/re-lock affordances and the
 * single-habit unlock so all three persist the flag server-side rather than
 * only in the store. Fans the PUTs out via ``Promise.all`` so a single
 * rejection triggers one deterministic rollback to ``prev`` (mirrors
 * ``saveHabitOrder``), restoring both the store and the on-disk snapshot.
 *
 * Demo tiles and pre-sync added habits flip in the store like any other row but
 * are never PUT: their ids are fabricated on-device, so there is no server row
 * for the write to land on.
 */
const syncRevealState = (next: Habit[], failureMessage: string, tz: string): void => {
  const scope = captureHabitMutationScope();
  if (!scope.authorized) return;
  const prev = getHabits();
  const revealedBefore = new Map(prev.map((h) => [h.id, h.revealed]));
  setHabits(next);
  void persistHabits(next);
  const updates: Array<Promise<unknown>> = [];
  for (const habit of next) {
    if (!isServerBackedHabit(habit)) continue;
    // Only PUT rows whose unlock flag actually flipped, so a single unlock
    // does not rewrite every untouched row.
    if (habit.revealed === revealedBefore.get(habit.id)) continue;
    updates.push(habitsApi.update(habit.id, toApiPayload(habit, tz), ...scope.credentials));
  }
  if (updates.length === 0) return;
  Promise.all(updates).catch(revertOnFailure(prev, failureMessage, scope));
};

/** Keep replay credentials and idempotency pinned to the initiating lifecycle. */
const pendingCompletionOptions = (checkIn: PendingCheckIn, scope: HabitMutationScope) => ({
  ...(scope.credentials.length === 0 ? {} : { token: scope.credentials[0] }),
  ...(checkIn.operation_id ? { idempotencyKey: logUnitIdempotencyKey(checkIn.operation_id) } : {}),
});

/** POST one queued check-in, bucketing its day into the user's zone. */
const postPendingCheckIn = async (
  checkIn: PendingCheckIn,
  zone: string,
  today: string,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  const dayKey = dayKeyInTZ(checkIn.timestamp, zone);
  const payload = {
    goal_id: checkIn.goal_id,
    did_complete: checkIn.did_complete,
    // An explicit backfill day (queued by a backdated offline log)
    // wins; otherwise derive it from the queue timestamp.
    completed_on: checkIn.completed_on ?? (dayKey !== today ? dayKey : undefined),
    ...(checkIn.completed_units === undefined ? {} : { completed_units: checkIn.completed_units }),
  };
  const options = pendingCompletionOptions(checkIn, scope);
  const result =
    Object.keys(options).length > 0
      ? await goalCompletionsApi.create(payload, options)
      : await goalCompletionsApi.create(payload);
  if (!scope.current()) return;
  const habit = getHabits().find((candidate) =>
    candidate.goals.some((goal) => goal.id === checkIn.goal_id),
  );
  if (habit?.id !== undefined) {
    reconcileStoredHabitDay(habit.id, checkIn.completed_on ?? dayKey, zone, result);
  }
};

/**
 * Record a dropped check-in twice over: a console warning so a chronic
 * rejection is diagnosable, and a durable on-device quarantine so the loss is
 * reportable to the user who made the check-in. ``loadHabits`` has already
 * overwritten their optimistic completion with the server's canonical state by
 * the time we get here, so without the quarantine the action vanishes with no
 * trace anyone will ever see. A give-up (#2473) takes exactly this path, so it
 * is never quieter than an outright rejection.
 *
 * The record is built field by field rather than spread from the entry, so
 * nothing the queue might one day carry leaks into the quarantine unnamed.
 *
 * An entry whose loss an earlier version of the app already recorded is not
 * recorded again (#3207): one lost tap is reported once.
 */
const quarantineCheckIn = async (
  checkIn: PendingCheckIn,
  status: number,
  reason: DroppedCheckInReason,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  reportDiagnostic(reason === 'gave_up' ? 'checkin_gave_up' : 'checkin_rejected', { status });
  if (checkIn.loss_recorded) return;
  const quarantined: DroppedCheckIn = {
    goal_id: checkIn.goal_id,
    did_complete: checkIn.did_complete,
    ...(checkIn.completed_units === undefined ? {} : { completed_units: checkIn.completed_units }),
    ...(checkIn.operation_id === undefined ? {} : { operation_id: checkIn.operation_id }),
    ...(checkIn.replay_id === undefined ? {} : { replay_id: checkIn.replay_id }),
    timestamp: checkIn.timestamp,
    ...(checkIn.completed_on === undefined ? {} : { completed_on: checkIn.completed_on }),
    status,
    dropped_at: new Date().toISOString(),
    reason,
  };
  await recordDroppedCheckIn(quarantined);
};

/** Whether the drain moves on to the next entry or stops for this pass. */
type DrainStep = 'continue' | 'stop';

/**
 * Settle the failure of the current head. A permanent
 * rejection, or a counted one that has now exhausted its retries, is
 * quarantined and the drain continues. Anything else keeps the unprocessed
 * suffix byte-identical and stops,
 * so the next replay does not repost the prefix (the BUG-FE-HABIT-205
 * partial-success regression). Only a counted rejection touches the retry
 * record; an offline or availability failure leaves it exactly as it was.
 */
const handleReplayFailure = async (
  checkIn: PendingCheckIn,
  err: unknown,
  headState: ReplayHeadState | null,
  nowMs: number,
  owner: number | null,
  scope: HabitMutationScope,
): Promise<DrainStep> => {
  if (!scope.current()) return 'stop';
  const failure = classifyReplayFailure(err);
  if (failure.kind === 'permanent') {
    // Awaited, not fired and forgotten: a floating quarantine write can
    // outlive the drain and lose the record it exists to keep.
    await quarantineCheckIn(checkIn, failure.status, 'rejected', scope);
    return 'continue';
  }
  if (failure.kind === 'counted') {
    const next = nextHeadState(headState, checkIn, failure.status, nowMs);
    if (hasExhaustedRetries(next, nowMs)) {
      await quarantineCheckIn(checkIn, failure.status, 'gave_up', scope);
      if (!scope.current()) return 'stop';
      await clearCheckInReplayState(owner);
      return 'continue';
    }
    await saveCheckInReplayState(next, owner);
  }
  return 'stop';
};

/** Settle one POST without letting a switched account inherit its failure. */
const replayCheckIn = async (
  checkIn: PendingCheckIn,
  zone: string,
  today: string,
  headState: ReplayHeadState | null,
  nowMs: number,
  owner: number | null,
  scope: HabitMutationScope,
): Promise<DrainStep> => {
  try {
    await postPendingCheckIn(checkIn, zone, today, scope);
    return 'continue';
  } catch (err) {
    if (!scope.current()) return 'stop';
    return handleReplayFailure(checkIn, err, headState, nowMs, owner, scope);
  }
};

/**
 * Publish the on-device quarantine to the store the notice subscribes to. Runs
 * on every replay exit, including the ones that dropped nothing: an entry
 * quarantined in a previous session must still surface at launch, and an empty
 * list is what retracts a notice the user has since dismissed.
 */
const hydrateDroppedCheckIns = async (
  owner: number | null,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  const entries = await loadDroppedCheckIns();
  if (scope.current()) useDroppedCheckInStore.getState().setEntries(entries);
};

/**
 * Replay pending check-ins captured by an earlier offline session. On
 * transient failure, the suffix that didn't post is rewritten back to
 * disk so we don't double-post on the next replay; a permanently rejected
 * entry is dropped so it cannot wedge the queue ahead of everything the
 * user logged behind it. So, eventually, is a head whose unclassified
 * rejection keeps recurring — but only after both
 * ``MAX_CHECK_IN_REPLAY_ATTEMPTS`` counted rejections and
 * ``MIN_POISON_AGE_MS`` since the first (#2473); offline, timeout, 401 and
 * availability failures never count toward that.
 *
 * Each queued timestamp is forwarded as ``completed_on`` (the user-local
 * calendar day) so a check-in queued offline on Monday lands on Monday's
 * streak bucket, not on the wall-clock day the device reconnects (#269,
 * BUG-FE-HABIT-205). Same-day replays omit the field so the server
 * stamps real wall-clock time — the online path's genuine-backfill rule.
 */
const hasReplayWork = (pending: PendingCheckIn[], scope: HabitMutationScope): boolean =>
  pending.length > 0 && scope.current();

const canReplayCheckIns = (scope: HabitMutationScope, owner: number | null): boolean =>
  scope.current() && !isUserTimezonePending(owner);

const settlePendingReplay = async (
  completed: PendingCheckIn[],
  queueScope: PendingCheckInScope,
  drained: boolean,
  scope: HabitMutationScope,
): Promise<void> => {
  await removePendingCheckIns(completed, queueScope);
  if (scope.current() && drained) await clearCheckInReplayState(queueScope.owner);
};

const drainPendingCheckIns = async (
  owner: number | null,
  calendar: ReplayCalendar,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  const queueScope = capturePendingCheckInScope();
  const pending = await loadPendingCheckIns(queueScope, true);
  if (!hasReplayWork(pending, scope)) return;
  // One clock read and one record read per pass: the policy is pure, and
  // only the head can carry a retry record, so a stale read cannot matter.
  const nowMs = Date.now();
  const headState = await loadCheckInReplayState();
  if (!scope.current()) return;
  const completed: PendingCheckIn[] = [];
  for (let i = 0; i < pending.length; i += 1) {
    if (!canReplayCheckIns(scope, owner)) return;
    // A newer authoritative calendar can arrive during storage reads or the
    // preceding POST. Read it immediately before sending each unsent entry.
    const zone = calendar.zone;
    const today = todayInUserTZ(zone);
    const step = await replayCheckIn(pending[i]!, zone, today, headState, nowMs, owner, scope);
    if (!scope.current()) return;
    if (step === 'stop') break;
    completed.push(pending[i]!);
  }
  await settlePendingReplay(completed, queueScope, completed.length === pending.length, scope);
};

/**
 * Drain the queue, then publish whatever the quarantine holds. Hydration is
 * outside the drain so it happens on every exit the drain has — nothing
 * queued, a transient abort, or a full pass — because a check-in dropped in an
 * earlier session is only real to the user once the notice can read it.
 */
const activeReplays = new Map<
  number | null,
  { scope: HabitMutationScope; promise: Promise<void> }
>();
const replayCalendars = new ReplayCalendarRegistry({
  currentOwner: getActiveUser,
  transitioning: isActiveUserTransitioning,
  // A transition invalidates the departing scope before its storage wipe
  // starts. The registry drops only calendar lookup state: an in-flight drain
  // still owns its object and remains in activeReplays until its finally block.
  subscribe: (listener) => {
    subscribeActiveUser(listener);
  },
});

const replayPendingCheckIns = (
  owner: number | null,
  calendar: ReplayCalendar,
  scope: HabitMutationScope,
): Promise<void> => {
  const active = activeReplays.get(owner);
  if (active?.scope.current()) return active.promise;

  // A stale replay can still have a POST on the wire after A -> B -> A. Keep
  // it as an owner-level serialization barrier: the returning session must
  // retry after that request settles, never concurrently with it. Publishing
  // this chained promise before waiting also makes every overlapping caller
  // in the returning session converge on the same follow-up drain.
  const predecessor = active?.promise;
  let replay!: Promise<void>;
  replay = (async () => {
    try {
      if (predecessor) await predecessor.catch(() => undefined);
      if (!scope.current()) return;
      await drainPendingCheckIns(owner, calendar, scope);
      if (scope.current()) await hydrateDroppedCheckIns(owner, scope);
    } finally {
      if (activeReplays.get(owner)?.promise === replay) activeReplays.delete(owner);
    }
  })();
  activeReplays.set(owner, { scope, promise: replay });
  return replay;
};

/**
 * Hydrate only real user habits and erase fixtures persisted by older clients.
 *
 * Demo fixtures are rebuilt in memory after a failed request when the explicit
 * build flag is on. They never need to survive a launch, and treating them as a
 * cache would let fictional history outrank both a healthy empty response and
 * the real error state.
 */
const hydrateRealHabitCache = async (
  cached: Habit[] | null,
  scope: HabitMutationScope,
): Promise<Habit[]> => {
  if (!scope.current()) return [];
  const real = (cached ?? []).filter(isNotDemoSeed);
  if (cached !== null && real.length !== cached.length) {
    await persistHabits(real);
  }
  if (!scope.current()) return [];
  if (real.length > 0) {
    setHabits(real);
    setLoading(false);
  }
  return real;
};

// ---------------------------------------------------------------------------
// Public service: a plain object with async methods. Composable from hooks
// but not itself a hook. Every method is independently unit-testable.
// ---------------------------------------------------------------------------

/**
 * Zone from the most recent tz-carrying ``loadHabits`` call. Only re-fetches
 * use this memory: user mutations receive the authenticated zone explicitly,
 * so one account's mutation cannot inherit another account's calendar.
 */
let lastKnownTz: string | undefined;

/**
 * ``loadHabits``, reporting whether the server's list was actually read.
 *
 * ``loadHabits`` keeps a cached list on screen when the read fails and leaves
 * ``error`` unset in that case, which is right for a screen but means the store
 * cannot say whether what it holds is fresh. A caller about to act on today's
 * server total (the writing-timer check-off, #2861) needs exactly that answer.
 */
interface HabitRefreshOptions {
  /** Read cached/server habits while waiting for the account's calendar. */
  replayCheckIns?: boolean;
}

const prepareRefreshCalendar = (tz: string | undefined, options: HabitRefreshOptions) => {
  if (tz !== undefined) lastKnownTz = tz;
  const zone = tz ?? lastKnownTz ?? detectDeviceTimezone();
  const owner = getActiveUser();
  const replayReady = options.replayCheckIns !== false && !isUserTimezonePending(owner);
  // Register at request entry, so an older fetch finishing later cannot
  // overwrite the calendar carried by a newer authenticated refresh.
  const prepared = replayCalendars.prepare(owner, zone, replayReady);
  return { owner, calendar: prepared.calendar, zone, replayReady: prepared.replayReady };
};

const refreshReplayState = async (
  owner: number | null,
  calendar: ReplayCalendar,
  replayReady: boolean,
  scope: HabitMutationScope,
): Promise<void> => {
  if (!scope.current()) return;
  if (replayReady) await replayPendingCheckIns(owner, calendar, scope);
  else await hydrateDroppedCheckIns(owner, scope);
};

/** Recover only the initiating account's cached rows and custom goal targets. */
const refreshRecoveredHabits = async (
  recoverable: Habit[],
  zone: string,
  scope: HabitMutationScope,
): Promise<boolean> => {
  await recoverStuckHabits(recoverable, zone, scope);
  if (!scope.current()) return false;
  const refetch = await fetchFromApi(true, zone, scope);
  if (!scope.current() || refetch.kind !== 'ok') return false;
  await replayCachedGoalTargets(recoverable, getHabits(), scope);
  return scope.current();
};

const needsHabitRecovery = (result: FetchResult, cached: Habit[]): boolean =>
  result.kind === 'ok' && result.count === 0 && cached.length > 0;

const confirmedFor = (scope: HabitMutationScope): boolean => {
  const { serverSync } = useHabitStore.getState();
  return serverSync?.scope === scope.syncKey && serverSync.status === 'ok';
};

/**
 * A retry of a failed read is pending again, not failed, until it answers.
 * A read this session already confirmed stays confirmed through a later
 * refetch, failed or not: the rows it loaded are still the account's, and a
 * warm tab is not made to wait on every return (#3328).
 */
const beginServerSync = (scope: HabitMutationScope): void => {
  if (!confirmedFor(scope)) useHabitStore.getState().setServerSync(null);
};

const finishServerSync = (scope: HabitMutationScope, fresh: boolean): void => {
  if (confirmedFor(scope)) return;
  useHabitStore.getState().setServerSync({ scope: scope.syncKey, status: fresh ? 'ok' : 'failed' });
};

const refreshHabits = async (tz?: string, options: HabitRefreshOptions = {}): Promise<boolean> => {
  const scope = captureHabitMutationScope();
  if (!scope.authorized) return false;
  const { owner, calendar, zone, replayReady } = prepareRefreshCalendar(tz, options);
  setLoading(true);
  setError(null);
  beginServerSync(scope);
  const cached = await loadCachedHabits();
  if (!scope.current()) return false;
  const recoverable = await hydrateRealHabitCache(cached, scope);
  if (!scope.current()) return false;
  const hasCachedData = recoverable.length > 0;
  const result = await fetchFromApi(hasCachedData, zone, scope);
  if (!scope.current()) return false;
  let fresh = result.kind === 'ok';
  if (needsHabitRecovery(result, recoverable)) {
    fresh = await refreshRecoveredHabits(recoverable, zone, scope);
  }
  if (!scope.current()) return false;
  setLoading(false);
  finishServerSync(scope, fresh);

  // Give Map/Practice/Course/Journal an anchor to read if none is stored yet,
  // by deriving one from the habits just loaded. A stored anchor is left alone:
  // it records a day the user chose, and this derivation does not outrank it.
  syncProgramAnchorFromHabits(zone);

  // BUG-HABITS-007 + BUG-FE-HABIT-205 partial-success fix: replay pending
  // check-ins queued during offline, and when one fails mid-batch only re-
  // queue the suffix that didn't post. The previous implementation
  // ``return``-ed from the first failure with the successful prefix still
  // in the queue, so on the next load every check-in that had already
  // posted would post AGAIN — silent duplication of the user's streak.
  await refreshReplayState(owner, calendar, replayReady, scope);
  return scope.current() && fresh;
};

const loadHabits = async (tz?: string, options?: HabitRefreshOptions): Promise<void> => {
  await refreshHabits(tz, options);
};

/** A unit change the server did not take, when it gave no reason of its own. */
export const GOAL_UNITS_NOT_SAVED_COPY =
  "We couldn't save those goal units. They're back to what they were — check your connection and try again.";

/**
 * What the user is told when the server refuses to delete their habit.
 *
 * It used to end "check your connection and try again", and that sentence
 * could not be true here. ``formatApiError`` consults a caller's fallback only
 * after ``classifyNetworkError`` has already claimed every failure that is
 * about the connection -- a timeout, an unreachable host, a dead socket. By
 * the time this string is reached, the request left, arrived, and came back
 * refused. Naming the network is not merely a guess the client cannot support;
 * it is the one explanation already ruled out, and it sent the reporter of
 * #2763 to check their wifi over a constraint violation in the database.
 *
 * So it says what is known and no more: the habit is still there, with
 * everything it had. Retrying is offered because a transient server fault is
 * real and this call is safe to repeat, but it is not promised -- the failure
 * that prompted this rewrite would have repeated forever. When the response
 * carried a request id, ``formatApiError`` appends it, which is what makes
 * "tell us" something we can actually act on.
 */
const DELETE_FAILED_COPY =
  "We couldn't delete that habit, so it's back in your list with its history intact. Try once more; if it returns again, that is ours to fix, so tell us.";

/**
 * What the writer is told when an insert ended with nothing of theirs on the
 * server: either the POST itself was refused, or it landed and the
 * compensating DELETE took it straight back off.
 *
 * It used to end "Your habits are as they were — check your connection and try
 * again", and neither half of that could be relied on. The first was a claim
 * about the SERVER made from the state of the device: the displacing PUTs fan
 * out under one ``Promise.all``, so some of them may well have landed before
 * one was refused, and the rows they moved keep their new ``sort_order`` and
 * ``stage`` whatever the store is rolled back to. The second names a cause
 * ``formatApiError`` has already ruled out — this fallback is consulted only
 * after the timeout, validation and unreachable-host branches have declined
 * the error (#2763). So this says the one thing that is true in both branches
 * and stops: the habit is not in their list. Retrying is offered because
 * nothing of theirs is on the server, which makes a second attempt safe.
 */
const INSERT_NOT_KEPT_COPY =
  "We couldn't save that habit in the place you chose, so it isn't in your list. " +
  'Try adding it again when you are ready.';

/**
 * What the writer is told when the habit reached the server and could not be
 * taken back off — the one branch that leaves a row they never confirmed.
 *
 * Deliberately NOT routed through ``formatApiError``. Every sentence that
 * function can produce ends in some form of "try again", and trying again here
 * POSTs a second habit: the transport's story is not merely unhelpful in this
 * branch, its call to action is the one move that makes things worse. So the
 * copy names what happened, where the row will turn up, and the two safe moves
 * (move it, or delete it) in place of the unsafe one.
 */
const INSERT_KEPT_OUT_OF_PLACE_COPY =
  'That habit was saved, but not in the place you chose — and we could not take it ' +
  'back off. It will be in your Habits list once the list refreshes, somewhere other ' +
  'than the spot you picked. Move or delete it there rather than adding it again.';

/**
 * What the writer is told when every write landed and only the re-fetch that
 * CONFIRMS them failed.
 *
 * "The write failed" and "we could not confirm the write" are different facts
 * and used to share one sentence, because the confirming ``loadHabits`` sat
 * inside the same ``try`` as the writes. Reporting a landed write as a failure
 * is the worse direction of the two: it tells someone their habit is gone
 * while the server has it. Like the branch above this bypasses
 * ``formatApiError`` — a request that never reached the server is what that
 * function describes, and here one did.
 */
const INSERT_UNCONFIRMED_COPY =
  'Your habit is saved in the place you chose. We could not refresh your list from the ' +
  'server afterwards, so what you see may be out of date — pull down to refresh.';

/**
 * Take a just-created habit back off the server after the writes that were
 * supposed to place it failed.
 *
 * Reports whether the server is now free of that row, which is the only thing
 * the caller can honestly tell the writer. There are three ways in and they
 * are not interchangeable: the POST never resolved (nothing was created, so
 * there is nothing to remove); the POST resolved and the DELETE resolved; or
 * the POST resolved and the DELETE did not.
 *
 * A create that resolves without a server-issued id counts as "still out
 * there" rather than as an error. The POST answered, so a row exists — we
 * merely have no id to aim a DELETE at — and failing closed is what keeps the
 * copy true.
 *
 * The DELETE is safe to fire unconditionally because the row is seconds old:
 * it can carry no completions and no goal groups, so the server's cascade can
 * take nothing with it beyond the default goals its own POST seeded.
 */
const removeOrphanedInsert = async (
  created: ApiHabit | undefined,
  scope: HabitMutationScope,
): Promise<boolean> => {
  if (created === undefined) return true;
  if (!isServerIssuedId(created.id)) return false;
  return habitsApi.delete(created.id, ...scope.credentials).then(
    () => true,
    () => false,
  );
};

/**
 * Settle a failed insert and say one true sentence about it.
 *
 * Resolves to whether the habit is on the server — the question
 * ``insertHabitAt``'s caller actually acts on. It is TRUE in exactly the
 * branch that could not be compensated, and that is not a contradiction: an
 * offer told ``false`` reopens its placement step, and a second confirm there
 * would create a duplicate of the row that is already up there. Telling the
 * offer to settle, while the alert explains that the habit landed somewhere
 * other than the chosen spot, is the pair of statements that are both true.
 *
 * The store is restored to ``prev`` either way, because the optimistic list
 * describes neither outcome: the new row in it carries an id this device
 * minted, which names nobody's row on the server.
 */
const settleFailedInsert = async (
  prev: Habit[],
  created: ApiHabit | undefined,
  err: unknown,
  scope: HabitMutationScope,
): Promise<boolean> => {
  if (!scope.current()) return false;
  const removed = await removeOrphanedInsert(created, scope);
  if (!scope.current()) return false;
  if (removed) {
    revertOnFailure(prev, INSERT_NOT_KEPT_COPY, scope)(err);
    return false;
  }
  setHabits(prev);
  void persistHabits(prev);
  Alert.alert(SYNC_FAILURE_TITLE, INSERT_KEPT_OUT_OF_PLACE_COPY);
  // Best effort, so the list can show the row the sentence above just
  // promised. Its own failure needs no second alert: "once the list refreshes"
  // is already what the writer was told.
  await confirmCreatedHabits(detectDeviceTimezone(), scope).catch(() => undefined);
  return true;
};

/** Preserve the server result while explaining a device-cache failure truthfully. */
const persistCreatedHabitIds = async (
  confirmed: Habit[],
  scope: HabitMutationScope,
): Promise<boolean> => {
  try {
    await persistHabits(confirmed);
    return true;
  } catch {
    if (scope.current())
      Alert.alert(
        SYNC_FAILURE_TITLE,
        "Your habit is saved on the server, but we couldn't save its confirmed details on this device. Try refreshing before closing the app.",
      );
    return false;
  }
};

/** A create confirmation must not hydrate an old owner's cache into a new one. */
const confirmCreatedHabits = async (zone: string, scope: HabitMutationScope): Promise<void> => {
  const rows = await habitsApi.listAll(...scope.credentials);
  if (!scope.current()) return;
  if (rows.length === 0) throw new Error('The created habit could not be confirmed.');
  const confirmed = mapApiHabits(rows, zone);
  setHabits(confirmed);
  setError(null);
  if (!(await persistCreatedHabitIds(confirmed, scope))) return;
  if (!scope.current()) return;
  syncProgramAnchorFromHabits(zone);
  const { owner, calendar, replayReady } = prepareRefreshCalendar(zone, {});
  await refreshReplayState(owner, calendar, replayReady, scope);
};

/** Report an unconfirmed create only to the account that started it. */
const confirmCreatedHabitsOrExplain = async (
  zone: string,
  scope: HabitMutationScope,
): Promise<void> => {
  try {
    await confirmCreatedHabits(zone, scope);
  } catch {
    if (scope.current()) Alert.alert(SYNC_FAILURE_TITLE, INSERT_UNCONFIRMED_COPY);
  }
};

/** What an insert kept, and the server id of the row it kept (see ``insertHabitAtWithId``). */
export interface InsertOutcome {
  kept: boolean;
  habitId: number | null;
}

/** The server id a create answered with, or null when it named none. */
const createdId = (created: ApiHabit | undefined): number | null =>
  isServerIssuedId(created?.id) ? created.id : null;

const insertHabitAtWithId = async (
  input: AddHabitInput,
  position: number,
  tz?: string,
): Promise<InsertOutcome> => {
  const scope = captureHabitMutationScope();
  if (!scope.authorized) return { kept: false, habitId: null };
  const prev = getHabits();
  const at = clampPosition(prev.length, position);
  const zone = tz ?? detectDeviceTimezone();
  const newHabit = buildAddedHabitAtSlot(
    input,
    prev,
    false,
    prev.slice(0, at).filter(isNotCarryoverHabit).length,
    zone,
  );
  const next = stampPositionalOrder(insertAt(prev, newHabit, at));
  setHabits(next);
  void persistHabits(next);
  // Held outside the ``try`` so the catch can tell "nothing was created" from
  // "a row exists and these writes did not place it".
  let created: ApiHabit | undefined;
  try {
    created = await habitsApi.create(
      {
        ...toApiPayload(next[at] ?? newHabit, zone),
        ...(input.goals ? { goals: input.goals } : {}),
      },
      ...scope.credentials,
    );
    if (!scope.current()) return { kept: false, habitId: null };
    await Promise.all(
      next
        .filter((habit) => habit.id !== newHabit.id && isServerBackedHabit(habit))
        .map((habit) =>
          habitsApi.update(habit.id, toApiPayload(habit, zone), ...scope.credentials),
        ),
    );
  } catch (err) {
    const kept = await settleFailedInsert(prev, created, err, scope);
    return { kept, habitId: kept ? createdId(created) : null };
  }
  if (!scope.current()) return { kept: false, habitId: null };
  await confirmCreatedHabitsOrExplain(zone, scope);
  if (!scope.current()) return { kept: false, habitId: null };
  return { kept: true, habitId: createdId(created) };
};

export const habitManager = {
  loadHabits,
  refreshHabits,

  /**
   * Acknowledge the dropped-check-in notice: erase the on-device quarantine,
   * then retract the notice. Storage work lives here rather than in the store
   * so the store stays a dumb container the notice can subscribe to.
   *
   * The notice fires this and forgets it, so a rejected erase would surface as
   * an unhandled rejection. It is caught, and the notice is deliberately left
   * standing: the quarantine is still on disk, and retracting the report of a
   * loss whose record survived would claim a clearing that did not happen —
   * and the next hydration would republish it anyway.
   */
  dismissDroppedCheckIns: async (): Promise<void> => {
    try {
      await clearDroppedCheckIns();
    } catch {
      reportDiagnostic('quarantine_clear_failed');
      return;
    }
    useDroppedCheckInStore.getState().setEntries([]);
  },

  updateGoal: (habitId: number, updatedGoal: Goal): void => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return;
    const prev = getHabits();
    const parent = prev.find((h) => h.id === habitId);
    const next = applyGoalUpdate(prev, habitId, updatedGoal);
    setHabits(next);
    void persistHabits(next);
    // The optimistic write above keeps the UI responsive for every row. Only a
    // goal the server actually issued an id for goes on the wire. A Goal carries
    // no demo marker of its own, so ``isServerBackedGoal`` reads that half from
    // the parent habit. With a real id we PUT ``/goals/{id}`` and roll the store
    // back if the wire rejects the change — same pattern as ``updateHabit``.
    if (!isServerBackedGoal(updatedGoal, parent)) return;
    const payload: GoalUpdatePayload = {
      title: updatedGoal.title,
      tier: updatedGoal.tier,
      target: updatedGoal.target,
      target_unit: updatedGoal.target_unit,
      frequency: updatedGoal.frequency,
      frequency_unit: updatedGoal.frequency_unit,
      is_additive: updatedGoal.is_additive,
      goal_group_id: updatedGoal.goal_group_id ?? null,
      days_of_week: updatedGoal.days_of_week ?? null,
    };
    goalsApi
      .update(updatedGoal.id, payload, ...scope.credentials)
      .catch(
        revertOnFailure(
          prev,
          "We couldn't save that goal change, so it's back to what it was — check your connection and try again.",
          scope,
        ),
      );
  },

  /**
   * Atomically update the shared unit fields across every tier goal of a
   * habit: one optimistic apply, one batch PUT, one rollback closure — so a
   * partial failure can never split tiers between old and new units.
   *
   * ``onFailure`` lets the caller say why the change did not stick (#3154):
   * the habit actions hand the refusal to the toast, which renders on web
   * where ``Alert`` is a no-op. Without it the rollback still alerts.
   */
  updateGoalUnits: (
    habitId: number,
    changes: Partial<Pick<Goal, 'target_unit' | 'frequency' | 'frequency_unit'>>,
    onFailure?: (_err: unknown) => void,
  ): void => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return;
    const prev = getHabits();
    const habit = prev.find((h) => h.id === habitId);
    const reference = habit?.goals[0];
    if (!habit || !reference) return;
    const next = prev.map((h) =>
      h.id === habitId ? { ...h, goals: h.goals.map((g) => ({ ...g, ...changes })) } : h,
    );
    setHabits(next);
    void persistHabits(next);
    // Both halves are load-bearing and neither implies the other. The habit
    // check rejects demo tiles (positive but fabricated ids) and pre-sync added
    // habits (negative ids). The per-goal check additionally rejects a
    // server-backed habit whose tier goals have not been round-tripped yet: the
    // endpoint rewrites every tier of the habit at once, so an un-issued goal id
    // means the store's tiers are not the server's and the optimistic state we
    // just wrote would not be what the batch produced.
    if (!isServerBackedHabit(habit)) return;
    if (!habit.goals.every((g) => isServerIssuedId(g.id))) return;
    const payload: GoalUnitsPayload = {
      target_unit: changes.target_unit ?? reference.target_unit,
      frequency: changes.frequency ?? reference.frequency,
      frequency_unit: changes.frequency_unit ?? reference.frequency_unit,
    };
    habitsApi.updateGoalUnits(habitId, payload, ...scope.credentials).catch((err: unknown) => {
      if (!onFailure) {
        revertOnFailure(prev, GOAL_UNITS_NOT_SAVED_COPY, scope)(err);
        return;
      }
      if (!scope.current()) return;
      setHabits(prev);
      void persistHabits(prev);
      onFailure(err);
    });
  },

  updateHabit: (updatedHabit: Habit, tz?: string): void => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return;
    const prev = getHabits();
    const next = prev.map((h) => (h.id === updatedHabit.id ? updatedHabit : h));
    setHabits(next);
    // Serialize per-habit notification rescheduling and write the freshly
    // returned ids back onto the habit before persisting, so a rapid second
    // edit reschedules against fresh ``notificationIds`` instead of double-scheduling.
    if (updatedHabit.id) void rescheduleAndPersist(updatedHabit, scope);
    else void persistHabits(next);
    if (!isServerBackedHabit(updatedHabit)) return;
    habitsApi
      .update(
        updatedHabit.id,
        toApiPayload(updatedHabit, tz ?? detectDeviceTimezone()),
        ...scope.credentials,
      )
      .catch(
        revertOnFailure(
          prev,
          "We couldn't save those changes, so the habit is back to how it was — check your connection and try again.",
          scope,
        ),
      );
  },

  /**
   * Remove a habit everywhere it lives. The local removal, the on-disk write and
   * the reminder cancellation always run — the user asked for the tile to go.
   * Only the DELETE is conditional, and it is resolved from the row being
   * removed rather than from the raw id: a demo tile's fabricated id collides
   * with a real habit's, so an unguarded ``DELETE /habits/{id}`` would destroy
   * the user's own row of that number.
   */
  deleteHabit: (habitId: number): void => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return;
    const prev = getHabits();
    const target = prev.find((h) => h.id === habitId);
    const next = prev.filter((h) => h.id !== habitId);
    setHabits(next);
    void persistHabits(next);
    void cancelForHabit(habitId);
    if (!isServerBackedHabit(target)) return;
    habitsApi
      .delete(habitId, ...scope.credentials)
      // The server unlinks a deleted habit from the writing timer itself
      // (#2861); this keeps the on-device mirror from checking off a ghost.
      .then(() => {
        if (scope.current()) useWritingHabitLinkStore.getState().forgetHabit(habitId);
      })
      .catch(revertOnFailure(prev, DELETE_FAILED_COPY, scope));
  },

  /**
   * Create a single habit outside the onboarding scaffolding flow. Optimistically
   * appends a placeholder row to the store so the user sees instant feedback,
   * then POSTs to ``/habits/`` and re-runs ``loadHabits`` so the temporary
   * negative ids are replaced with the server-assigned ones (otherwise the
   * goal-completion POSTs would 404 on the next log). ``isCarryover`` flags an
   * add made from a negative lap: that row keeps today's start date -- the day
   * the user actually began it -- and slots into the carryover partition
   * instead of the program's. A program add takes the opposite path: it is
   * laid on the program cadence at its own slot by ``buildAddedHabit``, so its
   * date is the rung its stage badge names, not the day it was added.
   */
  addHabit: async (input: AddHabitInput, isCarryover = false, tz?: string): Promise<void> => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return;
    const prev = getHabits();
    const zone = tz ?? detectDeviceTimezone();
    const newHabit = buildAddedHabit(input, prev, isCarryover, zone);
    const next = [...prev, newHabit];
    setHabits(next);
    void persistHabits(next);
    try {
      await habitsApi.create(
        {
          ...toApiPayload(newHabit, zone),
          ...(input.goals ? { goals: input.goals } : {}),
        },
        ...scope.credentials,
      );
      if (!scope.current()) return;
      await confirmCreatedHabitsOrExplain(zone, scope);
    } catch (err) {
      revertOnFailure(
        prev,
        "We couldn't create that habit on the server. Check your connection and try again.",
        scope,
      )(err);
    }
  },

  /**
   * Create a habit at a position the person chose, moving everything at or
   * after that position one place along.
   *
   * The one write in this file that is BOTH an add and a reorder, which is why
   * it exists rather than being ``addHabit`` followed by ``saveHabitOrder``:
   * run as two writes, a failure of the second would leave a habit created at
   * the end of the list with no way back to the order the person confirmed,
   * and each write would take its own rollback.
   *
   * ``sort_order`` is stamped GLOBALLY, straight down the mixed list, and
   * ``stage`` from the row's own partition slot — the split written out in
   * ``habitOrdering``. A per-partition ``sort_order`` cannot express a mixed
   * order at all: a carryover row and a program row would both claim the same
   * number and the server's ``sort_order ASC, id ASC`` would break the tie by
   * id, rearranging exactly the order the person had just arranged.
   *
   * The new row takes the cadence date of the rung it LANDS on rather than the
   * rung an append would have given it, so its date and the stage it now names
   * agree. The rows it displaced keep their own dates: moving a habit's stage
   * label is what an insert was asked to do, and pushing the day someone's
   * existing habit begins further into the future is not. ``ReorderHabitsModal``
   * remains the surface that moves dates, because there the person is looking
   * at them.
   *
   * One rollback for the whole thing, per ``saveHabitOrder``: the create and
   * the fanned-out PUTs sit under a single ``try``, so however many rows fail
   * the previous order is restored once — in the store AND on disk — and the
   * person is told once.
   *
   * That ``try`` used to hold two more things than it should have (#2729).
   *
   * The first was the create's own consequence. A POST that landed followed by
   * a PUT that did not took the same rollback as a POST that never landed, and
   * a rollback only reaches the store — so the habit stayed on the server, to
   * reappear at the next cold load, under a sentence claiming nothing had
   * changed. ``settleFailedInsert`` now compensates the create with a DELETE
   * and, in the branch where even that is refused, says so.
   *
   * The second was the confirming re-fetch. ``loadHabits`` runs AFTER the
   * writes have all landed; its job is to swap this device's provisional ids
   * for the server's. Inside the ``try`` its failure rolled back — and
   * reported as failed — a write that had entirely succeeded. It now sits
   * outside, where a failure can only mean "we could not confirm this", which
   * is a different sentence and not a rollback.
   *
   * Resolves TRUE when the habit is really on the server — including the one
   * branch where it is there in the wrong place and could not be removed,
   * because an offer that reopens over a row that exists invites a duplicate.
   * Unlike the other mutations here it reports rather than swallowing, because
   * its caller is an offer that has to decide whether to tell the writer their
   * habit was kept — and an offer that says so over a rolled-back write is
   * worse than one that quietly stays open.
   */
  insertHabitAt: async (input: AddHabitInput, position: number, tz?: string): Promise<boolean> =>
    (await insertHabitAtWithId(input, position, tz)).kept,

  /**
   * ``insertHabitAt``, also naming the server id of the habit it kept, so a
   * caller can act on that row — the writing-timer offer links it (#2861).
   * ``habitId`` is null whenever ``kept`` is false, and also when the create
   * answered without an id to name.
   */
  insertHabitAtWithId: (
    input: AddHabitInput,
    position: number,
    tz?: string,
  ): Promise<InsertOutcome> => insertHabitAtWithId(input, position, tz),

  /**
   * Persist a user-chosen ordering. Stamps each habit with a positional
   * ``sort_order`` (the backend orders the list ascending by it) AND the
   * ``stage`` that position names, then PUTs the rows so the order survives a
   * logout — without the per-row PUT, the reorder used to live only in
   * AsyncStorage and was wiped on the next cold rehydrate.
   *
   * The stage half was missing until this stamping moved into
   * ``stampPositionalOrder``: a reorder moved a habit's position, and the tile
   * gradient followed it because ``HabitsScreen`` derives the colour from the
   * slot — but every surface reading the stored field (the settings sheet, the
   * stats calendar tint, the goal sheet's rule, a locked tile's "Stage X"
   * label) went on naming the rung the habit used to sit on.
   *
   * Updates fan out via ``Promise.all`` so a single rejection triggers one
   * deterministic rollback rather than one per failure: the previous
   * implementation chained ``revertOnFailure`` on every PUT, so the second
   * (and third…) failure each restored ``prev``, clobbering successful
   * sibling writes that were already in the store.
   *
   * Demo tiles and pre-sync added habits keep their positions and are stamped
   * locally like any other row, but are never PUT: their ids are fabricated
   * on-device, so there is no server row for the write to land on.
   *
   * RESOLVES WHEN THE ACT HAS SETTLED -- every PUT landed, or the whole fan-out
   * was refused and rolled back -- and never rejects, because the refusal is
   * already surfaced by ``revertOnFailure``'s alert. Until #2755 this returned
   * ``void`` and left the ``Promise.all`` unawaited, so it handed control back
   * the instant the writes were DISPATCHED: ``ReorderHabitsModal`` closed over
   * writes still on the wire, and a person who backgrounded the app there lost
   * the reorder server-side while the store and the on-disk snapshot both went
   * on claiming it saved. Completion has to be observable for the modal (and
   * the browser journey) to have anything truthful to wait on.
   *
   * It resolves WHETHER THE ROWS LANDED (#3707): ``true`` once every PUT did
   * (or there was nothing to PUT), ``false`` once a refusal has been rolled
   * back. The settle guarantee above is unchanged -- it still never rejects.
   * The boolean exists for the reorder modal's one case that needs it: a start
   * date it saved in this sitting whose re-laid rows were then refused. That
   * caller passes ``anchorSaved``, and the rows are restored silently, because
   * "your previous order was restored" would hide that the anchor moved; the
   * modal says so itself (``HABIT_ROWS_NOT_MOVED_COPY``) and stays open on the
   * saved date. Every other refusal keeps its alert.
   */
  saveHabitOrder: async (
    ordered: Habit[],
    tz?: string,
    options: SaveOrderOptions = {},
  ): Promise<boolean> => {
    const prev = getHabits();
    return commitOrderedRows(
      ordered,
      tz ?? detectDeviceTimezone(),
      options.anchorSaved ? restoreRows(prev) : revertOnFailure(prev, HABIT_ORDER_NOT_SAVED_COPY),
    );
  },

  /**
   * Compute the next habit list for a logUnit operation without mutating
   * the store. Returns null when no habit matches `habitId`. The
   * resulting context is the input to `useOptimisticMutation` — `apply`
   * writes `next`, `commit` POSTs `serverGoalId`, and `rollback`
   * restores `prev`. `serverGoalId` is `currentGoal.id` only when the goal
   * is server-backed, and `null` otherwise, so a client-minted id never
   * reaches the wire: `commit` resyncs instead of posting.
   * Splitting the computation out of the side-effecting
   * apply step is what keeps the rollback closure correct: the snapshot
   * is captured by value before the optimistic write, so a later
   * concurrent mutate cannot clobber it.
   */
  prepareLogUnit: (
    habitId: number,
    amount: number,
    tz: string,
    date?: Date,
  ): LogUnitContext | null => {
    const scope = captureHabitMutationScope();
    if (!scope.authorized) return null;
    const prev = getHabits();
    // The matched row is the only place the goal's provenance is recorded, so
    // keep a handle on it for the ``isServerBackedGoal`` check below.
    const parent = prev.find((habit) => habit.id === habitId);
    if (!parent) return null;
    const {
      updatedHabit: updated,
      oldProgress,
      newProgress,
    } = applyLogUnit(parent, amount, tz, date);
    const next = prev.map((habit) => (habit.id === habitId ? updated : habit));
    const optimisticCompletionId = updated.completions?.at(-1)?.id;
    if (!optimisticCompletionId) return null;
    // A negative correction belongs to the tier that held the amount before
    // subtraction. Selecting from the optimistic post-correction total can
    // jump all the way back to ``low``; the server would then floor an empty
    // low-tier row while leaving the actual stretch-tier units untouched, so
    // an oversized correction could report success without bringing the day
    // to zero. Positive logs retain the established post-log tier provenance.
    const goalHabit = amount < 0 ? parent : updated;
    const { currentGoal, nextGoal } = getGoalTier(goalHabit, tz);
    // Only send ``completed_on`` for a genuine backfill — a date that
    // resolves to today is left undefined so the server stamps the
    // completion with the real wall-clock time.
    const dayKey = date ? dayKeyInTZ(date, tz) : todayInUserTZ(tz);
    const completedOn = dayKey !== todayInUserTZ(tz) ? dayKey : undefined;
    return {
      scope,
      habitId,
      prev,
      next,
      habitName: parent.name,
      amount,
      operationId: optimisticCompletionId,
      oldProgress,
      newProgress,
      currentGoal,
      nextGoal,
      completedOn,
      dayKey,
      timezone: tz,
      isDemoSeed: parent.isDemoSeed === true,
      serverGoalId: isServerBackedGoal(currentGoal, parent) ? currentGoal.id : null,
    };
  },

  /**
   * Synchronous step of the logUnit optimistic mutation: write the
   * computed `next` list to the store and persist it to disk.
   */
  applyLogUnitContext: (ctx: LogUnitContext): void => {
    if (!ctx.scope.current()) return;
    if (!ctx.isDemoSeed && ctx.serverGoalId !== null) rememberLogUnit(ctx, true);
    setHabits(ctx.next);
    void persistHabits(ctx.next);
  },

  /** Reserve request order without claiming an unconfirmed timer completion. */
  reserveLogUnitContext: (ctx: LogUnitContext): void => {
    if (!ctx.scope.current()) return;
    rememberLogUnit(ctx, false);
  },

  /** Cancel an internal reservation; confirmed store and disk remain untouched. */
  discardLogUnitContext: (ctx: LogUnitContext): void => {
    forgetLogUnit(ctx);
  },

  /**
   * Network step. POSTs the goal completion. Returns null for a demo
   * placeholder, and rejects with `ClientMintedIdError` when this device minted
   * the goal id — the caller turns that into a resync.
   */
  commitLogUnitContext: async (
    ctx: LogUnitContext,
    {
      viaTimer = false,
      source,
      isCurrent = () => true,
      onCommitted,
    }: {
      viaTimer?: boolean;
      source?: GoalLogSource;
      isCurrent?: () => boolean;
      onCommitted?: (_result: CheckInResult) => void;
    } = {},
  ): Promise<CheckInResult | null> => {
    if (!ctx.scope.current() || ctx.isDemoSeed === true) {
      forgetLogUnit(ctx);
      return null;
    }
    // A non-server goal id used to be posted on purpose, to draw the 404
    // ``goal_not_found`` that triggers the stale-scaffold resync. That trade
    // cannot hold: an onboarding scaffold's goal id is a positive integer in
    // the server's own range, so the POST does not reliably 404 — when the id
    // happens to name a goal the caller owns, it SUCCEEDS and records a
    // completion against the wrong habit, celebration and all. The marker tells
    // us locally what the 404 told us remotely, so we resync without the
    // round-trip. The 404 path stays in the hook regardless: a row cached by a
    // build predating the marker, or a real server id whose goal was deleted
    // server-side, is visible only in the server's answer.
    if (ctx.serverGoalId === null) {
      forgetLogUnit(ctx);
      throw new ClientMintedIdError(
        'This habit has not finished saving to your account, so its goal id names no server row.',
      );
    }
    const serverGoalId = ctx.serverGoalId;
    enqueueLogUnit(ctx);
    return serializeLogUnitCommit(`${ctx.habitId}:${ctx.dayKey}`, async () => {
      try {
        if (!ctx.scope.current() || !isCurrent()) return null;
        const result = await goalCompletionsApi.create(
          {
            goal_id: serverGoalId,
            did_complete: ctx.amount !== 0,
            completed_on: ctx.completedOn,
            completed_units: ctx.amount,
            ...(viaTimer ? { via_timer: true } : {}),
            ...(source ? { source } : {}),
          },
          {
            idempotencyKey: logUnitIdempotencyKey(ctx.operationId),
            ...(ctx.scope.credentials.length ? { token: ctx.scope.credentials[0] } : {}),
          },
        );
        if (ctx.scope.current()) onCommitted?.(result);
        return result;
      } finally {
        forgetLogUnit(ctx);
      }
    });
  },

  /** Replace this habit/day's optimistic rows with the confirmed server total. */
  reconcileLogUnitContext: (ctx: LogUnitContext, result: CheckInResult): void => {
    if (!ctx.scope.current()) return;
    reconcileStoredHabitDay(ctx.habitId, ctx.dayKey, ctx.timezone, result, ctx.operationId);
    forgetLogUnit(ctx);
    clearLogUnitRollbackBaseline(ctx);
  },

  /** Confirm a quiet log before the next request in this habit/day's stream. */
  reconcileReservedLogUnitContext: (ctx: LogUnitContext, result: CheckInResult): void => {
    if (!ctx.scope.current()) return;
    if (!getHabits().some((habit) => habit.id === ctx.habitId)) {
      forgetLogUnit(ctx);
      return;
    }
    const later = laterOptimisticLogUnits(ctx);
    const confirm = (habits: Habit[]) => withQuietLogConfirmation(habits, ctx, result, later);
    rebasePendingLogUnitRollbacks(confirm);
    const next = confirm(getHabits());
    setHabits(next);
    void persistHabits(next);
    forgetLogUnit(ctx);
  },

  /**
   * Failure step. Restores BOTH the store AND the on-disk snapshot —
   * before this fix `revertOnFailure` only touched the store, so the
   * next cold start would rehydrate the optimistic state and desync
   * from the server (BUG-FE-HABIT-001).
   */
  rollbackLogUnitContext: (ctx: LogUnitContext): void => {
    if (!ctx.scope.current()) return;
    forgetLogUnit(ctx);
    const baseline = takeLogUnitRollbackBaseline(ctx);
    setHabits(baseline);
    void persistHabits(baseline);
  },

  /**
   * Build the toast for a successful log. Returns the milestone toast when
   * the user crosses a tier threshold, else a generic confirmation toast so
   * every successful log produces visible feedback. Called from `onSuccess`
   * — never from `apply` — so a server-rejected check-in does not flash any
   * celebration the user did not earn.
   */
  buildLogUnitToast: (ctx: LogUnitContext, result?: CheckInResult): ToastConfig => {
    if (ctx.amount < 0 && result) {
      const unit = ctx.currentGoal.target_unit;
      if (result.day_units === 0) {
        return {
          message: `${ctx.habitName} is back to 0 ${unit} today`,
          icon: LOG_CONFIRMATION_ICON,
          color: colors.success,
        };
      }
      return {
        message: `Subtracted ${Math.abs(ctx.amount)} ${unit} from ${ctx.habitName}`,
        icon: LOG_CONFIRMATION_ICON,
        color: colors.success,
      };
    }
    const milestone = buildMilestoneToast(
      ctx.habitName,
      ctx.oldProgress,
      ctx.newProgress,
      ctx.currentGoal,
      ctx.nextGoal,
    );
    return withRunMilestone(
      milestone ?? buildLogConfirmationToast(ctx.habitName, ctx.amount),
      ctx,
      result,
    );
  },

  /**
   * Save a scaffolding pass over the habits the user already has.
   *
   * Takes either the modal's bare picks — the only thing the onboarding modal
   * can produce today, since it builds its list from scratch and never reads
   * the store — or a plan a caller derived itself, which is how a modal that
   * showed the user their current habits and asked would state a release.
   * Picks are read against the store here so the fix is reachable through the
   * screen that exists rather than waiting on the one that does not.
   *
   * ``programStartDay`` is the ``YYYY-MM-DD`` the modal's start-date picker
   * showed: the day the program is anchored to, sent as picked (#3097).
   * ``options.notify`` receives the one message to show when that day did not
   * take -- a refusal, or a pick that never reached the server (#3728); the
   * modal renders it, because ``Alert.alert`` shows nothing on the web.
   * ``options.opensPass`` is the decision the modal showed (pass window or
   * pass 1's own), so the save cannot decide differently from what was seen.
   */
  onboardingSave: async (
    input: readonly OnboardingHabit[] | HabitMergePlan,
    showToast?: ShowToast,
    tz?: string,
    programStartDay?: string,
    options: ScaffoldSaveOptions = {},
  ): Promise<void> => {
    const existing = getHabits();
    const zone = tz ?? detectDeviceTimezone();
    const picked = asMergePlan(input, existing);
    // Read from the picks, not from the merged store: the picks are the dates
    // the user just chose, while a kept row carries a date this pass did not
    // ask about — a carryover's is from before the program began at all.
    const laidDay = laidStartDay(pickedHabits(picked), programStartDay);
    const plan = laidDay === null ? picked : layFromAccountDay(picked, laidDay, zone);
    const ops = planHabitMerge(plan, existing);
    setHabits(ops.nextStore);
    showToast?.({
      message: 'Tap a habit tile to edit its goals.',
      icon: 'hint',
      duration: INSTRUCTIONAL_TOAST_DURATION_MS,
    });
    // The picked day reaches the server before any row is created (#3097). A
    // session that ended while it was out writes nothing more under whoever
    // holds the device now.
    const anchored = await commitScaffoldAnchor({
      opensPass: options.opensPass ?? scaffoldOpensPassNow(existing, zone),
      pickedDay: programStartDay ?? laidDay,
      correctionDay: scaffoldStartDay(pickedHabits(plan), laidDay, zone),
      zone,
      notify: options.notify ?? alertScaffoldNotice,
    });
    if (anchored === 'ended') return;
    // A refused day leaves the habits as if it had never been picked (#3748).
    const saving = layFromRunningPass(anchored, picked, existing, { ops, laidDay, zone });
    const stillHere = await commitHabitMerge(saving, zone);
    if (stillHere.length > 0) setHabits([...getHabits(), ...stillHere]);
    // Persist BEFORE the reload, which is the only order that survives a pass
    // that released everything: ``loadHabits`` reads this cache back, and its
    // stuck-user recovery re-POSTs whatever it finds there when the server
    // returns an empty list — resurrecting, from a cache still holding the
    // pre-merge list, exactly the habits the user just let go of.
    await persistHabits(getHabits());
    // Round-trip server-assigned ids — synthetic goal ids would 404 on log.
    // If this GET fails, synthetic ids survive until the next launch — see #282.
    await loadHabits(zone);
  },

  /**
   * Change the program start date from outside the scaffolding pass -- the
   * Settings edit (#3097). The server moves the anchor first; only once it has
   * agreed are the program rows re-laid from the new day and committed through
   * ``saveHabitOrder``, the same commit the reorder modal uses. No row is
   * re-POSTed, carryover rows keep their own dates, and a ring already revealed
   * stays revealed (the server guarantees that). A refusal or a dropped
   * connection changes nothing and is returned for the caller to show. When
   * the anchor moved but the row PUTs failed, the rows are put back as the
   * server holds them and ``rows_unsaved`` is returned -- never ``saved`` --
   * with no alert of its own, so the screen says one honest thing.
   */
  changeProgramStart: async (day: string, tz?: string): Promise<ProgramStartChangeOutcome> => {
    const zone = tz ?? detectDeviceTimezone();
    const outcome = await commitProgramStart(day, { tz: zone });
    if (outcome.kind !== 'saved') return outcome;
    const current = getHabits();
    if (current.length === 0) return outcome;
    const moved = await commitOrderedRows(
      layProgramRows(current, day, zone),
      zone,
      restoreRows(current),
    );
    return moved ? outcome : { kind: 'rows_unsaved', message: HABIT_ROWS_NOT_MOVED_COPY };
  },

  /**
   * Re-cascade the habits waiting for a pending pass from ``toDay`` (#3762),
   * without moving the pass: the retry after ``movePendingPass`` came back
   * ``rows_unsaved``, whose pass already stands on ``toDay``. Resolves whether
   * the rows landed.
   */
  movePassHabits: (toDay: string, tz?: string): Promise<boolean> =>
    movePassHabits(toDay, tz ?? detectDeviceTimezone()),

  /**
   * Move a pending pass to ``toDay`` -- a later day reschedules it, today or an
   * earlier day starts it now -- and the habits waiting for it with it (#3762).
   * The server moves the pass first through ``POST /stages/passes``; only once
   * it has agreed are the locked program habits re-cascaded from ``toDay``,
   * each at its own slot's interval. An unlocked habit is never touched. A refusal or a dropped connection writes no row and is returned
   * for the caller to show; when the pass moved but the rows could not follow,
   * the rows are put back and ``rows_unsaved`` is returned -- never ``saved``.
   */
  movePendingPass: async (toDay: string, tz?: string): Promise<ProgramStartChangeOutcome> => {
    const zone = tz ?? detectDeviceTimezone();
    const outcome = await commitPassStart(toDay, { tz: zone });
    if (outcome.kind !== 'saved') return outcome;
    return (await movePassHabits(toDay, zone))
      ? outcome
      : { kind: 'rows_unsaved', message: PASS_HABITS_NOT_MOVED_COPY };
  },

  revealAllHabits: (tz?: string): void => {
    const next = getHabits().map((h) => ({ ...h, revealed: true }));
    syncRevealState(
      next,
      "We couldn't open every habit. They're back as they were — check your connection and try again.",
      tz ?? detectDeviceTimezone(),
    );
  },

  /**
   * Re-lock affordance: flips every UNTOUCHED habit (zero logged completions)
   * back to locked, leaving any habit the user has already logged against
   * unlocked. Re-locking is an allowed, declinable bulk action; it only hides
   * the tile — the underlying completions are preserved, so unlocking again
   * restores full history. Keys strictly off completions, never the calendar.
   */
  lockUntouchedHabits: (tz?: string): void => {
    const next = getHabits().map((h) => ({
      ...h,
      revealed: (h.completions?.length ?? 0) > 0,
    }));
    syncRevealState(
      next,
      "We couldn't set those habits aside. They're back as they were — check your connection and try again.",
      tz ?? detectDeviceTimezone(),
    );
  },

  unlockHabit: (habitId: number, tz?: string): void => {
    const next = getHabits().map((h) => (h.id === habitId ? { ...h, revealed: true } : h));
    syncRevealState(
      next,
      "We couldn't open that habit. It's back as it was — check your connection and try again.",
      tz ?? detectDeviceTimezone(),
    );
  },

  /**
   * Update a habit's icon and sync to the backend. Previously only mutated
   * the in-memory store, so the emoji was lost on the next ``GET /habits``
   * (logout, app restart, or even a stuck-user re-fetch). Persists locally
   * for instant rehydrate, then PUTs the row; on failure the rollback
   * restores both the store and the on-disk snapshot.
   */
  setEmojiForHabit: (index: number, emoji: string, tz?: string): void => {
    const prev = getHabits();
    const target = prev[index];
    if (!target) return;
    const updated: Habit = { ...target, icon: emoji };
    const next = prev.map((h, i) => (i === index ? updated : h));
    setHabits(next);
    void persistHabits(next);
    if (!isServerBackedHabit(updated)) return;
    habitsApi
      .update(updated.id, toApiPayload(updated, tz ?? detectDeviceTimezone()))
      .catch(
        revertOnFailure(
          prev,
          "We couldn't save the new icon. Your previous icon was restored — check your connection and try again.",
        ),
      );
  },
};

export type HabitManager = typeof habitManager;
