/* eslint-env jest */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

const mockNavigate = jest.fn();
let mockRouteName = 'Journal';
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
  useRoute: () => ({ key: 'test-route', name: mockRouteName, params: undefined }),
}));

let mockSummary: JournalTargetSummary = null;
jest.mock('../useJournalTargetSummary', () => ({ useJournalTargetSummary: () => mockSummary }));

import JournalTargetStatTile from '../JournalTargetStatTile';
import type { JournalTarget, JournalTargetSummary } from '../useJournalTargetSummary';

import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

const TILE = 'journal-target-tile';
const PART_WAY: JournalTarget = { done: 12, target: 20, unit: 'minutes', period: 'day' };

beforeEach(() => {
  mockNavigate.mockClear();
  mockRouteName = 'Journal';
  useDepthPreferencesStore.setState({ enable_prompts: true });
});

describe('JournalTargetStatTile', () => {
  it('shows today’s minutes against the target and opens Prompts', () => {
    mockSummary = PART_WAY;
    const { getByTestId, getByText } = render(<JournalTargetStatTile />);
    expect(getByText('12 of 20 min today')).toBeTruthy();
    const tile = getByTestId(TILE);
    expect(getByText('Open prompts')).toBeTruthy();
    expect(tile.props.accessibilityLabel).toBe('Journal, 12 of 20 minutes today. Open prompts');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Prompts' });
  });

  it.each([
    ['the Prompts screen is turned off', 'Journal', false],
    ['it is already on the Prompts tab', 'Prompts', true],
    ['it is already on the linked Prompts page', 'JournalNotifications', true],
  ])('opens Habits when %s, so a tap always goes somewhere', (_when, routeName, promptsOn) => {
    mockSummary = PART_WAY;
    mockRouteName = routeName;
    useDepthPreferencesStore.setState({ enable_prompts: promptsOn });
    const { getByTestId, getByText } = render(<JournalTargetStatTile />);
    expect(getByText('Open habits')).toBeTruthy();
    const tile = getByTestId(TILE);
    expect(tile.props.accessibilityLabel).toBe('Journal, 12 of 20 minutes today. Open habits');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Habits' });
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
    expect(getByTestId(TILE).props.accessibilityLabel).toBe('Journal, loading. Open prompts');
  });

  it('renders nothing when no habit is linked', () => {
    mockSummary = null;
    expect(render(<JournalTargetStatTile />).toJSON()).toBeNull();
  });
});
