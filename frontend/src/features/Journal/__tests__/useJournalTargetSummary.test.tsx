/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

const mockUiFlags = jest.fn<() => Promise<{ writing_session_habit_id: number | null }>>();
jest.mock('@/api', () => ({ uiFlags: { get: () => mockUiFlags() } }));
jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: 'token', userTimezone: 'America/Los_Angeles' }),
}));

import { useJournalTargetSummary } from '../useJournalTargetSummary';

import type { Goal, Habit } from '@/features/Habits/Habits.types';
import { useHabitStore } from '@/store/useHabitStore';
import { useWritingHabitLinkStore } from '@/store/useWritingHabitLinkStore';

/** Wednesday 2026-02-11, 13:00 in Los Angeles. */
const NOW = new Date('2026-02-11T21:00:00.000Z');
/** Still Tuesday evening there, though already Wednesday in UTC. */
const LAST_NIGHT = '2026-02-11T05:00:00.000Z';
const THIS_MORNING = '2026-02-11T17:00:00.000Z';

const goal = (tier: Goal['tier'], target: number, overrides: Partial<Goal> = {}): Goal => ({
  title: tier,
  tier,
  target,
  target_unit: 'minutes',
  frequency: 1,
  frequency_unit: 'per_day',
  is_additive: true,
  ...overrides,
});

const habit = (overrides: Partial<Goal> = {}): Habit => ({
  id: 7,
  stage: 'Beige',
  name: 'Morning writing',
  icon: 'leaf',
  streak: 0,
  energy_cost: 1,
  energy_return: 1,
  start_date: new Date('2026-01-01T00:00:00.000Z'),
  goals: [goal('low', 10, overrides), goal('clear', 20, overrides), goal('stretch', 40, overrides)],
  completions: [
    { id: 'a', timestamp: new Date(LAST_NIGHT), completed_units: 30 },
    { id: 'b', timestamp: new Date(THIS_MORNING), completed_units: 12 },
  ],
  revealed: true,
});

function setHabits(habits: Habit[], loading = false): void {
  useHabitStore.setState({ habits, loading });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  mockUiFlags.mockReset().mockResolvedValue({ writing_session_habit_id: 7 });
  useWritingHabitLinkStore.setState({ habitId: 7, hydrated: true });
  setHabits([habit()]);
});
afterEach(() => {
  useWritingHabitLinkStore.getState().reset();
  setHabits([]);
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('useJournalTargetSummary', () => {
  it('compares today’s units, in the writer’s zone, with the clear tier', () => {
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toEqual({ done: 12, target: 20, unit: 'minutes', period: 'day' });
  });

  it('still answers when today lands exactly on the target', () => {
    setHabits([
      {
        ...habit(),
        completions: [{ id: 'b', timestamp: new Date(THIS_MORNING), completed_units: 20 }],
      },
    ]);
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toMatchObject({ done: 20, target: 20 });
  });

  it('reads a weekly goal over its own week, not as a daily one', () => {
    setHabits([habit({ frequency: 3, frequency_unit: 'per_week', target_unit: 'sessions' })]);
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toEqual({ done: 42, target: 60, unit: 'sessions', period: 'week' });
  });

  it('has nothing to say when no habit is linked', () => {
    useWritingHabitLinkStore.setState({ habitId: null, hydrated: true });
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toBeNull();
  });

  it('is loading only while the linked habit is on its first way in', () => {
    setHabits([], true);
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toBe('loading');
    act(() => setHabits([], false));
    expect(result.current).toBeNull();
  });

  it('asks the server for the link when it is not known yet', async () => {
    useWritingHabitLinkStore.getState().reset();
    const { result } = renderHook(() => useJournalTargetSummary());
    expect(result.current).toBeNull();
    await act(async () => {});
    expect(mockUiFlags).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ done: 12, target: 20 });
  });
});
