import AsyncStorage from '@react-native-async-storage/async-storage';
import { v4 as uuidv4 } from 'uuid';

import { publishHabitGoblinQueueChange } from './habitGoblinQueueEvents';
import { getJsonArray, getJsonArrayForUpdate } from './jsonStore';
import { serialize } from './serializedWrite';
import {
  getActiveUser,
  getActiveUserGeneration,
  isAccountScopeCurrent,
  isActiveUserTransitioning,
  scopedKey,
} from './userScope';

import type { HabitGoblinJson } from '@/api';

const HABIT_GOBLIN_QUEUE_KEY_BASE = '@adepthood/habit_goblin_queue';

interface QueueMetadata {
  /** Stable identity sent as Idempotency-Key on every retry. */
  operation_id: string;
  queued_at: string;
}

export type HabitGoblinMutationDraft =
  | { kind: 'create_habit'; payload: HabitGoblinJson }
  | { kind: 'create_event'; habit_id: string; payload: HabitGoblinJson }
  | {
      kind: 'update_event';
      habit_id: string;
      event_id: string;
      payload: HabitGoblinJson;
    }
  | {
      kind: 'delete_event';
      habit_id: string;
      event_id: string;
      expected_version: number;
    }
  | { kind: 'create_review'; habit_id: string; payload: HabitGoblinJson }
  | { kind: 'create_reminder'; habit_id: string; payload: HabitGoblinJson }
  | {
      kind: 'update_reminder';
      habit_id: string;
      reminder_id: string;
      payload: HabitGoblinJson;
    }
  | {
      kind: 'delete_reminder';
      habit_id: string;
      reminder_id: string;
      expected_version: number;
    };

export type QueuedHabitGoblinMutation = HabitGoblinMutationDraft & QueueMetadata;

export interface HabitGoblinQueueScope {
  readonly key: string;
  readonly owner: number;
  readonly generation: number;
}

export class HabitGoblinQueueUnavailableError extends Error {
  constructor() {
    super('Habit Goblin offline work requires a settled signed-in account');
    this.name = 'HabitGoblinQueueUnavailableError';
  }
}

/**
 * Reflections are private prose. Until the offline queue has an encrypted
 * payload store, refuse to persist them in AsyncStorage. Structured review
 * answers remain queueable, and an online review may still carry reflection.
 */
export class SensitiveHabitGoblinPayloadError extends Error {
  constructor() {
    super('Private review reflection cannot be stored in the offline queue');
    this.name = 'SensitiveHabitGoblinPayloadError';
  }
}

function queueKey(): string {
  return scopedKey(HABIT_GOBLIN_QUEUE_KEY_BASE);
}

export function captureHabitGoblinQueueScope(): HabitGoblinQueueScope {
  const owner = getActiveUser();
  if (owner === null || isActiveUserTransitioning()) {
    throw new HabitGoblinQueueUnavailableError();
  }
  return { key: queueKey(), owner, generation: getActiveUserGeneration() };
}

export function isHabitGoblinQueueScopeCurrent(scope: HabitGoblinQueueScope): boolean {
  return isAccountScopeCurrent(scope.owner, scope.generation);
}

function assertSafeToPersist(draft: HabitGoblinMutationDraft): void {
  if (draft.kind !== 'create_review') return;
  const reflection = draft.payload.reflection;
  if (typeof reflection === 'string' && reflection.trim().length > 0) {
    throw new SensitiveHabitGoblinPayloadError();
  }
}

/** Append one logical mutation, minting its operation identity exactly once. */
export async function enqueueHabitGoblinMutation(
  draft: HabitGoblinMutationDraft,
  options: { operationId?: string; now?: () => Date } = {},
): Promise<QueuedHabitGoblinMutation> {
  assertSafeToPersist(draft);
  const scope = captureHabitGoblinQueueScope();
  const operation: QueuedHabitGoblinMutation = {
    ...draft,
    operation_id: options.operationId ?? uuidv4(),
    queued_at: (options.now ?? (() => new Date()))().toISOString(),
  };
  await serialize(scope.key, async () => {
    if (!isHabitGoblinQueueScopeCurrent(scope)) throw new HabitGoblinQueueUnavailableError();
    const queued = (await getJsonArrayForUpdate<QueuedHabitGoblinMutation>(scope.key)) ?? [];
    queued.push(operation);
    if (!isHabitGoblinQueueScopeCurrent(scope)) throw new HabitGoblinQueueUnavailableError();
    await AsyncStorage.setItem(scope.key, JSON.stringify(queued));
  });
  publishHabitGoblinQueueChange({ reason: 'enqueue', authoritativeChanged: false });
  return operation;
}

export async function loadHabitGoblinQueue(
  scope: HabitGoblinQueueScope = captureHabitGoblinQueueScope(),
): Promise<QueuedHabitGoblinMutation[]> {
  if (!isHabitGoblinQueueScopeCurrent(scope)) return [];
  return (await getJsonArray<QueuedHabitGoblinMutation>(scope.key)) ?? [];
}

/** Remove successful operations without erasing work appended during replay. */
export async function removeHabitGoblinQueueOperations(
  operationIds: readonly string[],
  scope: HabitGoblinQueueScope,
): Promise<void> {
  if (operationIds.length === 0 || !isHabitGoblinQueueScopeCurrent(scope)) return;
  const completed = new Set(operationIds);
  await serialize(scope.key, async () => {
    if (!isHabitGoblinQueueScopeCurrent(scope)) return;
    const current = (await getJsonArrayForUpdate<QueuedHabitGoblinMutation>(scope.key)) ?? [];
    const remaining = current.filter((entry) => !completed.has(entry.operation_id));
    if (!isHabitGoblinQueueScopeCurrent(scope)) return;
    if (remaining.length === 0) await AsyncStorage.removeItem(scope.key);
    else await AsyncStorage.setItem(scope.key, JSON.stringify(remaining));
  });
}

/** Clear the outgoing account's queue inside the same lane as append/remove. */
export async function clearHabitGoblinQueue(): Promise<void> {
  const key = queueKey();
  await serialize(key, () => AsyncStorage.removeItem(key));
  publishHabitGoblinQueueChange({ reason: 'clear', authoritativeChanged: false });
}
