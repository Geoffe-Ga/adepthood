import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { ApiError, habitGoblin } from '@/api';
import {
  beginAuthSession,
  captureAuthScope,
  captureSessionToken,
  installSessionTokenGetter,
  isAuthScopeCurrent,
} from '@/api/sessionToken';
import {
  discardRejectedHabitGoblinOperation,
  drainHabitGoblinQueue,
  type HabitGoblinQueueSender,
} from '@/features/Habits/services/habitGoblinOfflineQueue';
import {
  enqueueHabitGoblinMutation,
  loadHabitGoblinQueue,
} from '@/storage/habitGoblinQueueStorage';
import { _resetSerializedWriteForTests } from '@/storage/serializedWrite';
import { setActiveUser } from '@/storage/userScope';

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  _resetSerializedWriteForTests();
  setActiveUser(42);
  beginAuthSession();
  installSessionTokenGetter(() => 'session-token');
});

describe('Habit Goblin offline queue replay', () => {
  it('uses each persisted operation id and retains the failed suffix', async () => {
    const send = jest
      .fn<HabitGoblinQueueSender>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce();
    await enqueueHabitGoblinMutation(
      { kind: 'create_event', habit_id: 'habit-1', payload: { kind: 'completed' } },
      { operationId: 'event-operation' },
    );
    await enqueueHabitGoblinMutation(
      {
        kind: 'create_reminder',
        habit_id: 'habit-1',
        payload: { timezone: 'America/Los_Angeles', local_time: '09:00' },
      },
      { operationId: 'reminder-operation' },
    );

    expect(captureSessionToken()).toBe('session-token');
    expect(isAuthScopeCurrent(captureAuthScope())).toBe(true);

    await expect(drainHabitGoblinQueue(send)).resolves.toEqual({ sent: 1, remaining: 1 });
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ operation_id: 'event-operation' }),
      'session-token',
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ operation_id: 'reminder-operation' }),
      'session-token',
    );
    expect((await loadHabitGoblinQueue()).map((entry) => entry.operation_id)).toEqual([
      'reminder-operation',
    ]);

    await expect(drainHabitGoblinQueue(send)).resolves.toEqual({ sent: 1, remaining: 0 });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation_id: 'reminder-operation' }),
      'session-token',
    );
  });

  it('keeps a successful response queued when the authentication session ended in flight', async () => {
    let finish!: () => void;
    const send = jest.fn<HabitGoblinQueueSender>(
      (_operation, _token) =>
        new Promise((resolve) => {
          finish = () => resolve();
        }),
    );
    await enqueueHabitGoblinMutation(
      { kind: 'create_habit', payload: { name: 'Walk' } },
      { operationId: 'habit-operation' },
    );

    const drain = drainHabitGoblinQueue(send);
    while (send.mock.calls.length === 0) await Promise.resolve();
    beginAuthSession();
    finish();

    await expect(drain).resolves.toEqual({ sent: 0, remaining: 1 });
    expect((await loadHabitGoblinQueue()).map((entry) => entry.operation_id)).toEqual([
      'habit-operation',
    ]);
  });

  it('surfaces a permanent rejection until the person discards it, then drains later work', async () => {
    const send = jest
      .fn<HabitGoblinQueueSender>()
      .mockRejectedValueOnce(new ApiError(422, 'invalid_timezone'))
      .mockResolvedValueOnce();
    await enqueueHabitGoblinMutation(
      {
        kind: 'create_reminder',
        habit_id: 'habit-1',
        payload: { timezone: 'America/Los_Angles', local_time: '09:00' },
      },
      { operationId: 'rejected-reminder' },
    );
    await enqueueHabitGoblinMutation(
      { kind: 'create_event', habit_id: 'habit-1', payload: { kind: 'completion' } },
      { operationId: 'later-completion' },
    );

    await expect(drainHabitGoblinQueue(send)).resolves.toEqual({
      sent: 0,
      remaining: 2,
      rejected: { operationId: 'rejected-reminder', status: 422 },
    });
    expect(send).toHaveBeenCalledTimes(1);

    await discardRejectedHabitGoblinOperation('rejected-reminder');
    await expect(drainHabitGoblinQueue(send)).resolves.toEqual({ sent: 1, remaining: 0 });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation_id: 'later-completion' }),
      'session-token',
    );
  });

  it('sends work appended while the default replay is already in flight', async () => {
    let finishFirst!: () => void;
    const createEvent = jest
      .spyOn(habitGoblin, 'createEvent')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve({});
          }),
      )
      .mockResolvedValueOnce({});
    await enqueueHabitGoblinMutation(
      { kind: 'create_event', habit_id: 'habit-1', payload: { kind: 'completion' } },
      { operationId: 'first-completion' },
    );

    const firstDrain = drainHabitGoblinQueue();
    while (createEvent.mock.calls.length === 0) await Promise.resolve();
    await enqueueHabitGoblinMutation(
      { kind: 'create_event', habit_id: 'habit-2', payload: { kind: 'completion' } },
      { operationId: 'second-completion' },
    );
    const joinedDrain = drainHabitGoblinQueue();
    finishFirst();

    await expect(firstDrain).resolves.toEqual({ sent: 2, remaining: 0 });
    await expect(joinedDrain).resolves.toEqual({ sent: 2, remaining: 0 });
    expect(createEvent).toHaveBeenCalledTimes(2);
    expect(createEvent).toHaveBeenNthCalledWith(
      2,
      'habit-2',
      { kind: 'completion' },
      'second-completion',
      'session-token',
    );
    await expect(loadHabitGoblinQueue()).resolves.toEqual([]);
  });
});
