/* eslint-env jest */
import { jest, afterEach, beforeEach, describe, it, expect } from '@jest/globals';

import { countDoneToday, unlockedHabits } from '../habitCounts';
import type { Goal, Habit } from '../Habits.types';
import { logHabitUnits } from '../HabitUtils';

const DAY_MS = 24 * 60 * 60 * 1000;

const makeHabit = (overrides: Partial<Habit> = {}): Habit => ({
  id: 1,
  stage: 'Beige',
  name: 'Test Habit',
  icon: 'leaf',
  streak: 0,
  energy_cost: 5,
  energy_return: 5,
  start_date: new Date('2020-01-01T00:00:00Z'),
  goals: [],
  completions: [],
  revealed: true,
  ...overrides,
});

describe('countDoneToday', () => {
  it('counts a habit with a completed_units > 0 completion timestamped today', () => {
    const habit = makeHabit({
      completions: [{ id: 'c1', timestamp: new Date(), completed_units: 1 }],
    });
    expect(countDoneToday([habit])).toBe(1);
  });

  it('excludes a completion with completed_units === 0', () => {
    const habit = makeHabit({
      completions: [{ id: 'c1', timestamp: new Date(), completed_units: 0 }],
    });
    expect(countDoneToday([habit])).toBe(0);
  });

  it('excludes completions logged on a different calendar day', () => {
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
    const habit = makeHabit({
      completions: [{ id: 'c1', timestamp: twoDaysAgo, completed_units: 1 }],
    });
    expect(countDoneToday([habit])).toBe(0);
  });

  it('returns 0 for an empty habit list', () => {
    expect(countDoneToday([])).toBe(0);
  });

  it('buckets a near-midnight completion by the passed timezone, not UTC', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-02T02:00:00Z'));
    const habit = makeHabit({
      completions: [{ id: 'c1', timestamp: new Date('2026-07-01T20:00:00Z'), completed_units: 1 }],
    });
    // In UTC the completion (Jul 1) and now (Jul 2) fall on different days.
    expect(countDoneToday([habit], 'UTC')).toBe(0);
    // In Tokyo (UTC+9) both instants land on Jul 2, so it counts as done today.
    expect(countDoneToday([habit], 'Asia/Tokyo')).toBe(1);
  });

  it('prefers canonical local_day over a stale audit timestamp', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-02T12:00:00Z'));
    const habit = makeHabit({
      completions: [
        {
          id: 'canonical-today',
          timestamp: new Date('2000-01-01T00:00:00Z'),
          local_day: '2026-07-02',
          completed_units: 1,
        },
      ],
    });

    expect(countDoneToday([habit], 'UTC')).toBe(1);
  });
});

afterEach(() => {
  jest.useRealTimers();
});

const ladder = (targets: [number, number, number], shared: Partial<Goal> = {}): Goal[] =>
  (['low', 'clear', 'stretch'] as const).map((tier, i) => ({
    id: i + 1,
    title: tier,
    tier,
    target: targets[i]!,
    target_unit: 'g',
    frequency: 1,
    frequency_unit: 'per_day',
    is_additive: true,
    ...shared,
  }));

describe('countDoneToday holds a day to the habit goals', () => {
  // A Thursday, so earlier days of the same ISO week exist.
  const NOW = new Date('2026-07-02T12:00:00Z');
  const TODAY = '2026-07-02';
  const EARLIER_THIS_WEEK = '2026-06-30';
  const LAST_WEEK = '2026-06-26';

  const logged = (goals: Goal[], ...amounts: ReadonlyArray<readonly [string, number]>): Habit =>
    makeHabit({
      goals,
      completions: amounts.map(([day, units], i) => ({
        id: `c${i}`,
        timestamp: new Date(`${day}T10:00:00Z`),
        local_day: day,
        completed_units: units,
      })),
    });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });

  const DAILY = ladder([100, 135, 150]);
  const WEEKLY = ladder([1, 1, 1], { frequency: 3, frequency_unit: 'per_week' });
  const DAILY_LIMIT = ladder([3, 2, 1], { is_additive: false });
  const WEEKLY_LIMIT = ladder([3, 2, 1], { is_additive: false, frequency_unit: 'per_week' });

  it.each<[string, Habit, number]>([
    ['some logged, short of Low Grit', logged(DAILY, [TODAY, 37]), 0],
    ['just short of Low Grit', logged(DAILY, [TODAY, 99.5]), 0],
    ['exactly Low Grit', logged(DAILY, [TODAY, 100]), 1],
    ['several logs that reach Low Grit together', logged(DAILY, [TODAY, 37], [TODAY, 63]), 1],
    ['taken back below Low Grit', logged(DAILY, [TODAY, 100], [TODAY, -1]), 0],
    ['enough only with yesterday', logged(DAILY, [TODAY, 37], ['2026-07-01', 100]), 0],
    ['no low tier: held to Clear', logged(DAILY.slice(1), [TODAY, 100]), 0],
    [
      'two low tiers: the easier one',
      logged([...DAILY, { ...DAILY[0]!, target: 30 }], [TODAY, 37]),
      1,
    ],
    ['one full session of a week not yet met', logged(WEEKLY, [TODAY, 1]), 1],
    ['part of a session of a week not yet met', logged(WEEKLY, [TODAY, 0.5]), 0],
    [
      'part of a session that completes the week',
      logged(WEEKLY, [EARLIER_THIS_WEEK, 2.5], [TODAY, 0.5]),
      1,
    ],
    ['a met week with nothing today', logged(WEEKLY, [EARLIER_THIS_WEEK, 3]), 0],
    ['a met week that is over', logged(WEEKLY, [LAST_WEEK, 3], [TODAY, 0.5]), 0],
    ['a limit, within Low Grit', logged(DAILY_LIMIT, [TODAY, 3]), 1],
    ['a limit, gone over', logged(DAILY_LIMIT, [TODAY, 4]), 0],
    ['a limit with nothing logged', logged(DAILY_LIMIT), 0],
    ['a weekly limit, within it', logged(WEEKLY_LIMIT, [EARLIER_THIS_WEEK, 2], [TODAY, 1]), 1],
    ['a weekly limit, gone over', logged(WEEKLY_LIMIT, [EARLIER_THIS_WEEK, 3], [TODAY, 1]), 0],
  ])('%s', (_case, habit, expected) => {
    expect(countDoneToday([habit], 'UTC')).toBe(expected);
  });

  it('holds an amount logged in the app to the same goals', () => {
    const partly = logHabitUnits(makeHabit({ goals: DAILY }), 37, NOW, 'UTC');
    expect(countDoneToday([partly], 'UTC')).toBe(0);
    expect(countDoneToday([logHabitUnits(partly, 63, NOW, 'UTC')], 'UTC')).toBe(1);
  });
});

describe('unlockedHabits', () => {
  it('returns only the revealed habit out of two', () => {
    const habit0 = makeHabit({ id: 10, revealed: true });
    const habit1 = makeHabit({ id: 11, revealed: false });
    expect(unlockedHabits([habit0, habit1])).toEqual([habit0]);
  });

  it('returns only the middle habit for an out-of-order revealed set', () => {
    const habit0 = makeHabit({ id: 20, revealed: false });
    const habit1 = makeHabit({ id: 21, revealed: true });
    const habit2 = makeHabit({ id: 22, revealed: false });
    expect(unlockedHabits([habit0, habit1, habit2])).toEqual([habit1]);
  });

  it('trusts the reconciled revealed flag instead of repeating eligibility', () => {
    const habits = [
      makeHabit({
        id: 30,
        stage: 'Clear Light',
        revealed: true,
        start_date: new Date(Date.now() + 7 * DAY_MS),
      }),
      makeHabit({
        id: 31,
        stage: 'Beige',
        revealed: false,
        start_date: new Date('2000-01-01T00:00:00Z'),
      }),
    ];
    expect(unlockedHabits(habits)).toEqual([habits[0]]);
  });

  it('returns an empty array when no habit is revealed', () => {
    const habits = [makeHabit({ id: 40, revealed: false }), makeHabit({ id: 41, revealed: false })];
    expect(unlockedHabits(habits)).toEqual([]);
  });

  it('returns an empty array for an empty habit list', () => {
    expect(unlockedHabits([])).toEqual([]);
  });
});

describe('second habit set (lap-agnostic counting)', () => {
  // 15 habits spanning both laps: indices 0-9 are the first lap, 10-14 are
  // the second. Revealed state and completions are mixed across the
  // boundary so lap position cannot leak into either count.
  const buildTwoLapHabits = (): Habit[] =>
    Array.from({ length: 15 }, (_, i) =>
      makeHabit({
        id: i + 1,
        revealed: i % 3 === 0, // revealed at 0, 3, 6, 9, 12 -- spans both laps
        completions: i === 12 ? [{ id: `c-${i}`, timestamp: new Date(), completed_units: 1 }] : [],
      }),
    );

  it('unlockedHabits returns exactly the revealed habits regardless of lap position', () => {
    const habits = buildTwoLapHabits();
    const unlocked = unlockedHabits(habits);
    expect(unlocked.map((h) => h.id)).toEqual([1, 4, 7, 10, 13]);
  });

  it('countDoneToday counts a completion on a second-lap habit (index >= 10)', () => {
    const habits = buildTwoLapHabits();
    // Only index 12 (the 13th habit, second lap) has a today completion.
    expect(countDoneToday(habits)).toBe(1);
  });
});
