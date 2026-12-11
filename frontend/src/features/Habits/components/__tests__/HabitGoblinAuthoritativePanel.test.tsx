import { beforeEach, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { HabitGoblinAuthoritativePanel } from '../HabitGoblinAuthoritativePanel';

import { habitGoblin } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { drainHabitGoblinQueue } from '@/features/Habits/services/habitGoblinOfflineQueue';
import { enqueueHabitGoblinMutation } from '@/storage/habitGoblinQueueStorage';

jest.mock('@/api', () => ({
  habitGoblin: {
    listHabits: jest.fn(),
    transitionHabit: jest.fn(),
  },
}));
jest.mock('@/context/NetworkStatusContext', () => ({ useNetworkStatus: jest.fn() }));
jest.mock('@/features/Habits/services/habitGoblinOfflineQueue', () => ({
  drainHabitGoblinQueue: jest.fn(),
}));
jest.mock('@/storage/habitGoblinQueueStorage', () => ({
  enqueueHabitGoblinMutation: jest.fn(),
}));

const mockNetwork = jest.mocked(useNetworkStatus);
const mockList = jest.mocked(habitGoblin.listHabits);
const mockTransition = jest.mocked(habitGoblin.transitionHabit);
const mockEnqueue = jest.mocked(enqueueHabitGoblinMutation);
const mockDrain = jest.mocked(drainHabitGoblinQueue);

beforeEach(() => {
  jest.clearAllMocks();
  mockNetwork.mockReturnValue({ isOnline: true });
  mockList.mockResolvedValue([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]);
  mockEnqueue.mockResolvedValue({
    kind: 'create_event',
    habit_id: 'habit-1',
    payload: {},
    operation_id: 'operation-1',
    queued_at: '2026-12-11T12:29:00Z',
  });
  mockDrain.mockResolvedValue({ sent: 1, remaining: 0 });
});

it('queues completion for the exact authoritative record and drains while online', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Mark Morning walk done'));

  await waitFor(() =>
    expect(mockEnqueue).toHaveBeenCalledWith({
      kind: 'create_event',
      habit_id: 'habit-1',
      payload: {
        kind: 'completed',
        observed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    }),
  );
  expect(mockDrain).toHaveBeenCalledTimes(1);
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
