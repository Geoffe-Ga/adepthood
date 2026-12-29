/**
 * Pure habit-count helpers shared by summary surfaces (e.g. the journal stat
 * tiles). Kept free of any store or hook usage so callers pass in the habit
 * list they already subscribe to, rather than reading an imperative snapshot.
 */
import type { Habit } from '@/features/Habits/Habits.types';
import { isDoneToday, isHabitUnlocked } from '@/features/Habits/HabitUtils';
import { DEFAULT_TIMEZONE } from '@/utils/dateUtils';

/**
 * Count habits done today, each held to its own goals (see {@link isDoneToday}).
 *
 * `tz` defaults to `DEFAULT_TIMEZONE`, but callers that know the user's zone
 * (the journal habit tile passes the auth-hydrated one) should thread it so the
 * "today" bucket matches the user's calendar day near a midnight boundary.
 */
export function countDoneToday(habits: readonly Habit[], tz: string = DEFAULT_TIMEZONE): number {
  return habits.filter((h) => isDoneToday(h, tz)).length;
}

/**
 * The subset of unlocked habits — those the user has revealed. Unlock is
 * represented solely by the backend-reconciled `revealed` flag (see
 * {@link isHabitUnlocked}). No stage argument is needed because the client must
 * not independently repeat eligibility and undo a manual re-lock.
 */
export function unlockedHabits(habits: readonly Habit[]): Habit[] {
  return habits.filter((h) => isHabitUnlocked(h));
}
