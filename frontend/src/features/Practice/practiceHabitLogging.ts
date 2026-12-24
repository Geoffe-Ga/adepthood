import { practiceHabitAmount } from './habitSessionAmount';

import type { CheckInResult, PracticeSessionCreate, PracticeSessionResponse } from '@/api';
import type { HabitManager, LogUnitContext } from '@/features/Habits/services/habitManager';

/** The timer reservation contract; bind only to the tested shared manager foundation. */
export interface TimerHabitLogService extends Pick<HabitManager, 'prepareLogUnit'> {
  reserveLogUnitContext: (_ctx: LogUnitContext) => void;
  discardLogUnitContext: (_ctx: LogUnitContext) => void;
  reconcileReservedLogUnitContext: (_ctx: LogUnitContext, _result: CheckInResult) => void;
  commitLogUnitContext: (
    _ctx: LogUnitContext,
    _options: {
      viaTimer: boolean;
      source: 'practice_link';
      isCurrent: () => boolean;
      onCommitted: (_result: CheckInResult) => void;
    },
  ) => Promise<CheckInResult | null>;
}
/** A failed attempt's context, with the habit unit its amount was measured in. */
export interface PreparedPracticeHabitLog {
  ctx: LogUnitContext;
  unit: PracticeHabitLogOptions['habit']['unit'];
}
/** When a sitting began and ended, both ISO instants. */
export interface SittingWindow {
  started_at: string;
  ended_at: string;
}
/**
 * What the server confirmed: one of the person's own sessions, or a Return sit.
 * A sit is noted on the arc and has no practice session of its own (#4158).
 */
export type ConfirmedSitting =
  | { session: PracticeSessionResponse; payload: PracticeSessionCreate; sit?: undefined }
  | { sit: SittingWindow; session?: undefined; payload?: undefined };
export interface PracticeHabitLogOptions {
  /** Resolve a currently eligible server-backed timer habit before calling. */
  habit: { id: number; name: string; unit: 'minutes' | 'sessions' };
  timezone: string;
  viaTimer?: boolean;
  isCurrent: () => boolean;
  isOwnerCurrent: () => boolean;
  onNotice: (_message: string) => void;
  manager: TimerHabitLogService;
  /** A retry passes what its failed attempt prepared, so the operation id is kept. */
  prepared?: PreparedPracticeHabitLog;
  /** Receives the failed attempt's context and unit; a retry hands it back as ``prepared``. */
  onFailed?: (_prepared: PreparedPracticeHabitLog) => void;
}
export type PracticeHabitLogInput = PracticeHabitLogOptions & ConfirmedSitting;

function admitted(input: PracticeHabitLogInput): boolean {
  if (!input.isCurrent()) return false;
  if (input.sit) return true;
  const { session, payload } = input;
  return (
    session.completed === true &&
    payload.completed === true &&
    session.id > 0 &&
    session.user_practice_id === payload.user_practice_id
  );
}
/** A prepared amount is only true for the habit, and the unit, it was measured for. */
function reusable(
  prepared: PreparedPracticeHabitLog,
  habit: PracticeHabitLogOptions['habit'],
): LogUnitContext | null {
  return prepared.ctx.habitId === habit.id && prepared.unit === habit.unit ? prepared.ctx : null;
}
function prepare(input: PracticeHabitLogInput): LogUnitContext | null {
  const { habit, manager } = input;
  if (!admitted(input)) return null;
  if (input.prepared) return reusable(input.prepared, habit);
  const sat = input.sit ?? input.payload;
  const elapsed = Date.parse(sat.ended_at) - Date.parse(sat.started_at);
  const amount = practiceHabitAmount(habit.unit, elapsed);
  if (amount === null) return null;
  const ctx = manager.prepareLogUnit(habit.id, amount, input.timezone, new Date(sat.ended_at));
  if (!ctx || ctx.serverGoalId === null || ctx.isDemoSeed) return null;
  return ctx;
}
function successNotice(input: PracticeHabitLogInput, amount: number): string {
  if (input.habit.unit === 'sessions') return `Logged a session to ${input.habit.name}`;
  return `Logged ${amount} ${amount === 1 ? 'minute' : 'minutes'} to ${input.habit.name}`;
}

/** Practice persistence is already complete. Only a confirmed habit response can announce a log. */
export async function logCompletedPracticeHabit(
  input: PracticeHabitLogInput,
): Promise<'ignored' | 'logged' | 'failed'> {
  const ctx = prepare(input);
  if (!ctx) return 'ignored';
  const { manager } = input;
  manager.reserveLogUnitContext(ctx);
  let result: CheckInResult | null;
  try {
    result = await manager.commitLogUnitContext(ctx, {
      viaTimer: input.viaTimer ?? true,
      source: 'practice_link',
      isCurrent: input.isCurrent,
      onCommitted: (confirmed) => {
        if (input.isOwnerCurrent()) manager.reconcileReservedLogUnitContext(ctx, confirmed);
      },
    });
  } catch {
    console.warn('Could not log the completed practice to its linked habit.');
    if (input.isCurrent()) input.onNotice(`Couldn't log to ${input.habit.name}`);
    input.onFailed?.({ ctx, unit: input.habit.unit });
    return 'failed';
  } finally {
    manager.discardLogUnitContext(ctx);
  }
  if (!result) return 'ignored';
  if (input.isCurrent()) input.onNotice(successNotice(input, ctx.amount));
  return 'logged';
}
