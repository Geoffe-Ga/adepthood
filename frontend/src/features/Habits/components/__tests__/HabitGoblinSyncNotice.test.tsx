import { beforeEach, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { HabitGoblinSyncNotice } from '../HabitGoblinSyncNotice';

import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { drainHabitGoblinQueue } from '@/features/Habits/services/habitGoblinOfflineQueue';
import { loadHabitGoblinQueue } from '@/storage/habitGoblinQueueStorage';

jest.mock('@/context/NetworkStatusContext', () => ({ useNetworkStatus: jest.fn() }));
jest.mock('@/features/Habits/services/habitGoblinOfflineQueue', () => ({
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
const mockDrain = jest.mocked(drainHabitGoblinQueue);
const mockLoad = jest.mocked(loadHabitGoblinQueue);

beforeEach(() => {
  jest.clearAllMocks();
  mockNetwork.mockReturnValue({ isOnline: true });
  mockDrain.mockResolvedValue({ sent: 0, remaining: 0 });
  mockLoad.mockResolvedValue([]);
});

it('replays automatically on an online render and hides once the queue drains', async () => {
  render(<HabitGoblinSyncNotice />);

  await waitFor(() => expect(mockDrain).toHaveBeenCalledTimes(1));
  expect(mockLoad).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('habit-goblin-sync-notice')).toBeNull();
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
