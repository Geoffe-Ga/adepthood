export type HabitGoblinQueueChangeReason = 'enqueue' | 'replay' | 'discard' | 'clear';

export interface HabitGoblinQueueChange {
  reason: HabitGoblinQueueChangeReason;
  /** True when accepted writes may have changed service-owned records. */
  authoritativeChanged: boolean;
}

type HabitGoblinQueueChangeListener = (_change: HabitGoblinQueueChange) => void;

const listeners = new Set<HabitGoblinQueueChangeListener>();

/** Publish an owner-local queue invalidation after durable storage has changed. */
export function publishHabitGoblinQueueChange(change: HabitGoblinQueueChange): void {
  for (const listener of listeners) listener(change);
}

/** Subscribe while a queue-backed surface is mounted. */
export function subscribeHabitGoblinQueueChanges(
  listener: HabitGoblinQueueChangeListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
