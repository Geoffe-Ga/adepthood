/**
 * `useJournalTargetSummary` compares what the writer has logged on the habit
 * linked to their writing timer with that habit's own clear-tier target.
 *
 * Null when there is nothing to compare: no habit is linked, the link is not
 * known yet, or the linked habit has no clear tier. The unit is whatever the
 * habit counts, and the span is the goal's own period, so a weekly target is
 * never read as a daily one.
 *
 * The habit rows come from the shared store and are not fetched here: the tile
 * only ever sits beside `HabitsStatTile`, behind the same ring, whose
 * `useHabitsSummary` loads them on mount and on every return.
 */
import { useCallback, useEffect } from 'react';

import { useAuth } from '@/context/AuthContext';
import type { Habit } from '@/features/Habits/Habits.types';
import {
  getGoalTarget,
  periodOf,
  unitsInCurrentPeriod,
  type HabitPeriod,
} from '@/features/Habits/HabitUtils';
import { useRefetchOnReturn } from '@/hooks/useRefetchOnReturn';
import { useHabitStore } from '@/store/useHabitStore';
import { useWritingHabitLinkStore } from '@/store/useWritingHabitLinkStore';
import { useDayKey } from '@/utils/dayRollover';

export interface JournalTarget {
  done: number;
  target: number;
  /** The goal's own unit, e.g. "minutes" or "sessions". */
  unit: string;
  period: HabitPeriod['kind'];
}

/** ``'loading'`` while the linked habit's row is still on its way. */
export type JournalTargetSummary = JournalTarget | 'loading' | null;

/** Logged and target units for ``habit``'s clear tier in its current period. */
function summarize(habit: Habit | undefined, tz: string): JournalTarget | null {
  const goal = habit?.goals.find(({ tier }) => tier === 'clear');
  if (habit === undefined || goal === undefined) return null;
  return {
    done: unitsInCurrentPeriod(habit, goal, tz),
    target: getGoalTarget(goal),
    unit: goal.target_unit,
    period: periodOf(goal).kind,
  };
}

export function useJournalTargetSummary(): JournalTargetSummary {
  const { token, userTimezone } = useAuth();
  const habitId = useWritingHabitLinkStore((state) => state.habitId);
  const hydrate = useWritingHabitLinkStore((state) => state.hydrate);
  const habit = useHabitStore((state) => state.habits.find(({ id }) => id === habitId));
  const firstLoad = useHabitStore((state) => state.loading && state.habits.length === 0);

  // A no-op once the link is known; a return retries a read that failed.
  const readLink = useCallback(() => void hydrate(token ?? undefined), [hydrate, token]);
  useEffect(readLink, [readLink]);
  useRefetchOnReturn(readLink);
  // "Today" is bucketed at render, so the day boundary has to ask for one.
  useDayKey(userTimezone);

  if (habitId === null) return null;
  return firstLoad ? 'loading' : summarize(habit, userTimezone);
}
