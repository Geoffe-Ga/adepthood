/* eslint-env jest */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

let mockSummary: JournalTargetSummary = null;
jest.mock('../useJournalTargetSummary', () => ({ useJournalTargetSummary: () => mockSummary }));

import JournalTargetStatTile from '../JournalTargetStatTile';
import type { JournalTarget, JournalTargetSummary } from '../useJournalTargetSummary';
const TILE = 'journal-target-tile';

beforeEach(() => {
  mockNavigate.mockClear();
});

describe('JournalTargetStatTile', () => {
  it('shows today’s minutes against the target and opens Habits', () => {
    mockSummary = { done: 12, target: 20, unit: 'minutes', period: 'day' };
    const { getByTestId, getByText } = render(<JournalTargetStatTile />);
    expect(getByText('12 of 20 min today')).toBeTruthy();
    const tile = getByTestId(TILE);
    expect(tile.props.accessibilityLabel).toBe('Journal, 12 of 20 minutes today. Open habits');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Habits');
  });

  it.each<[JournalTarget, string]>([
    [{ done: 1, target: 2, unit: 'sessions', period: 'day' }, '1 of 2 sessions today'],
    [{ done: 42, target: 60, unit: 'minutes', period: 'week' }, '42 of 60 min this week'],
    [{ done: 1.005, target: 7.5, unit: 'hours', period: 'month' }, '1 of 7.5 hours this month'],
    [{ done: 0, target: 3, unit: 'blank_pages', period: 'day' }, '0 of 3 blank pages today'],
  ])('reads %j as "%s"', (summary, stat) => {
    mockSummary = summary;
    expect(render(<JournalTargetStatTile />).getByText(stat)).toBeTruthy();
  });

  it('shows the skeleton while the habit loads', () => {
    mockSummary = 'loading';
    const { getByTestId } = render(<JournalTargetStatTile />);
    expect(getByTestId(`${TILE}-skeleton`)).toBeTruthy();
    expect(getByTestId(TILE).props.accessibilityLabel).toBe('Journal, loading. Open habits');
  });

  it('renders nothing when no habit is linked', () => {
    mockSummary = null;
    expect(render(<JournalTargetStatTile />).toJSON()).toBeNull();
  });
});
