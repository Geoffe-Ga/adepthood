/* eslint-env jest */
import { jest, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import ReturnCompletionCard from '../ReturnCompletionCard';
import {
  RETURN_ARC_LEAVE_A11Y,
  RETURN_COMPLETE_BODY,
  RETURN_COMPLETE_HEADING,
  RETURN_RELAUNCH,
  RETURN_RELAUNCH_A11Y,
} from '../returnCopy';

import type { ReleasedHabit } from '@/api';

const noop = () => undefined;

function releasedHabit(overrides: Partial<ReleasedHabit> = {}): ReleasedHabit {
  return { habit_id: 1, name: 'Morning pages', icon: '📓', recommitted: false, ...overrides };
}

describe('ReturnCompletionCard', () => {
  it('renders the warm completion heading and body', () => {
    const { getByText } = render(<ReturnCompletionCard onLeave={noop} onRelaunch={noop} />);
    expect(getByText(RETURN_COMPLETE_HEADING)).toBeTruthy();
    expect(getByText(RETURN_COMPLETE_BODY)).toBeTruthy();
  });

  it('carries the completion-card testID', () => {
    const { getByTestId } = render(<ReturnCompletionCard onLeave={noop} onRelaunch={noop} />);
    expect(getByTestId('return-completion-card')).toBeTruthy();
  });

  it('the set-down affordance reuses the leave a11y label and calls onLeave once', () => {
    const onLeave = jest.fn();
    const { getByTestId } = render(<ReturnCompletionCard onLeave={onLeave} onRelaunch={noop} />);
    const leaveBtn = getByTestId('return-completion-leave');
    expect(leaveBtn.props.accessibilityLabel).toBe(RETURN_ARC_LEAVE_A11Y);
    fireEvent.press(leaveBtn);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('offers Begin again at Beige and calls onRelaunch once (#3952)', () => {
    const onRelaunch = jest.fn();
    const onLeave = jest.fn();
    const { getByTestId } = render(
      <ReturnCompletionCard onLeave={onLeave} onRelaunch={onRelaunch} />,
    );
    const relaunch = getByTestId('return-completion-relaunch');
    expect(relaunch.props.accessibilityLabel).toBe(RETURN_RELAUNCH_A11Y);
    expect(getByTestId('return-completion-relaunch-label').props.children).toBe(RETURN_RELAUNCH);
    fireEvent.press(relaunch);
    expect(onRelaunch).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('renders no pause or resume affordance', () => {
    const { queryByTestId } = render(<ReturnCompletionCard onLeave={noop} onRelaunch={noop} />);
    expect(queryByTestId('return-arc-pause')).toBeNull();
    expect(queryByTestId('return-arc-resume')).toBeNull();
  });
});

describe('ReturnCompletionCard — re-commit', () => {
  const releasedFixture: ReleasedHabit[] = [
    releasedHabit({ habit_id: 1, name: 'Morning pages', recommitted: false }),
    releasedHabit({ habit_id: 2, name: 'Evening walk', recommitted: true }),
  ];

  it('lists only the released, not-yet-recommitted habits with a Take it up again action', () => {
    const { getByTestId, queryByTestId } = render(
      <ReturnCompletionCard
        onLeave={noop}
        onRelaunch={noop}
        releasedHabits={releasedFixture}
        onRecommit={noop}
      />,
    );
    expect(getByTestId('return-recommit-1')).toBeTruthy();
    expect(queryByTestId('return-recommit-2')).toBeNull();
  });

  it('pressing a habit Take it up again action recommits only that habit', () => {
    const onRecommit = jest.fn();
    const { getByTestId } = render(
      <ReturnCompletionCard
        onLeave={noop}
        onRelaunch={noop}
        releasedHabits={releasedFixture}
        onRecommit={onRecommit}
      />,
    );
    fireEvent.press(getByTestId('return-recommit-1'));
    expect(onRecommit).toHaveBeenCalledTimes(1);
    expect(onRecommit).toHaveBeenCalledWith(1);
  });

  it('renders no re-commit section when there are no released habits', () => {
    const { queryByTestId } = render(
      <ReturnCompletionCard
        onLeave={noop}
        onRelaunch={noop}
        releasedHabits={[]}
        onRecommit={noop}
      />,
    );
    expect(queryByTestId('return-recommit-section')).toBeNull();
    expect(queryByTestId('return-recommit-1')).toBeNull();
  });

  it('still calls onLeave once from the set-down affordance alongside a re-commit section', () => {
    const onLeave = jest.fn();
    const { getByTestId } = render(
      <ReturnCompletionCard
        onLeave={onLeave}
        onRelaunch={noop}
        releasedHabits={releasedFixture}
        onRecommit={noop}
      />,
    );
    fireEvent.press(getByTestId('return-completion-leave'));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});
