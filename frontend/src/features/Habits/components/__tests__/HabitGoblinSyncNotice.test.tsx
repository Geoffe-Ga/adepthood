import { beforeEach, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { HabitGoblinSyncNotice } from '../HabitGoblinSyncNotice';

import { useNetworkStatus } from '@/context/NetworkStatusContext';
import {
  discardRejectedHabitGoblinOperation,
  drainHabitGoblinQueue,
} from '@/features/Habits/services/habitGoblinOfflineQueue';
import { publishHabitGoblinQueueChange } from '@/storage/habitGoblinQueueEvents';
import { loadHabitGoblinQueue } from '@/storage/habitGoblinQueueStorage';

jest.mock('@/context/NetworkStatusContext', () => ({ useNetworkStatus: jest.fn() }));
jest.mock('@/features/Habits/services/habitGoblinOfflineQueue', () => ({
  discardRejectedHabitGoblinOperation: jest.fn(),
  drainHabitGoblinQueue: jest.fn(),
}));
jest.mock('@/storage/habitGoblinQueueStorage', () => {
  class HabitGoblinQueueUnavailableError extends Error {}
  return {
    HabitGoblinQueueUnavailableError,
    captureHabitGoblinQueueScope: jest.fn(() => ({
      key: '@adepthood/habit_goblin_queue:user:42',
      owner: 42,
      generation: 1,
    })),
    loadHabitGoblinQueue: jest.fn(),
  };
});

const mockNetwork = jest.mocked(useNetworkStatus);
const mockDiscard = jest.mocked(discardRejectedHabitGoblinOperation);
const mockDrain = jest.mocked(drainHabitGoblinQueue);
const mockLoad = jest.mocked(loadHabitGoblinQueue);

beforeEach(() => {
  jest.clearAllMocks();
  mockNetwork.mockReturnValue({ isOnline: true });
  mockDiscard.mockResolvedValue();
  mockDrain.mockResolvedValue({ sent: 0, remaining: 0 });
  mockLoad.mockResolvedValue([]);
});

it('replays automatically on an online render and hides once the queue drains', async () => {
  render(<HabitGoblinSyncNotice />);

  await waitFor(() => expect(mockDrain).toHaveBeenCalledTimes(1));
  expect(mockLoad).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('habit-goblin-sync-notice')).toBeNull();
});

it('appears immediately when work is queued after the screen mounted', async () => {
  render(<HabitGoblinSyncNotice />);
  await waitFor(() => expect(mockDrain).toHaveBeenCalledTimes(1));

  mockLoad.mockResolvedValue([
    {
      kind: 'create_event',
      habit_id: 'habit-1',
      payload: { kind: 'completion' },
      operation_id: 'new-completion',
      queued_at: '2026-12-11T23:44:00.000Z',
    },
  ]);
  mockDrain.mockResolvedValue({ sent: 0, remaining: 1 });
  act(() => publishHabitGoblinQueueChange({ reason: 'enqueue', authoritativeChanged: false }));

  expect(await screen.findByText('1 habit change waiting to sync.')).toBeTruthy();
  expect(mockDrain).toHaveBeenCalledTimes(2);
});

it('shows pending offline work without trying the network', async () => {
  mockNetwork.mockReturnValue({ isOnline: false });
  mockLoad.mockResolvedValue([
    {
      kind: 'create_habit',
      payload: { name: 'Walk' },
      operation_id: 'operation-1',
      queued_at: '2026-12-11T11:59:00.000Z',
    },
  ]);

  render(<HabitGoblinSyncNotice />);

  expect(await screen.findByText('1 habit change waiting to sync.')).toBeTruthy();
  expect(screen.getByText('We’ll sync when you’re back online.')).toBeTruthy();
  expect(mockDrain).not.toHaveBeenCalled();
});

it('keeps a retry control visible when the upstream leaves work queued', async () => {
  mockLoad.mockResolvedValue([
    {
      kind: 'create_habit',
      payload: { name: 'Walk' },
      operation_id: 'operation-1',
      queued_at: '2026-12-11T11:59:00.000Z',
    },
  ]);
  render(<HabitGoblinSyncNotice />);
  const retry = await screen.findByTestId('habit-goblin-sync-retry');

  await act(async () => fireEvent.press(retry));

  expect(mockDrain).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('Retry syncing habit changes')).toBeTruthy();
});

it('lets the person discard a permanently rejected head and then syncs later work', async () => {
  mockLoad
    .mockResolvedValueOnce([
      {
        kind: 'create_reminder',
        habit_id: 'habit-1',
        payload: { timezone: 'America/Los_Angles', local_time: '09:00' },
        operation_id: 'rejected-reminder',
        queued_at: '2026-12-11T11:59:00.000Z',
      },
      {
        kind: 'create_event',
        habit_id: 'habit-1',
        payload: { kind: 'completion' },
        operation_id: 'later-completion',
        queued_at: '2026-12-11T12:00:00.000Z',
      },
    ])
    .mockResolvedValue([]);
  mockDrain
    .mockResolvedValueOnce({
      sent: 0,
      remaining: 2,
      rejected: { operationId: 'rejected-reminder', status: 422 },
    })
    .mockResolvedValueOnce({ sent: 1, remaining: 0 });

  render(<HabitGoblinSyncNotice />);
  const discard = await screen.findByLabelText('Discard rejected habit change');
  expect(screen.getByText(/could not be accepted/iu)).toBeTruthy();

  await act(async () => fireEvent.press(discard));

  expect(mockDiscard).toHaveBeenCalledWith('rejected-reminder');
  expect(mockDrain).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.queryByTestId('habit-goblin-sync-notice')).toBeNull());
});
