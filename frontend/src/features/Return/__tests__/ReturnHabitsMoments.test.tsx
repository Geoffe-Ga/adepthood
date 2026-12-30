/* eslint-env jest */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import type * as ReactNative from 'react-native';

import { RETURN_RESCORE_SAVE_ERROR } from '../returnCopy';
import ReturnHabitsMoments from '../ReturnHabitsMoments';

import type { HabitTriageAnswer, ReturnArc } from '@/api';
import type { Habit } from '@/features/Habits/Habits.types';

const mockAnswerTriage = jest.fn<(_answer: HabitTriageAnswer) => Promise<boolean>>();
const mockDeferTriage = jest.fn<() => Promise<void>>();
const mockSettleRescore = jest.fn<(_ids: number[]) => Promise<void>>();
let mockHookOptions: { refreshKey?: number } | undefined;
let mockMetta: {
  arc: ReturnArc | null;
  triageVisible: boolean;
  triageDeferred: boolean;
  triagePending: boolean;
  triageError: string | null;
  rescoreHabitIds: number[];
};
jest.mock('../useMettaReturn', () => ({
  useMettaReturn: (options: { refreshKey?: number }) => {
    mockHookOptions = options;
    return {
      ...mockMetta,
      answerTriage: mockAnswerTriage,
      deferTriage: mockDeferTriage,
      settleRescore: mockSettleRescore,
    };
  },
}));
// The card reads the habit list itself; its own suite covers that.
jest.mock('../HabitTriageCard', () => {
  const { TouchableOpacity, View } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    __esModule: true,
    default: (props: { onAnswer: (_a: HabitTriageAnswer) => void; onDefer: () => void }) => (
      <View testID="return-triage-card">
        <TouchableOpacity
          testID="return-triage-done"
          onPress={() => props.onAnswer({ lock: [], letGo: [2], rescore: [] })}
        />
        <TouchableOpacity testID="return-triage-defer" onPress={props.onDefer} />
      </View>
    ),
  };
});

const RUNNING: ReturnArc = {
  started_at: '2026-12-01T00:00:00Z',
  paused: false,
  week: 1,
  focus: 'self',
  complete: false,
};

function habit(id: number, name: string): Habit {
  return {
    id,
    stage: '1',
    name,
    icon: '📓',
    streak: 0,
    energy_cost: 2,
    energy_return: 5,
    start_date: new Date('2026-01-01T00:00:00Z'),
    goals: [],
  } as Habit;
}

const HABITS = [habit(4, 'Morning pages'), habit(5, 'Evening walk')];

function renderMoments(props: Partial<React.ComponentProps<typeof ReturnHabitsMoments>> = {}) {
  const onUpdateHabit = jest.fn<(_h: Habit) => void>();
  const onOpenReorder = jest.fn();
  const onHabitsChanged = jest.fn();
  const view = render(
    <ReturnHabitsMoments
      habits={HABITS}
      onUpdateHabit={onUpdateHabit}
      onOpenReorder={onOpenReorder}
      onHabitsChanged={onHabitsChanged}
      {...props}
    />,
  );
  return { ...view, onUpdateHabit, onOpenReorder, onHabitsChanged };
}

beforeEach(() => {
  mockAnswerTriage.mockReset().mockResolvedValue(true);
  mockDeferTriage.mockReset().mockResolvedValue(undefined);
  mockSettleRescore.mockReset().mockResolvedValue(undefined);
  mockMetta = {
    arc: null,
    triageVisible: false,
    triageDeferred: false,
    triagePending: false,
    triageError: null,
    rescoreHabitIds: [],
  };
});

describe('ReturnHabitsMoments — triage on the Habits screen (#3953)', () => {
  it('shows nothing outside the Return with nothing to weigh', () => {
    const { queryByTestId } = renderMoments();
    expect(queryByTestId('return-triage-card')).toBeNull();
    expect(queryByTestId('return-habits-triage-notice')).toBeNull();
    expect(queryByTestId('return-habits-rescore-notice')).toBeNull();
  });

  it('opens the triage while the server asks it', () => {
    mockMetta = { ...mockMetta, arc: { ...RUNNING, triage: 'pending' }, triageVisible: true };
    const { getByTestId } = renderMoments();
    expect(getByTestId('return-triage-card')).toBeTruthy();
  });

  it('an answer that saves re-reads the habits, which lock and let go changed', async () => {
    mockMetta = { ...mockMetta, arc: { ...RUNNING, triage: 'pending' }, triageVisible: true };
    const { getByTestId, onHabitsChanged } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-triage-done')));
    expect(mockAnswerTriage).toHaveBeenCalledWith({ lock: [], letGo: [2], rescore: [] });
    expect(onHabitsChanged).toHaveBeenCalledTimes(1);
  });

  it('an answer that did not save leaves the habits alone', async () => {
    mockAnswerTriage.mockResolvedValue(false);
    mockMetta = { ...mockMetta, arc: { ...RUNNING, triage: 'pending' }, triageVisible: true };
    const { getByTestId, onHabitsChanged } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-triage-done')));
    expect(onHabitsChanged).not.toHaveBeenCalled();
  });

  it('not now defers the asked triage', async () => {
    mockMetta = { ...mockMetta, arc: { ...RUNNING, triage: 'pending' }, triageVisible: true };
    const { getByTestId } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-triage-defer')));
    expect(mockDeferTriage).toHaveBeenCalledTimes(1);
  });

  it('once set aside it waits as a quiet notice that reopens it on request', async () => {
    mockMetta = { ...mockMetta, arc: { ...RUNNING, triage: 'deferred' }, triageDeferred: true };
    const { getByTestId, queryByTestId } = renderMoments();
    expect(queryByTestId('return-triage-card')).toBeNull();
    fireEvent.press(getByTestId('return-habits-triage-open'));
    expect(getByTestId('return-triage-card')).toBeTruthy();
    await act(async () => fireEvent.press(getByTestId('return-triage-defer')));
    expect(queryByTestId('return-triage-card')).toBeNull();
    expect(mockDeferTriage).not.toHaveBeenCalled();
  });

  it('re-reads the Return state each time the screen regains focus', () => {
    let listener: () => void = () => undefined;
    const addFocusListener = jest.fn((next: () => void) => {
      listener = next;
      return () => undefined;
    });
    renderMoments({ addFocusListener });
    const before = mockHookOptions?.refreshKey ?? 0;
    act(() => listener());
    expect(mockHookOptions?.refreshKey).toBe(before + 1);
  });
});

describe('ReturnHabitsMoments — re-weigh on resume (#3953)', () => {
  it('waits while the Return is still running', () => {
    mockMetta = { ...mockMetta, arc: RUNNING, rescoreHabitIds: [4] };
    const { queryByTestId } = renderMoments();
    expect(queryByTestId('return-habits-rescore-notice')).toBeNull();
    expect(queryByTestId('return-rescore-save')).toBeNull();
  });

  it('opens the re-weigh once the Return has ended, for just the marked habits', () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4] };
    const { getByTestId, queryByTestId } = renderMoments();
    expect(getByTestId('return-rescore-habit-4')).toBeTruthy();
    expect(queryByTestId('return-rescore-habit-5')).toBeNull();
  });

  it('also opens on a finished arc not yet relaunched', () => {
    mockMetta = { ...mockMetta, arc: { ...RUNNING, complete: true }, rescoreHabitIds: [4] };
    const { getByTestId } = renderMoments();
    expect(getByTestId('return-rescore-habit-4')).toBeTruthy();
  });

  it('saves changed energy through the habit update, then settles the marks', async () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4] };
    const { getByTestId, onUpdateHabit, onOpenReorder } = renderMoments();
    fireEvent.changeText(getByTestId('return-rescore-4-cost'), '-1');
    await act(async () => fireEvent.press(getByTestId('return-rescore-save')));
    expect(onUpdateHabit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 4, energy_cost: -1, energy_return: 5 }),
    );
    expect(mockSettleRescore).toHaveBeenCalledWith([4]);
    expect(onOpenReorder).not.toHaveBeenCalled();
  });

  it('an unchanged habit is settled without an update', async () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4] };
    const { getByTestId, onUpdateHabit } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-rescore-save')));
    expect(onUpdateHabit).not.toHaveBeenCalled();
    expect(mockSettleRescore).toHaveBeenCalledWith([4]);
  });

  it('save and re-order opens the habit re-order after settling', async () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4] };
    const { getByTestId, onOpenReorder } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-rescore-reorder')));
    expect(onOpenReorder).toHaveBeenCalledTimes(1);
  });

  it('a failed settle keeps the sheet open and says nothing changed', async () => {
    mockSettleRescore.mockRejectedValue(new Error('offline'));
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4] };
    const { getByTestId, getByText, onOpenReorder } = renderMoments();
    await act(async () => fireEvent.press(getByTestId('return-rescore-reorder')));
    await waitFor(() => expect(getByText(RETURN_RESCORE_SAVE_ERROR)).toBeTruthy());
    expect(onOpenReorder).not.toHaveBeenCalled();
  });

  it('not now closes it to a quiet notice that reopens it, and never reopens by itself', async () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [4, 5] };
    const view = renderMoments();
    await act(async () => fireEvent.press(view.getByTestId('return-rescore-defer')));
    expect(view.queryByTestId('return-rescore-save')).toBeNull();
    expect(view.getByTestId('return-habits-rescore-notice')).toBeTruthy();
    view.rerender(
      <ReturnHabitsMoments
        habits={[...HABITS]}
        onUpdateHabit={jest.fn()}
        onOpenReorder={jest.fn()}
        onHabitsChanged={jest.fn()}
      />,
    );
    expect(view.queryByTestId('return-rescore-save')).toBeNull();
    fireEvent.press(view.getByTestId('return-habits-rescore-open'));
    expect(view.getByTestId('return-rescore-save')).toBeTruthy();
  });

  it('a mark for a habit no longer on the list is not offered', () => {
    mockMetta = { ...mockMetta, arc: null, rescoreHabitIds: [99] };
    const { queryByTestId } = renderMoments();
    expect(queryByTestId('return-habits-rescore-notice')).toBeNull();
    expect(queryByTestId('return-rescore-save')).toBeNull();
  });
});
