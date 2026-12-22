import { describe, expect, it } from '@jest/globals';

import { dayKeyInTZ, dayKeyToInstant } from '../../../../utils/dateUtils';
import type { Habit, HabitMergePlan, OnboardingHabit } from '../../Habits.types';
import { calculateHabitStartDate } from '../../HabitUtils';
import { planHabitMerge, toApiPayload } from '../habitMerge';
import { isRecalculated, recalculatePassRows } from '../habitOrdering';

const MEDITATE = 'Meditate';

const habit = (over: Partial<Habit> = {}): Habit =>
  ({
    id: 7,
    name: MEDITATE,
    icon: '🧘',
    stage: 'Beige',
    streak: 4,
    revealed: true,
    energy_cost: 3,
    energy_return: 8,
    start_date: new Date('2025-01-01'),
    goals: [],
    completions: [],
    ...over,
  }) as Habit;

const pick = (over: Partial<OnboardingHabit> = {}): OnboardingHabit => ({
  id: 'existing-7',
  name: MEDITATE,
  icon: '🧘',
  energy_cost: 3,
  energy_return: 8,
  stage: 'Beige',
  start_date: new Date('2025-01-01'),
  ...over,
});

const rowFor = (ops: ReturnType<typeof planHabitMerge>, id: number): Habit | undefined =>
  ops.nextStore.find((row) => row.id === id);

describe('habit start-date wire calendar', () => {
  it('serialises a late-evening start on the user-local date, not tomorrow in UTC', () => {
    const localEvening = new Date('2026-09-11T03:00:00Z'); // Sep 10, 20:00 PDT

    expect(
      toApiPayload(habit({ start_date: localEvening }), 'America/Los_Angeles').start_date,
    ).toBe('2026-09-10');
  });
});

describe('bringing a habit along', () => {
  it('moves a program habit onto the carryover pages', () => {
    // The choice has to do something. A user saying a habit is already part of
    // them and finding it still competing for a program slot was offered a fork
    // with one destination.
    const plan: HabitMergePlan = [{ kind: 'brought-along', habitId: 7, habit: pick() }];

    const ops = planHabitMerge(plan, [habit({ is_carryover: false })]);

    expect(rowFor(ops, 7)?.is_carryover).toBe(true);
  });

  it('tells the server, so the habit is still on the negative lap after a logout', () => {
    const plan: HabitMergePlan = [{ kind: 'brought-along', habitId: 7, habit: pick() }];

    const ops = planHabitMerge(plan, [habit({ is_carryover: false, sort_order: 0 })]);

    expect(ops.updates).toHaveLength(1);
    expect(toApiPayload(ops.updates[0]!)).toEqual(
      expect.objectContaining({ is_carryover: true, name: MEDITATE }),
    );
  });

  it('leaves the beginning the habit actually had, and its unlock state with it', () => {
    const plan: HabitMergePlan = [
      {
        kind: 'brought-along',
        habitId: 7,
        habit: pick({ stage: 'Purple', start_date: new Date('2026-09-01') }),
      },
    ];

    const ops = planHabitMerge(plan, [habit({ is_carryover: false })]);

    const row = rowFor(ops, 7);
    expect(row?.stage).toBe('Beige');
    expect(row?.start_date).toEqual(new Date('2025-01-01'));
    expect(row?.revealed).toBe(true);
    expect(row?.streak).toBe(4);
  });

  it('says nothing to the server about a habit already carried along and unchanged', () => {
    const plan: HabitMergePlan = [{ kind: 'brought-along', habitId: 7, habit: pick() }];

    const ops = planHabitMerge(plan, [habit({ is_carryover: true, sort_order: 0 })]);

    expect(ops.updates).toEqual([]);
  });
});

describe('re-rating a habit', () => {
  it('brings a carryover habit back onto the program lap', () => {
    // The fork has to run both ways. The two destinations are one radio pair,
    // same component and same weight, and Re-rate promises a place in the new
    // energy order -- so a habit that stays on the carryover lap after the user
    // picked Re-rate was offered a choice that does nothing.
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 7, habit: pick({ energy_cost: 9 }) },
    ];

    const ops = planHabitMerge(plan, [habit({ is_carryover: true })]);

    expect(rowFor(ops, 7)?.is_carryover).toBe(false);
    expect(rowFor(ops, 7)?.energy_cost).toBe(9);
  });

  it('tells the server the lap changed', () => {
    const plan: HabitMergePlan = [{ kind: 're-rated', habitId: 7, habit: pick() }];

    const ops = planHabitMerge(plan, [habit({ is_carryover: true, sort_order: 0 })]);

    expect(ops.updates).toHaveLength(1);
    expect(toApiPayload(ops.updates[0]!)).toEqual(expect.objectContaining({ is_carryover: false }));
  });

  it('still keeps the beginning of a habit the user has already lived', () => {
    // Lap membership and the date are separable, and only the date resets a
    // streak. Moving the lap is what the user asked for; moving the beginning
    // is not.
    const plan: HabitMergePlan = [
      {
        kind: 're-rated',
        habitId: 7,
        habit: pick({ stage: 'Purple', start_date: new Date('2026-09-01') }),
      },
    ];

    const ops = planHabitMerge(plan, [habit({ is_carryover: true, streak: 4 })]);

    expect(rowFor(ops, 7)?.start_date).toEqual(new Date('2025-01-01'));
    expect(rowFor(ops, 7)?.stage).toBe('Beige');
  });

  it('says nothing to the server about an ordinary habit whose rating did not move', () => {
    const plan: HabitMergePlan = [{ kind: 're-rated', habitId: 7, habit: pick() }];

    const ops = planHabitMerge(plan, [habit({ sort_order: 0 })]);

    expect(ops.updates).toEqual([]);
  });
});

describe('a habit that changes lap gets a place in the lap it enters', () => {
  it('does not carry its program position onto the carryover lap', () => {
    // sort_order restarts at zero in each partition, so a program slot carried
    // across collides with whatever carryover row already holds that number.
    const plan: HabitMergePlan = [{ kind: 'brought-along', habitId: 7, habit: pick() }];
    const existing = [
      habit({ id: 7, sort_order: 0, is_carryover: false }),
      habit({ id: 8, name: 'Morning pages', sort_order: 0, is_carryover: true }),
    ];

    const ops = planHabitMerge(plan, existing);

    // Named rather than de-duplicated: a set of slots is also unique when one
    // of them is `null`, so a uniqueness assertion alone is satisfied by
    // wiping the wrong row's position instead of numbering the new arrival.
    // The arrival is the more recent habit, so it takes the nearest slot (-1)
    // and the row that was already carryover moves one further back.
    const byId = new Map(ops.nextStore.map((row) => [row.id, row]));
    expect(byId.get(7)?.sort_order).toBe(0);
    expect(byId.get(8)?.sort_order).toBe(1);
  });
});

describe('a second scaffolding pass that brings the whole program lap along', () => {
  const OLD_CARRYOVER_IDS = [1, 2, 3];
  const PROGRAM_IDS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

  // The store as `saveHabitOrder` leaves it: one global numbering straight
  // down the mixed list, carryover -1..-3 first, then program habits 1..10.
  const existing = [
    ...OLD_CARRYOVER_IDS.map((id, i) =>
      habit({ id, name: `Old ${id}`, sort_order: i, is_carryover: true }),
    ),
    ...PROGRAM_IDS.map((id, i) =>
      habit({ id, name: `Program ${id}`, sort_order: OLD_CARRYOVER_IDS.length + i }),
    ),
  ];
  const plan: HabitMergePlan = existing.map((row) => ({
    kind: 'brought-along',
    habitId: row.id,
    habit: pick({ id: `existing-${row.id}`, name: row.name }),
  }));

  const carryoverIdsInOrder = (rows: readonly Habit[]): number[] =>
    rows.filter((row) => row.is_carryover === true).map((row) => row.id);

  it('seats the former program lap on -1..-10, most recent habit nearest', () => {
    const ops = planHabitMerge(plan, existing);

    // Display slot is the row's index among carryover rows: index 0 is -1.
    // Program habit 10 (id 13) is the most recent, so it becomes -1; program
    // habit 1 (id 4) is the oldest of that lap, so it becomes -10.
    expect(carryoverIdsInOrder(ops.nextStore).slice(0, PROGRAM_IDS.length)).toEqual(
      [...PROGRAM_IDS].reverse(),
    );
  });

  it('pushes the habits that were already -1..-3 back to -11..-13', () => {
    const ops = planHabitMerge(plan, existing);

    expect(carryoverIdsInOrder(ops.nextStore).slice(PROGRAM_IDS.length)).toEqual(OLD_CARRYOVER_IDS);
  });

  it('persists that order, so a reload sorted by sort_order shows the same thing', () => {
    const ops = planHabitMerge(plan, existing);

    const reloaded = [...ops.nextStore].sort((a, b) => (a.sort_order ?? -1) - (b.sort_order ?? -1));
    expect(reloaded.map((row) => row.id)).toEqual([
      ...[...PROGRAM_IDS].reverse(),
      ...OLD_CARRYOVER_IDS,
    ]);
    // The pushed-back rows only moved by position, and that still has to be sent.
    expect(ops.updates.map((row) => row.id).sort((a, b) => a - b)).toEqual([
      ...OLD_CARRYOVER_IDS,
      ...PROGRAM_IDS,
    ]);
  });

  it('leaves the carryover lap alone when nothing entered it', () => {
    const settled = existing.slice(0, OLD_CARRYOVER_IDS.length);

    const ops = planHabitMerge(
      settled.map((row) => ({ kind: 'retained', habitId: row.id })),
      settled,
    );

    expect(ops.nextStore).toEqual(settled);
    expect(ops.updates).toEqual([]);
  });
});

/**
 * #3768: the modal lays each pick from its index in the pool, and a pending
 * pass that moves re-cascades every waiting habit from its stored slot. The two
 * have to be one number, or the first habit of the pass lands weeks late.
 */
describe('a pass that lays program habits stores the slot each was laid from (#3768)', () => {
  const PASS_DAY = '2026-12-01';
  const LATER_DAY = '2026-12-10';
  const ZONE = 'UTC';
  const instant = (day: string): Date => dayKeyToInstant(day, ZONE);
  const laidPick = (index: number, over: Partial<OnboardingHabit>): OnboardingHabit =>
    pick({ start_date: calculateHabitStartDate(instant(PASS_DAY), index), ...over });
  const waiting = (over: Partial<Habit>): Habit =>
    habit({ streak: 0, completions: [], revealed: false, ...over });
  /** The list as the next ``GET /habits`` returns it. */
  const reloaded = (rows: readonly Habit[]): Habit[] =>
    [...rows].sort((a, b) => (a.sort_order ?? -1) - (b.sort_order ?? -1) || a.id - b.id);
  const slotsByName = (rows: readonly Habit[]) =>
    reloaded(rows).map((row) => [row.name, row.sort_order]);
  const startOf = (rows: readonly Habit[], name: string): string =>
    dayKeyInTZ(rows.find((row) => row.name === name)!.start_date, ZONE);

  it('puts a habit laid on the pass day at slot 0, ahead of a row the pass left alone', () => {
    const plan: HabitMergePlan = [
      { kind: 'new', habit: laidPick(0, { id: 'new', name: 'Walk' }) },
      { kind: 'retained', habitId: 7 },
    ];

    const ops = planHabitMerge(plan, [habit({ sort_order: 0 })]);

    expect(slotsByName(ops.nextStore)).toEqual([
      ['Walk', 0],
      [MEDITATE, 1],
    ]);
    expect(ops.updates.map((row) => [row.id, row.sort_order])).toEqual([[7, 1]]);
    const moved = recalculatePassRows(reloaded(ops.nextStore), LATER_DAY, ZONE);
    expect(startOf(moved, 'Walk')).toBe(LATER_DAY);
  });

  it('stores the order the picks were laid in, not the order they sat in before', () => {
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 2, habit: laidPick(0, { name: 'Bravo' }) },
      { kind: 'new', habit: laidPick(1, { id: 'new', name: 'Walk' }) },
      { kind: 're-rated', habitId: 1, habit: laidPick(2, { name: 'Alpha' }) },
    ];

    const ops = planHabitMerge(plan, [
      waiting({ id: 1, name: 'Alpha', sort_order: 0 }),
      waiting({ id: 2, name: 'Bravo', sort_order: 1 }),
    ]);

    expect(slotsByName(ops.nextStore)).toEqual([
      ['Bravo', 0],
      ['Walk', 1],
      ['Alpha', 2],
    ]);
    // The pass has not moved, so re-cascading it from its own day changes nothing.
    const rows = reloaded(ops.nextStore);
    expect(recalculatePassRows(rows, PASS_DAY, ZONE)).toEqual(rows);
  });

  it('counts a habit that keeps its own beginning in the slot it took in the pool', () => {
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 7, habit: pick({ keepsOwnBeginning: true }) },
      { kind: 'new', habit: laidPick(1, { id: 'new', name: 'Walk' }) },
    ];

    const ops = planHabitMerge(plan, [habit({ sort_order: 4 })]);

    expect(slotsByName(ops.nextStore)).toEqual([
      [MEDITATE, 0],
      ['Walk', 1],
    ]);
  });

  it('keeps the order of the rows it left alone, and moves only those in the way', () => {
    const plan: HabitMergePlan = [
      { kind: 'new', habit: laidPick(0, { id: 'new', name: 'Walk' }) },
      { kind: 'retained', habitId: 1 },
      { kind: 'retained', habitId: 2 },
      { kind: 'retained', habitId: 3 },
    ];

    const ops = planHabitMerge(plan, [
      habit({ id: 1, name: 'Alpha', sort_order: null }),
      habit({ id: 2, name: 'Bravo', sort_order: 0 }),
      habit({ id: 3, name: 'Charlie', sort_order: 9 }),
    ]);

    expect(slotsByName(ops.nextStore)).toEqual([
      ['Walk', 0],
      ['Alpha', 1],
      ['Bravo', 2],
      ['Charlie', 9],
    ]);
    expect(ops.updates.map((row) => row.id)).toEqual([1, 2]);
  });

  it('leaves the carryover lap out of it', () => {
    const plan: HabitMergePlan = [
      { kind: 'new', habit: laidPick(0, { id: 'new', name: 'Walk' }) },
      { kind: 'retained', habitId: 8 },
    ];

    const ops = planHabitMerge(plan, [
      habit({ id: 8, name: 'Morning pages', sort_order: 0, is_carryover: true }),
    ]);

    expect(rowFor(ops, 8)?.sort_order).toBe(0);
    expect(ops.updates).toEqual([]);
  });

  it('leaves a hand-made order alone when every pick has already begun', () => {
    const existing = [
      habit({ id: 1, name: 'Alpha', sort_order: 0 }),
      habit({ id: 2, name: 'Bravo', sort_order: 1 }),
    ];
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 2, habit: pick({ name: 'Bravo', keepsOwnBeginning: true }) },
      { kind: 're-rated', habitId: 1, habit: pick({ name: 'Alpha', keepsOwnBeginning: true }) },
    ];

    expect(planHabitMerge(plan, existing).updates).toEqual([]);
  });
});

describe('the lock a re-rated habit is saved with (#3768)', () => {
  const rerate = (original: Habit): Habit | undefined =>
    rowFor(
      planHabitMerge(
        [{ kind: 're-rated', habitId: 7, habit: pick({ energy_cost: 9 }) }],
        [original],
      ),
      7,
    );

  it('locks a habit that was unlocked but never begun, so it moves with its pass', () => {
    const row = rerate(habit({ streak: 0, completions: [], revealed: true }));

    expect(row?.revealed).toBe(false);
    expect(isRecalculated(row!)).toBe(true);
  });

  it('asks for a relaid habit to be offered again even when nothing else changed (#4079)', () => {
    const waiting = habit({ streak: 0, completions: [], revealed: false, sort_order: 0 });
    const ops = planHabitMerge([{ kind: 're-rated', habitId: 7, habit: pick() }], [waiting]);

    expect(ops.updates.map((row) => row.id)).toEqual([7]);
    expect([...ops.offeredAgain]).toEqual([7]);
  });

  it.each<['re-rated' | 'brought-along', Partial<Habit>]>([
    ['re-rated', { streak: 4 }],
    ['brought-along', { streak: 0 }],
  ])('does not offer a %s habit that was not relaid again (#4079)', (kind, over) => {
    const ops = planHabitMerge(
      [{ kind, habitId: 7, habit: pick({ energy_cost: 9 }) }],
      [habit(over)],
    );

    expect(ops.updates).toHaveLength(1);
    expect([...ops.offeredAgain]).toEqual([]);
  });

  it.each([
    ['a check-in', { streak: 0, completions: [{ timestamp: new Date(), completed_units: 1 }] }],
    ['a streak with nothing logged', { streak: 4, completions: [] }],
  ])('keeps a habit begun by %s unlocked', (_how, begun) => {
    expect(rerate(habit({ ...begun, revealed: true }))?.revealed).toBe(true);
  });

  it('keeps a habit brought along unlocked, begun or not', () => {
    const ops = planHabitMerge(
      [{ kind: 'brought-along', habitId: 7, habit: pick() }],
      [habit({ streak: 0, completions: [], revealed: true })],
    );

    expect(rowFor(ops, 7)?.revealed).toBe(true);
  });
});

describe('a store onboarded before slots existed', () => {
  it('gives a slot only to the rows this pass named, on a store that holds none', () => {
    // The legacy population: every row NULL, because these habits were created
    // before `sort_order` was stamped client-side. A pass that re-rates two of
    // them must number those two and leave the rest exactly as it found them --
    // silently numbering an unmentioned row would reshuffle a list the user
    // never asked to reorder.
    const existing = [
      habit({ id: 1, name: 'Alpha', sort_order: null }),
      habit({ id: 2, name: 'Bravo', sort_order: null }),
      habit({ id: 3, name: 'Charlie', sort_order: null }),
      habit({ id: 4, name: 'Delta', sort_order: null }),
      habit({ id: 5, name: 'Echo', sort_order: null }),
    ];
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 4, habit: pick({ name: 'Delta', energy_cost: 9 }) },
      { kind: 're-rated', habitId: 5, habit: pick({ name: 'Echo', energy_cost: 9 }) },
      { kind: 'retained', habitId: 1 },
      { kind: 'retained', habitId: 2 },
      { kind: 'retained', habitId: 3 },
    ];

    const ops = planHabitMerge(plan, existing);

    expect(ops.updates.map((u) => [u.id, u.sort_order])).toEqual([
      [4, 0],
      [5, 1],
    ]);
    expect(ops.creates).toEqual([]);
    expect(ops.nextStore.filter((h) => [1, 2, 3].includes(h.id)).map((h) => h.sort_order)).toEqual([
      null,
      null,
      null,
    ]);
  });
});

describe('an unmentioned demo tile', () => {
  it('drops an unmentioned demo tile from the next store', () => {
    // A demo tile is scaffolding, not a habit the user built. The rule that
    // keeps an unmentioned row alive exists so a forgetful plan cannot delete
    // real work; it must not also resurrect the placeholder the user has
    // already moved past.
    const existing = [
      habit({ id: 1, name: 'Alpha', sort_order: 0 }),
      habit({ id: -99, name: 'Demo tile', sort_order: 1, isDemoSeed: true }),
    ];
    const plan: HabitMergePlan = [
      { kind: 're-rated', habitId: 1, habit: pick({ name: 'Alpha', energy_cost: 9 }) },
    ];

    const ops = planHabitMerge(plan, existing);

    expect(ops.nextStore.map((h) => h.id)).toEqual([1]);
  });
});
