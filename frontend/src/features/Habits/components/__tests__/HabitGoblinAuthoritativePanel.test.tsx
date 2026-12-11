import { beforeEach, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { HabitGoblinAuthoritativePanel } from '../HabitGoblinAuthoritativePanel';

import { habitGoblin } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';

jest.mock('@/api', () => ({
  habitGoblin: {
    listHabits: jest.fn(),
    transitionHabit: jest.fn(),
  },
}));
jest.mock('@/context/NetworkStatusContext', () => ({ useNetworkStatus: jest.fn() }));

const mockNetwork = jest.mocked(useNetworkStatus);
const mockList = jest.mocked(habitGoblin.listHabits);
const mockTransition = jest.mocked(habitGoblin.transitionHabit);

beforeEach(() => {
  jest.clearAllMocks();
  mockNetwork.mockReturnValue({ isOnline: true });
  mockList.mockResolvedValue([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]);
});

it('transitions the exact authoritative record selected in the UI', async () => {
  mockTransition.mockResolvedValue({
    changed: true,
    habit: { id: 'habit-1', name: 'Morning walk', state: 'paused' },
  });
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Pause Morning walk'));

  await waitFor(() =>
    expect(mockTransition).toHaveBeenCalledWith(
      'habit-1',
      'pause',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    ),
  );
  expect(await screen.findByText('paused')).toBeTruthy();
  expect(screen.getByLabelText('Resume Morning walk')).toBeTruthy();
});

it('keeps non-idempotent lifecycle controls online-only', async () => {
  mockNetwork.mockReturnValue({ isOnline: false });
  render(<HabitGoblinAuthoritativePanel />);

  expect(await screen.findByText('Lifecycle controls are available online only.')).toBeTruthy();
  expect(mockList).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Refresh authoritative habits').props.accessibilityState).toEqual({
    disabled: true,
  });
});

it('ignores malformed upstream records instead of crashing the Habits screen', async () => {
  mockList.mockResolvedValue([
    { id: 'habit-1', name: 'Morning walk', state: 'active' },
    { id: 12, name: 'Invalid', state: 'active' },
  ]);
  render(<HabitGoblinAuthoritativePanel />);

  expect(await screen.findByText('Morning walk')).toBeTruthy();
  expect(screen.queryByText('Invalid')).toBeNull();
});
