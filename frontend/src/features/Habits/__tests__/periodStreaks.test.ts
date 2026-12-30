/* eslint-env jest */
/* global describe, it, expect, jest, afterEach */
import { dayKeyToInstant } from '../../../utils/dateUtils';
import type { Goal, Habit } from '../Habits.types';
import {
  formatStreakAdjective,
  computeCurrentStreak,
  formatStreakCount,
  logHabitUnits,
  periodCurrentStreak,
  periodLongestStreak,
  periodStreakCadence,
  streakPeriodKind,
  type PeriodStreakCadence,
} from '../HabitUtils';

import { readBackendSource } from '@/testing/backendSource';

/**
 * Period-counted streaks for weekly / monthly cadences (#2819).
 *
 * The parity fixture is shared with the backend's
 * `tests/domain/test_period_streaks.py`; both sides must report the same
 * current / longest streak for every case.
 */

interface ParityCase {
  name: string;
  timezone: string;
  today: string;
  start_date: string;
  is_additive: boolean;
  frequency: number;
  frequency_unit: Goal['frequency_unit'];
  targets: Record<Goal['tier'], number>;
  completions: [string, number][];
  expected: { current: number; longest: number };
}

const { cases } = JSON.parse(
  readBackendSource('tests', 'fixtures', 'streak_parity', 'cadence_streaks.json'),
) as { cases: ParityCase[] };
const TIERS: Goal['tier'][] = ['low', 'clear', 'stretch'];

const habitFor = (c: ParityCase): Habit => ({
  id: 1,
  stage: 'Beige',
  name: 'Lifting',
  icon: '🏋️',
  streak: 0,
  energy_cost: 0,
  energy_return: 0,
  start_date: dayKeyToInstant(c.start_date, c.timezone),
  goals: TIERS.map((tier, index) => ({
    id: index + 1,
    tier,
    title: tier,
    target: c.targets[tier],
    target_unit: 'sessions',
    frequency: c.frequency,
    frequency_unit: c.frequency_unit,
    is_additive: c.is_additive,
  })),
  completions: c.completions.map(([day, units], index) => ({
    id: `c-${index}`,
    timestamp: dayKeyToInstant(day, c.timezone),
    local_day: day,
    completed_units: units,
  })),
});

const freezeToday = (c: ParityCase): void => {
  jest.useFakeTimers();
  jest.setSystemTime(dayKeyToInstant(c.today, c.timezone));
};

afterEach(() => {
  jest.useRealTimers();
});

describe('shared client/server streak parity fixture', () => {
  it.each(cases.map((c) => [c.name, c] as const))(
    '%s: the tile streak matches the server',
    (_name, c) => {
      freezeToday(c);
      const habit = habitFor(c);

      expect(computeCurrentStreak(habit, habit.completions ?? [], c.timezone)).toBe(
        c.expected.current,
      );
    },
  );

  // The client keeps no day-cadence longest streak — the server's Story owns
  // it — so the longest leg covers the period walk the tile shares.
  const periodCases = cases.flatMap((c) => {
    const cadence = periodStreakCadence(habitFor(c), c.timezone);
    return cadence ? [[c.name, c, cadence] as const] : [];
  });
  it.each(periodCases)('%s: the period walk longest matches the server', (_name, c, cadence) => {
    const days = c.completions.map(([day, units]) => ({ day, units }));

    expect(periodCurrentStreak(days, c.today, cadence)).toBe(c.expected.current);
    expect(periodLongestStreak(days, c.today, cadence)).toBe(c.expected.longest);
  });
});

const weekly = (overrides: Partial<PeriodStreakCadence> = {}): PeriodStreakCadence => ({
  kind: 'week',
  periodTarget: 3,
  startDay: '2026-03-02',
  subtractive: false,
  ...overrides,
});

describe('period streak walk', () => {
  it('returns 0 before a subtractive habit has started', () => {
    const cadence = weekly({ subtractive: true, startDay: '2026-04-06' });
    expect(periodCurrentStreak([], '2026-03-11', cadence)).toBe(0);
    expect(periodLongestStreak([], '2026-03-11', cadence)).toBe(0);
  });

  it('counts additive history logged before the start date', () => {
    const days = [
      { day: '2026-02-23', units: 3 },
      { day: '2026-03-02', units: 3 },
    ];
    const cadence = weekly({ startDay: '2026-03-04' });
    expect(periodCurrentStreak(days, '2026-03-11', cadence)).toBe(2);
    expect(periodLongestStreak(days, '2026-03-11', cadence)).toBe(2);
  });

  it('resets the longest run on an unmet closed week', () => {
    const days = ['2026-02-02', '2026-02-09', '2026-02-16', '2026-03-02'].map((day) => ({
      day,
      units: 3,
    }));
    const cadence = weekly({ startDay: '2026-02-02' });
    expect(periodLongestStreak(days, '2026-03-11', cadence)).toBe(3);
    expect(periodCurrentStreak(days, '2026-03-11', cadence)).toBe(1);
  });

  it('walks months back across a year boundary', () => {
    const days = [
      { day: '2025-11-03', units: 4 },
      { day: '2025-12-31', units: 4 },
      { day: '2026-01-15', units: 4 },
    ];
    const cadence: PeriodStreakCadence = {
      kind: 'month',
      periodTarget: 4,
      startDay: '2025-11-01',
      subtractive: false,
    };
    expect(periodCurrentStreak(days, '2026-02-10', cadence)).toBe(3);
    expect(periodLongestStreak(days, '2026-02-10', cadence)).toBe(3);
  });
});

describe('period streak target', () => {
  const lowGritCase = (): ParityCase =>
    cases.find((c) => c.name.startsWith('weekly additive: a week that meets only Low Grit'))!;

  it('keeps an additive run at the Low Grit floor, not the clear tier', () => {
    const cadence = periodStreakCadence(habitFor(lowGritCase()), 'UTC');
    expect(cadence?.periodTarget).toBe(1);
  });

  it("uses the low tier's own frequency for a 1x / 3x / 5x weekly ladder", () => {
    const base = habitFor(lowGritCase());
    const frequencies = [1, 3, 5];
    const habit: Habit = {
      ...base,
      goals: base.goals.map((g, index) => ({ ...g, target: 1, frequency: frequencies[index]! })),
    };
    expect(periodStreakCadence(habit, 'UTC')?.periodTarget).toBe(1);
  });

  it('falls back to the clear tier when the low tier counts in another period', () => {
    const base = habitFor(lowGritCase());
    const habit: Habit = {
      ...base,
      goals: base.goals.map((g) =>
        g.tier === 'low' ? { ...g, frequency_unit: 'per_day' as const } : g,
      ),
    };
    const cadence = periodStreakCadence(habit, 'UTC');
    expect(cadence?.kind).toBe('week');
    expect(cadence?.periodTarget).toBe(3);
  });

  it('keeps a subtractive run within the Low Grit limit, not the clear tier', () => {
    const subtractive = cases.find((c) => c.name.startsWith('weekly subtractive: abstention'))!;
    expect(periodStreakCadence(habitFor(subtractive), 'UTC')?.periodTarget).toBe(
      subtractive.targets.low * subtractive.frequency,
    );
  });

  it('resolves duplicate low tiers to the most forgiving one', () => {
    const additive = habitFor(lowGritCase());
    const easierLow = { ...additive.goals[0]!, id: 9, target: 0.5 };
    expect(
      periodStreakCadence({ ...additive, goals: [...additive.goals, easierLow] }, 'UTC')
        ?.periodTarget,
    ).toBe(0.5);

    const subtractive = habitFor(
      cases.find((c) => c.name.startsWith('weekly subtractive: abstention'))!,
    );
    const looserLow = { ...subtractive.goals[0]!, id: 9, target: 6 };
    expect(
      periodStreakCadence({ ...subtractive, goals: [...subtractive.goals, looserLow] }, 'UTC')
        ?.periodTarget,
    ).toBe(6);
  });
});

/**
 * With two Low Grit rows, the most forgiving one is picked by the amount the
 * streak compares (#3690): a day is held to `target`, a week to
 * `target × frequency`. `6 × 1` and `4 × 2` rank in opposite orders by those
 * two amounts. Mirrors the backend's `test_period_streaks.py` pair.
 */
describe('duplicate Low Grit rows rank by the amount their streak compares (#3690)', () => {
  const orders = [
    ['loaded first', false],
    ['loaded last', true],
  ] as const;
  const laddered = (prefix: string, flip: boolean): { habit: Habit; base: ParityCase } => {
    const base = cases.find((c) => c.name.startsWith(prefix))!;
    const habit = habitFor(base);
    const [low, ...rest] = habit.goals;
    const lows: Goal[] = [
      { ...low!, id: 8, target: 6, frequency: 1 },
      { ...low!, id: 9, target: 4, frequency: 2 },
    ];
    return { base, habit: { ...habit, goals: [...(flip ? lows.reverse() : lows), ...rest] } };
  };

  it.each(orders)('holds a day to the larger raw target, %s', (_name, flip) => {
    const { habit, base } = laddered('daily subtractive keeps', flip);
    freezeToday(base);
    const logged = (units: number): Habit['completions'] => [
      {
        id: 'today',
        timestamp: dayKeyToInstant(base.today, base.timezone),
        local_day: base.today,
        completed_units: units,
      },
    ];
    const streakAt = (units: number): number =>
      computeCurrentStreak(habit, logged(units) ?? [], base.timezone);

    // Six is within the kept limit, so the day counts like a clean one; seven breaks it.
    expect(streakAt(6)).toBe(streakAt(0));
    expect(streakAt(6)).toBeGreaterThan(0);
    expect(streakAt(7)).toBe(0);
  });

  it.each(orders)('holds a week to the larger target × frequency, %s', (_name, flip) => {
    const { habit } = laddered('weekly subtractive: abstention', flip);
    expect(periodStreakCadence(habit, 'UTC')?.periodTarget).toBe(8);
  });
});

describe('streak copy', () => {
  it('keeps the daily copy and pluralises weeks and months', () => {
    expect(formatStreakCount(1, 'day')).toBe('1 days');
    expect(formatStreakCount(1, 'week')).toBe('1 week');
    expect(formatStreakCount(3, 'week')).toBe('3 weeks');
    expect(formatStreakCount(2, 'month')).toBe('2 months');
    expect(formatStreakAdjective(6, 'week')).toBe('6-week');
    expect(formatStreakAdjective(4, 'day')).toBe('4-day');
  });

  it('reads the streak period from the clear tier, falling back to day', () => {
    const [weeklyCase] = cases;
    expect(streakPeriodKind(habitFor(weeklyCase!))).toBe('week');
    expect(streakPeriodKind({ ...habitFor(weeklyCase!), goals: [] })).toBe('day');
  });
});

describe('optimistic weekly log', () => {
  it('extends the streak only when the log completes the open week', () => {
    const [weeklyCase] = cases;
    freezeToday(weeklyCase!);
    const habit = { ...habitFor(weeklyCase!), streak: 2 };
    const now = dayKeyToInstant(weeklyCase!.today, weeklyCase!.timezone);

    const second = logHabitUnits(habit, 1, now, weeklyCase!.timezone);
    expect(second.streak).toBe(2);

    const third = logHabitUnits(second, 1, now, weeklyCase!.timezone);
    expect(third.streak).toBe(3);
  });
});

describe('logging toward a daily habit moves the streak at Low Grit', () => {
  const NOW = new Date('2026-03-11T19:00:00Z');
  const daily = (additive = true): Habit =>
    habitFor({
      name: 'daily',
      timezone: 'UTC',
      today: '2026-03-11',
      start_date: '2026-03-01',
      is_additive: additive,
      frequency: 1,
      frequency_unit: 'per_day',
      targets: { low: 100, clear: 135, stretch: 150 },
      completions: [],
      expected: { current: 0, longest: 0 },
    });
  const streaksAfter = (habit: Habit, amounts: number[], on = NOW): number[] => {
    let current = habit;
    return amounts.map((amount) => {
      current = logHabitUnits(current, amount, on, 'UTC');
      return current.streak;
    });
  };

  it('waits for the log that reaches it, counts the day once, and lets go again', () => {
    expect(streaksAfter({ ...daily(), streak: 4 }, [37, 63, 50, -60])).toEqual([4, 5, 5, 4]);
  });

  it('holds a backfilled day to its own total, not to what today has', () => {
    const today = logHabitUnits({ ...daily(), streak: 4 }, 100, NOW, 'UTC');
    expect(streaksAfter(today, [40, 60], new Date('2026-03-09T12:00:00Z'))).toEqual([5, 6]);
  });

  it('counts any amount for a habit with no goals, and never moves a limit habit', () => {
    expect(streaksAfter({ ...daily(), goals: [] }, [0.5, 1])).toEqual([1, 1]);
    expect(streaksAfter({ ...daily(false), streak: 4 }, [37, 200])).toEqual([4, 4]);
  });
});
