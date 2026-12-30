/* eslint-env jest */
import { jest, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import { RETURN_RESCORE_SAVE_ERROR } from '../returnCopy';
import ReturnRescoreSheet, { type RescoreDraft } from '../ReturnRescoreSheet';

import type { Habit } from '@/features/Habits/Habits.types';

function habit(id: number, name: string, cost: number, ret: number): Habit {
  return {
    id,
    stage: '1',
    name,
    icon: '📓',
    streak: 0,
    energy_cost: cost,
    energy_return: ret,
    start_date: new Date('2026-01-01T00:00:00Z'),
    goals: [],
  } as Habit;
}

const MARKED = [habit(4, 'Morning pages', 2, 5), habit(5, 'Evening walk', 1, 3)];

function renderSheet(props: Partial<React.ComponentProps<typeof ReturnRescoreSheet>> = {}) {
  const onSave = jest.fn<(_drafts: RescoreDraft[], _reorder: boolean) => void>();
  const onDefer = jest.fn();
  const view = render(
    <ReturnRescoreSheet
      visible
      habits={MARKED}
      pending={false}
      error={null}
      onSave={onSave}
      onDefer={onDefer}
      {...props}
    />,
  );
  return { ...view, onSave, onDefer };
}

describe('ReturnRescoreSheet (#3953)', () => {
  it('lists just the marked habits, each with its current energy', () => {
    const { getByTestId, getByText } = renderSheet();
    expect(getByText(/Morning pages/)).toBeTruthy();
    expect(getByText(/Evening walk/)).toBeTruthy();
    expect(getByTestId('return-rescore-4-cost').props.value).toBe('2');
    expect(getByTestId('return-rescore-5-return').props.value).toBe('3');
  });

  it('saves the values as edited, for every marked habit', () => {
    const { getByTestId, onSave } = renderSheet();
    const cost = getByTestId('return-rescore-4-cost');
    fireEvent.changeText(cost, '-3');
    fireEvent(cost, 'blur');
    fireEvent.press(getByTestId('return-rescore-save'));
    expect(onSave).toHaveBeenCalledWith(
      [
        { habitId: 4, energyCost: -3, energyReturn: 5 },
        { habitId: 5, energyCost: 1, energyReturn: 3 },
      ],
      false,
    );
  });

  it('save and re-order asks for the re-order after the save', () => {
    const { getByTestId, onSave } = renderSheet();
    fireEvent.press(getByTestId('return-rescore-reorder'));
    expect(onSave).toHaveBeenCalledWith(expect.any(Array), true);
  });

  it('not now saves nothing', () => {
    const { getByTestId, onSave, onDefer } = renderSheet();
    fireEvent.press(getByTestId('return-rescore-defer'));
    expect(onDefer).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('holds both saves while one is on its way', () => {
    const { getByTestId, onSave } = renderSheet({ pending: true });
    fireEvent.press(getByTestId('return-rescore-save'));
    fireEvent.press(getByTestId('return-rescore-reorder'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows a save error as an alert', () => {
    const { getByText } = renderSheet({ error: RETURN_RESCORE_SAVE_ERROR });
    expect(getByText(RETURN_RESCORE_SAVE_ERROR).props.accessibilityRole).toBe('alert');
  });

  it('renders nothing while hidden', () => {
    const { queryByTestId } = renderSheet({ visible: false });
    expect(queryByTestId('return-rescore-save')).toBeNull();
  });
});
