import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { subscribeHabitGoblinQueueChanges } from '../habitGoblinQueueEvents';
import {
  clearHabitGoblinQueue,
  enqueueHabitGoblinMutation,
  loadHabitGoblinQueue,
  SensitiveHabitGoblinPayloadError,
} from '../habitGoblinQueueStorage';
import { _resetSerializedWriteForTests } from '../serializedWrite';
import { setActiveUser } from '../userScope';

beforeEach(async () => {
  await AsyncStorage.clear();
  _resetSerializedWriteForTests();
  setActiveUser(null);
});

describe('Habit Goblin offline queue storage', () => {
  it('publishes only after an enqueue is durably stored', async () => {
    setActiveUser(42);
    const listener = jest.fn();
    const unsubscribe = subscribeHabitGoblinQueueChanges(listener);

    await enqueueHabitGoblinMutation(
      { kind: 'create_habit', payload: { name: 'Walk' } },
      { operationId: 'operation-a' },
    );

    expect(listener).toHaveBeenCalledWith({ reason: 'enqueue', authoritativeChanged: false });
    expect((await loadHabitGoblinQueue())[0]?.operation_id).toBe('operation-a');
    unsubscribe();
  });

  it('keeps the minted operation id stable and isolates the queue by owner', async () => {
    setActiveUser(41);
    await enqueueHabitGoblinMutation(
      { kind: 'create_event', habit_id: 'habit-1', payload: { kind: 'completed' } },
      {
        operationId: 'operation-1',
        now: () => new Date('2026-12-11T11:29:00.000Z'),
      },
    );

    expect(await loadHabitGoblinQueue()).toEqual([
      {
        kind: 'create_event',
        habit_id: 'habit-1',
        payload: { kind: 'completed' },
        operation_id: 'operation-1',
        queued_at: '2026-12-11T11:29:00.000Z',
      },
    ]);

    setActiveUser(42);
    expect(await loadHabitGoblinQueue()).toEqual([]);
    setActiveUser(41);
    expect((await loadHabitGoblinQueue())[0]?.operation_id).toBe('operation-1');
  });

  it('serializes concurrent appends so neither offline action is lost', async () => {
    setActiveUser(42);
    await Promise.all([
      enqueueHabitGoblinMutation(
        { kind: 'create_habit', payload: { name: 'Walk' } },
        { operationId: 'operation-a' },
      ),
      enqueueHabitGoblinMutation(
        {
          kind: 'create_reminder',
          habit_id: 'habit-1',
          payload: { local_time: '09:00' },
        },
        { operationId: 'operation-b' },
      ),
    ]);

    expect((await loadHabitGoblinQueue()).map((entry) => entry.operation_id)).toEqual([
      'operation-a',
      'operation-b',
    ]);
  });

  it('does not put private review prose into unencrypted AsyncStorage', async () => {
    setActiveUser(42);
    await expect(
      enqueueHabitGoblinMutation({
        kind: 'create_review',
        habit_id: 'habit-1',
        payload: { decision: 'keep', reflection: 'private words' },
      }),
    ).rejects.toBeInstanceOf(SensitiveHabitGoblinPayloadError);
    expect(await loadHabitGoblinQueue()).toEqual([]);
  });

  it('clears only the outgoing owner queue', async () => {
    setActiveUser(41);
    await enqueueHabitGoblinMutation(
      { kind: 'create_habit', payload: { name: 'Walk' } },
      { operationId: 'owner-41' },
    );
    setActiveUser(42);
    await enqueueHabitGoblinMutation(
      { kind: 'create_habit', payload: { name: 'Sit' } },
      { operationId: 'owner-42' },
    );
    await clearHabitGoblinQueue();

    expect(await loadHabitGoblinQueue()).toEqual([]);
    setActiveUser(41);
    expect((await loadHabitGoblinQueue()).map((entry) => entry.operation_id)).toEqual(['owner-41']);
  });
});
