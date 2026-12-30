import { classifyReplayFailure } from './replayPolicy';

import { habitGoblin } from '@/api';
import {
  captureAuthScope,
  captureSessionToken,
  isAuthScopeCurrent,
  type AuthScope,
} from '@/api/sessionToken';
import { publishHabitGoblinQueueChange } from '@/storage/habitGoblinQueueEvents';
import {
  captureHabitGoblinQueueScope,
  isHabitGoblinQueueScopeCurrent,
  loadHabitGoblinQueue,
  removeHabitGoblinQueueOperations,
  type QueuedHabitGoblinMutation,
  type HabitGoblinQueueScope,
} from '@/storage/habitGoblinQueueStorage';

export type HabitGoblinQueueSender = (
  _operation: QueuedHabitGoblinMutation,
  _token: string,
) => Promise<void>;

type QueuedKind<Kind extends QueuedHabitGoblinMutation['kind']> = Extract<
  QueuedHabitGoblinMutation,
  { kind: Kind }
>;

async function sendEventCorrection(
  operation: QueuedKind<'update_event'>,
  token: string,
): Promise<void> {
  await habitGoblin.updateEvent(
    operation.habit_id,
    operation.event_id,
    operation.payload,
    operation.operation_id,
    token,
  );
}

async function sendEventDeletion(
  operation: QueuedKind<'delete_event'>,
  token: string,
): Promise<void> {
  await habitGoblin.deleteEvent(
    operation.habit_id,
    operation.event_id,
    operation.expected_version,
    operation.operation_id,
    token,
  );
}

async function sendReminderCorrection(
  operation: QueuedKind<'update_reminder'>,
  token: string,
): Promise<void> {
  await habitGoblin.updateReminder(
    operation.habit_id,
    operation.reminder_id,
    operation.payload,
    operation.operation_id,
    token,
  );
}

async function sendReminderDeletion(
  operation: QueuedKind<'delete_reminder'>,
  token: string,
): Promise<void> {
  await habitGoblin.deleteReminder(
    operation.habit_id,
    operation.reminder_id,
    operation.expected_version,
    operation.operation_id,
    token,
  );
}

async function sendQueuedMutation(
  operation: QueuedHabitGoblinMutation,
  token: string,
): Promise<void> {
  const key = operation.operation_id;
  switch (operation.kind) {
    case 'create_habit':
      await habitGoblin.createHabit(operation.payload, key, token);
      return;
    case 'create_event':
      await habitGoblin.createEvent(operation.habit_id, operation.payload, key, token);
      return;
    case 'update_event':
      await sendEventCorrection(operation, token);
      return;
    case 'delete_event':
      await sendEventDeletion(operation, token);
      return;
    case 'create_review':
      await habitGoblin.createReview(operation.habit_id, operation.payload, key, token);
      return;
    case 'create_reminder':
      await habitGoblin.createReminder(operation.habit_id, operation.payload, key, token);
      return;
    case 'update_reminder':
      await sendReminderCorrection(operation, token);
      return;
    case 'delete_reminder':
      await sendReminderDeletion(operation, token);
  }
}

export interface HabitGoblinQueueDrainResult {
  sent: number;
  remaining: number;
  rejected?: {
    operationId: string;
    status: number;
  };
}

interface HabitGoblinQueuePassResult extends HabitGoblinQueueDrainResult {
  /** True only when every operation captured at the start of this pass was accepted. */
  snapshotDrained: boolean;
}

type MutationAttempt =
  { kind: 'sent' } | { kind: 'blocked' } | { kind: 'rejected'; status: number };

async function attemptQueuedMutation(
  operation: QueuedHabitGoblinMutation,
  token: string,
  send: HabitGoblinQueueSender,
): Promise<MutationAttempt> {
  try {
    await send(operation, token);
    return { kind: 'sent' };
  } catch (error) {
    const failure = classifyReplayFailure(error);
    return failure.kind === 'permanent'
      ? { kind: 'rejected', status: failure.status }
      : { kind: 'blocked' };
  }
}

async function sendAndSettleQueuedMutation(
  operation: QueuedHabitGoblinMutation,
  token: string,
  send: HabitGoblinQueueSender,
  queueScope: HabitGoblinQueueScope,
  authScope: AuthScope,
): Promise<MutationAttempt> {
  if (!isDrainScopeCurrent(queueScope, authScope)) return { kind: 'blocked' };
  const attempt = await attemptQueuedMutation(operation, token, send);
  if (!isDrainScopeCurrent(queueScope, authScope)) return { kind: 'blocked' };
  if (attempt.kind !== 'sent') return attempt;
  await removeHabitGoblinQueueOperations([operation.operation_id], queueScope);
  return attempt;
}

function isDrainScopeCurrent(queueScope: HabitGoblinQueueScope, authScope: AuthScope): boolean {
  return isHabitGoblinQueueScopeCurrent(queueScope) && isAuthScopeCurrent(authScope);
}

function publishAcceptedReplay(sent: number): void {
  if (sent > 0) {
    publishHabitGoblinQueueChange({ reason: 'replay', authoritativeChanged: true });
  }
}

/**
 * Replay one owner's queue in FIFO order.
 *
 * The first failed request ends the pass, preserving it and every later
 * operation. One captured session token is used throughout the pass, and a
 * logout/account change prevents successful responses from deleting queued
 * work that belongs to the ended session.
 */
async function drainHabitGoblinQueuePass(
  send: HabitGoblinQueueSender = sendQueuedMutation,
  queueScope: HabitGoblinQueueScope = captureHabitGoblinQueueScope(),
): Promise<HabitGoblinQueuePassResult> {
  const authScope = captureAuthScope();
  const token = captureSessionToken();
  const queue = await loadHabitGoblinQueue(queueScope);
  if (token === undefined || !isAuthScopeCurrent(authScope)) {
    return { sent: 0, remaining: queue.length, snapshotDrained: false };
  }

  let sent = 0;
  let blocked = false;
  for (const operation of queue) {
    const attempt = await sendAndSettleQueuedMutation(
      operation,
      token,
      send,
      queueScope,
      authScope,
    );
    if (attempt.kind === 'blocked') {
      blocked = true;
      break;
    }
    if (attempt.kind === 'rejected') {
      const result = {
        sent,
        remaining: (await loadHabitGoblinQueue(queueScope)).length,
        rejected: { operationId: operation.operation_id, status: attempt.status },
        snapshotDrained: false,
      };
      publishAcceptedReplay(sent);
      return result;
    }
    sent += 1;
  }
  if (!isHabitGoblinQueueScopeCurrent(queueScope)) {
    return { sent, remaining: queue.length - sent, snapshotDrained: false };
  }
  const result = {
    sent,
    remaining: (await loadHabitGoblinQueue(queueScope)).length,
    snapshotDrained: !blocked && sent === queue.length,
  };
  publishAcceptedReplay(sent);
  return result;
}

interface ActiveDefaultDrain {
  promise: Promise<HabitGoblinQueueDrainResult>;
  /** A caller arrived while this drain was active, so recheck after its current pass. */
  rerunRequested: boolean;
}

const activeDefaultDrains = new Map<string, ActiveDefaultDrain>();

function drainScopeKey(scope: HabitGoblinQueueScope): string {
  return `${scope.key}:${scope.generation}`;
}

function publicDrainResult(
  pass: HabitGoblinQueuePassResult,
  sent: number = pass.sent,
): HabitGoblinQueueDrainResult {
  const result: HabitGoblinQueueDrainResult = { sent, remaining: pass.remaining };
  if (pass.rejected !== undefined) result.rejected = pass.rejected;
  return result;
}

async function runDefaultDrain(
  scope: HabitGoblinQueueScope,
  active: ActiveDefaultDrain,
): Promise<HabitGoblinQueueDrainResult> {
  let sent = 0;
  while (true) {
    active.rerunRequested = false;
    const pass = await drainHabitGoblinQueuePass(sendQueuedMutation, scope);
    sent += pass.sent;

    // A failed captured operation must keep its FIFO position and wait for a
    // later explicit retry. If the captured snapshot drained successfully,
    // recheck whenever a concurrent caller joined or newer work is visible.
    if (
      pass.rejected !== undefined ||
      !pass.snapshotDrained ||
      (pass.remaining === 0 && !active.rerunRequested)
    ) {
      return publicDrainResult(pass, sent);
    }
  }
}

/** Coalesce UI-triggered replay so enqueue invalidation cannot double-send a write. */
export async function drainHabitGoblinQueue(
  send: HabitGoblinQueueSender = sendQueuedMutation,
): Promise<HabitGoblinQueueDrainResult> {
  if (send !== sendQueuedMutation) return publicDrainResult(await drainHabitGoblinQueuePass(send));
  const scope = captureHabitGoblinQueueScope();
  const key = drainScopeKey(scope);
  const active = activeDefaultDrains.get(key);
  if (active !== undefined) {
    active.rerunRequested = true;
    return active.promise;
  }
  const next: ActiveDefaultDrain = {
    promise: Promise.resolve({ sent: 0, remaining: 0 }),
    rerunRequested: false,
  };
  const drain = runDefaultDrain(scope, next);
  next.promise = drain;
  activeDefaultDrains.set(key, next);
  try {
    return await drain;
  } finally {
    if (activeDefaultDrains.get(key) === next) activeDefaultDrains.delete(key);
  }
}

/** Remove one explicitly rejected attempt without touching newer queued work. */
export async function discardRejectedHabitGoblinOperation(operationId: string): Promise<void> {
  const queueScope = captureHabitGoblinQueueScope();
  await removeHabitGoblinQueueOperations([operationId], queueScope);
  publishHabitGoblinQueueChange({ reason: 'discard', authoritativeChanged: false });
}
