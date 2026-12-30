/* eslint-env jest */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const mockListAll = jest.fn() as jest.MockedFunction<() => Promise<ApiHabitWithGoals[]>>;
jest.mock('@/api', () => ({
  habits: {
    listAll: (...args: unknown[]) =>
      (mockListAll as unknown as (...x: unknown[]) => unknown)(...args),
  },
}));

import HabitTriageCard from '../HabitTriageCard';
import {
  RETURN_TRIAGE_EMPTY,
  RETURN_TRIAGE_LOAD_ERROR,
  RETURN_TRIAGE_SAVE_ERROR,
  buildReturnTriageChoiceA11y,
} from '../returnCopy';

import type { ApiHabitWithGoals } from '@/api';

function habit(overrides: Partial<ApiHabitWithGoals> = {}): ApiHabitWithGoals {
  return {
    id: 1,
    name: 'Morning pages',
    icon: '📓',
    start_date: '2026-01-01',
    energy_cost: 1,
    energy_return: 2,
    milestone_notifications: false,
    stage: 'aptitude',
    streak: 3,
    revealed: true,
    goals: [],
    ...overrides,
  };
}

const THREE = [
  habit({ id: 1, name: 'Morning pages' }),
  habit({ id: 2, name: 'Cold showers' }),
  habit({ id: 3, name: 'Evening walk' }),
];

function renderCard(props: Partial<React.ComponentProps<typeof HabitTriageCard>> = {}) {
  const onAnswer = jest.fn();
  const onDefer = jest.fn();
  const view = render(
    <HabitTriageCard
      pending={false}
      error={null}
      onAnswer={onAnswer}
      onDefer={onDefer}
      {...props}
    />,
  );
  return { ...view, onAnswer, onDefer };
}

beforeEach(() => {
  mockListAll.mockReset();
});

describe('HabitTriageCard (#3953)', () => {
  it('shows a loading state before the habit list resolves', () => {
    mockListAll.mockReturnValue(new Promise(() => {}));
    const { getByTestId } = renderCard();
    expect(getByTestId('return-triage-loading')).toBeTruthy();
  });

  it('lists only unlocked habits, each with Keep chosen by default', async () => {
    mockListAll.mockResolvedValue([
      habit({ id: 1, revealed: true }),
      habit({ id: 2, name: 'Locked', revealed: false }),
    ]);
    const { getByTestId, queryByTestId } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-habit-1')).toBeTruthy());
    expect(queryByTestId('return-triage-habit-2')).toBeNull();
    expect(getByTestId('return-triage-1-keep').props.accessibilityState).toEqual({
      selected: true,
    });
    for (const choice of ['lock', 'letGo', 'rescore']) {
      expect(getByTestId(`return-triage-1-${choice}`).props.accessibilityState).toEqual({
        selected: false,
      });
    }
  });

  it('names the habit and what the choice does in each choice label', async () => {
    mockListAll.mockResolvedValue([habit({ id: 1, name: 'Morning pages' })]);
    const { getByTestId } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-1-letGo')).toBeTruthy());
    expect(getByTestId('return-triage-1-letGo').props.accessibilityLabel).toBe(
      buildReturnTriageChoiceA11y('Morning pages', 'letGo'),
    );
  });

  it('Done answers with each habit in the bucket chosen for it', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, onAnswer } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-habit-3')).toBeTruthy());

    fireEvent.press(getByTestId('return-triage-1-lock'));
    fireEvent.press(getByTestId('return-triage-2-letGo'));
    fireEvent.press(getByTestId('return-triage-3-rescore'));
    fireEvent.press(getByTestId('return-triage-done'));

    expect(onAnswer).toHaveBeenCalledWith({ lock: [1], letGo: [2], rescore: [3] });
  });

  it('a choice changed back to Keep leaves every bucket', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, onAnswer } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-habit-1')).toBeTruthy());

    fireEvent.press(getByTestId('return-triage-1-letGo'));
    fireEvent.press(getByTestId('return-triage-1-keep'));
    fireEvent.press(getByTestId('return-triage-done'));

    expect(onAnswer).toHaveBeenCalledWith({ lock: [], letGo: [], rescore: [] });
  });

  it('Done with every habit kept is a whole answer', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, onAnswer } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-done')).toBeTruthy());
    expect(getByTestId('return-triage-done').props.accessibilityState).toEqual({
      disabled: false,
    });
    fireEvent.press(getByTestId('return-triage-done'));
    expect(onAnswer).toHaveBeenCalledWith({ lock: [], letGo: [], rescore: [] });
  });

  it('Not now defers and answers nothing', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, onAnswer, onDefer } = renderCard();
    await waitFor(() => expect(getByTestId('return-triage-defer')).toBeTruthy());
    fireEvent.press(getByTestId('return-triage-defer'));
    expect(onDefer).toHaveBeenCalledTimes(1);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('while an answer is saving, Done is disabled so it cannot be sent twice', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, onAnswer } = renderCard({ pending: true });
    await waitFor(() => expect(getByTestId('return-triage-done')).toBeTruthy());
    fireEvent.press(getByTestId('return-triage-done'));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(getByTestId('return-triage-done').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('shows a save error as an alert and keeps the choices', async () => {
    mockListAll.mockResolvedValue(THREE);
    const { getByTestId, getByText } = renderCard({ error: RETURN_TRIAGE_SAVE_ERROR });
    await waitFor(() => expect(getByTestId('return-triage-habit-1')).toBeTruthy());
    expect(getByText(RETURN_TRIAGE_SAVE_ERROR).props.accessibilityRole).toBe('alert');
  });

  it('with nothing unlocked it says so and Done still records the answer', async () => {
    mockListAll.mockResolvedValue([habit({ id: 1, revealed: false })]);
    const { getByText, getByTestId, onAnswer } = renderCard();
    await waitFor(() => expect(getByText(RETURN_TRIAGE_EMPTY)).toBeTruthy());
    fireEvent.press(getByTestId('return-triage-done'));
    expect(onAnswer).toHaveBeenCalledWith({ lock: [], letGo: [], rescore: [] });
  });

  it('a failed load offers only Not now, so an unseen list is never answered', async () => {
    mockListAll.mockRejectedValue(new Error('offline'));
    const { getByText, queryByTestId, getByTestId } = renderCard();
    await waitFor(() => expect(getByText(RETURN_TRIAGE_LOAD_ERROR)).toBeTruthy());
    expect(queryByTestId('return-triage-done')).toBeNull();
    expect(getByTestId('return-triage-defer')).toBeTruthy();
  });
});
