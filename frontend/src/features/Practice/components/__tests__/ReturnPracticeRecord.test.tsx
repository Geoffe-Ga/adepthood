/* eslint-env jest */
// A Return sit logs to the habit linked to the practice it stands in for
// (#4158), and only the day's first noted sit does.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

let mockToken: string | undefined;
const mockLinkHabit = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock('@/api', () => ({
  captureSessionToken: () => mockToken,
  userPractices: { linkHabit: (...args: unknown[]) => mockLinkHabit(...args) },
}));

import type { PracticeHabitBindings, PracticeHabitOption } from '../PracticeHabitSessionProvider';
import ReturnPracticeRecord, { useNotedSit } from '../ReturnPracticeRecord';

import type { PracticeItem, ReturnArc, UserPractice } from '@/api';
import type { Habit } from '@/features/Habits/Habits.types';
import type { LogUnitContext } from '@/features/Habits/services/habitManager';
import type { useActivePractice } from '@/features/Practice/hooks/useActivePractice';
import type { TimerHabitLogService } from '@/features/Practice/practiceHabitLogging';
import type { OnSitComplete } from '@/features/Return/useMettaSit';
import { setActiveUser } from '@/storage/userScope';

const OWNER = 1;
const HABIT_ID = 25;
const START = '2026-12-24T15:00:00.000Z';
const END = '2026-12-24T15:20:00.000Z';
const ARC: ReturnArc = {
  started_at: '2026-12-10T00:00:00Z',
  paused: false,
  week: 2,
  focus: 'benefactor',
  complete: false,
  last_sat_on: '2026-12-23',
};

const HABIT = {
  id: HABIT_ID,
  name: 'Morning sit',
  icon: '🧘',
  revealed: true,
  goals: [{ id: 30, tier: 'clear', target: 1, target_unit: 'sessions' }],
} as unknown as Habit;

function bindings(options: PracticeHabitOption[] = [{ habit: HABIT, unit: 'sessions' }]) {
  const manager = {
    prepareLogUnit: jest.fn(
      () => ({ habitId: HABIT_ID, amount: 1, serverGoalId: 30 }) as LogUnitContext,
    ),
    reserveLogUnitContext: jest.fn(),
    discardLogUnitContext: jest.fn(),
    reconcileReservedLogUnitContext: jest.fn(),
    commitLogUnitContext: jest.fn<TimerHabitLogService['commitLogUnitContext']>(() =>
      Promise.resolve({ streak: 1, milestones: [], reason_code: 'completed', day_units: 1 }),
    ),
  };
  const bound: PracticeHabitBindings = {
    options,
    currentOptions: () => options,
    refresh: () => Promise.resolve(true),
    manager,
    onNewHabit: jest.fn(),
  };
  return { bound, manager };
}

function activePractice(habitId: number | null): ReturnType<typeof useActivePractice> {
  return {
    practice: { id: 3, name: 'Breath counting' } as PracticeItem,
    activeUserPractice: {
      id: 10,
      practice_id: 3,
      stage_number: 5,
      start_date: '2026-12-01',
      end_date: null,
      habit_id: habitId,
    } as UserPractice,
    effectiveName: 'Breath counting',
    updateActivePractice: jest.fn(),
  } as unknown as ReturnType<typeof useActivePractice>;
}

const NO_PRACTICE = {
  practice: null,
  activeUserPractice: null,
  effectiveName: null,
} as unknown as ReturnType<typeof useActivePractice>;

interface HarnessProps {
  active: ReturnType<typeof useActivePractice>;
  bound: PracticeHabitBindings;
  record?: OnSitComplete;
  arc?: ReturnArc;
  timezone?: string;
  sitting?: boolean;
}

let finish: OnSitComplete;
const refreshWeek = jest.fn(() => Promise.resolve());

function Harness({
  active,
  bound,
  record = () => Promise.resolve(),
  arc = ARC,
  timezone = 'UTC',
  sitting = false,
}: HarnessProps): React.JSX.Element {
  const sit = useNotedSit({ arc, timezone, record, refreshWeek });
  finish = sit.onSitComplete;
  return (
    <ReturnPracticeRecord
      active={active}
      timezone={timezone}
      weekCount={3}
      sit={sit}
      sitting={sitting}
      bindings={bound}
    />
  );
}

const sitThrough = () => act(async () => finish(START, END));

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(OWNER);
  const claims = Buffer.from(JSON.stringify({ sub: String(OWNER), exp: 4102444800 }));
  mockToken = `eyJhbGciOiJIUzI1NiJ9.${claims.toString('base64url')}.signature`;
});

afterEach(() => {
  cleanup();
  mockToken = undefined;
  setActiveUser(null);
});

describe('ReturnPracticeRecord', () => {
  it('logs one session to the linked habit when a sit is noted', async () => {
    const { bound, manager } = bindings();
    const view = render(<Harness active={activePractice(HABIT_ID)} bound={bound} />);
    expect(view.getByTestId('practice-linked-habit')).toHaveTextContent('Linked to Morning sit');

    await sitThrough();

    await waitFor(() => expect(view.getByText('Logged a session to Morning sit')).toBeTruthy());
    expect(manager.prepareLogUnit).toHaveBeenCalledWith(HABIT_ID, 1, 'UTC', new Date(END));
    expect(manager.commitLogUnitContext).toHaveBeenCalledTimes(1);
    expect(refreshWeek).toHaveBeenCalledTimes(1);
  });

  it('logs nothing more for a second sit on a day the arc already holds', async () => {
    const { bound, manager } = bindings();
    const arc = { ...ARC, last_sat_on: '2026-12-24' };
    render(<Harness active={activePractice(HABIT_ID)} bound={bound} arc={arc} />);
    await sitThrough();
    expect(manager.commitLogUnitContext).not.toHaveBeenCalled();
  });

  it("reads the day in the person's own time zone", async () => {
    const { bound, manager } = bindings();
    // 15:20 UTC on the 24th is already the 25th in Kiritimati, a day not yet sat.
    const arc = { ...ARC, last_sat_on: '2026-12-24' };
    render(
      <Harness
        active={activePractice(HABIT_ID)}
        bound={bound}
        arc={arc}
        timezone="Pacific/Kiritimati"
      />,
    );
    await sitThrough();
    await waitFor(() => expect(manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
  });

  it('logs a sit whose note failed only once a retry lands', async () => {
    const { bound, manager } = bindings();
    const record = jest
      .fn<OnSitComplete>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    render(<Harness active={activePractice(HABIT_ID)} bound={bound} record={record} />);
    await act(async () => {
      await expect(finish(START, END)).rejects.toThrow('offline');
    });
    expect(manager.commitLogUnitContext).not.toHaveBeenCalled();
    await sitThrough();
    await waitFor(() => expect(manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
  });

  it('holds a sit until the practice it stands in for has been read, then logs it once', async () => {
    const { bound, manager } = bindings();
    const view = render(<Harness active={NO_PRACTICE} bound={bound} />);
    await sitThrough();
    expect(manager.commitLogUnitContext).not.toHaveBeenCalled();

    view.rerender(<Harness active={activePractice(HABIT_ID)} bound={bound} />);
    await waitFor(() => expect(manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
    view.rerender(<Harness active={NO_PRACTICE} bound={bound} />);
    view.rerender(<Harness active={activePractice(HABIT_ID)} bound={bound} />);
    await act(async () => {});
    expect(manager.commitLogUnitContext).toHaveBeenCalledTimes(1);
  });

  it('offers a link when there is none, and saves the habit chosen', async () => {
    const { bound, manager } = bindings();
    mockLinkHabit.mockResolvedValue(activePractice(HABIT_ID).activeUserPractice);
    const active = activePractice(null);
    const view = render(<Harness active={active} bound={bound} />);
    await sitThrough();
    expect(manager.commitLogUnitContext).not.toHaveBeenCalled();

    fireEvent.press(view.getByTestId('practice-habit-link'));
    await act(async () => {
      fireEvent.press(view.getByTestId(`practice-habit-choose-${String(HABIT_ID)}`));
    });
    expect(mockLinkHabit).toHaveBeenCalledWith(10, HABIT_ID, mockToken);
    expect(active.updateActivePractice).toHaveBeenCalledTimes(1);
  });

  it('keeps only the week on show while a sit holds the screen', () => {
    const { bound } = bindings();
    const view = render(<Harness active={activePractice(HABIT_ID)} bound={bound} sitting />);
    expect(view.queryByTestId('practice-habit-controls')).toBeNull();
    expect(view.getByTestId('week-count-text')).toHaveTextContent('3 of 4');
  });
});
