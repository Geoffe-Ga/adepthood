import AsyncStorage from '@react-native-async-storage/async-storage';
import { v4 as uuidv4 } from 'uuid';

import type { Habit } from '../features/Habits/Habits.types';

import { getJsonArray, getJsonArrayForUpdate } from './jsonStore';
import { serialize } from './serializedWrite';
import {
  getActiveUser,
  getActiveUserGeneration,
  isActiveUserTransitioning,
  scopedKey,
} from './userScope';

import { reportDiagnostic } from '@/observability/diagnostics';

/**
 * The three caches below are per-account, so every one of them is resolved
 * through ``scopedKey`` at call time rather than frozen into a module
 * constant. BUG-FE-STATE-001: on a device that changes hands the incoming
 * session reads its own namespace, so an account switch that somehow skipped
 * the wipe still cannot show one user another's habits, unsent check-ins, or
 * quarantine.
 */
const HABITS_KEY_BASE = '@adepthood/habits';
const PENDING_CHECKINS_KEY_BASE = '@adepthood/pending_checkins';
const DROPPED_CHECKINS_KEY_BASE = '@adepthood/dropped_checkins';

/** This account's habit cache key. */
function habitsKey(): string {
  return scopedKey(HABITS_KEY_BASE);
}

/** This account's pending-check-in queue key — also its serialized write lane. */
function pendingCheckInsKey(): string {
  return scopedKey(PENDING_CHECKINS_KEY_BASE);
}

/** A drain holds the original key and owner across every awaited POST. */
export interface PendingCheckInScope {
  key: string;
  owner: number | null;
  generation: number;
}

export function capturePendingCheckInScope(): PendingCheckInScope {
  return {
    key: pendingCheckInsKey(),
    owner: getActiveUser(),
    generation: getActiveUserGeneration(),
  };
}

const isPendingScopeCurrent = (scope: PendingCheckInScope): boolean =>
  scope.generation === getActiveUserGeneration();

/** This account's dropped-check-in quarantine key. */
function droppedCheckInsKey(): string {
  return scopedKey(DROPPED_CHECKINS_KEY_BASE);
}

/**
 * Ceiling on the quarantine. The quarantine exists to tell the user that a
 * check-in was lost, not to be an audit log, so it keeps only the most recent
 * drops and evicts the oldest — an unbounded list would grow forever on a
 * device whose queue keeps hitting the same rejection.
 */
export const MAX_DROPPED_CHECK_INS = 20;

export interface PendingCheckIn {
  goal_id: number;
  did_complete: boolean;
  /** Signed unit delta; absent entries retain the legacy full-target behavior. */
  completed_units?: number;
  /** Durable identity for exactly-once replay of an explicit signed delta. */
  operation_id?: string;
  /** Device-only identity for legacy replay; never sent as a backend operation ID. */
  replay_id?: string;
  /**
   * Set when this entry's loss is already in the quarantine under a record
   * written before entries had identities, so a further rejection must not add
   * a second one (#3207). Device-only; never sent to the backend.
   */
  loss_recorded?: true;
  timestamp: string;
  /** Explicit backfill day for a backdated log; replay forwards it verbatim. */
  completed_on?: string;
}

/** A queued check-in the replay gave up on, plus why and when it was dropped. */
export interface DroppedCheckIn {
  goal_id: number;
  did_complete: boolean;
  /** Signed unit delta carried over from the pending entry, when present. */
  completed_units?: number;
  /** Exactly-once operation identity carried over from the pending entry. */
  operation_id?: string;
  /** Device-only identity for legacy replay; never sent as a backend operation ID. */
  replay_id?: string;
  timestamp: string;
  /** Explicit backfill day carried over from the queued entry, if it had one. */
  completed_on?: string;
  /** Status of the response that made the entry permanently unpostable. */
  status: number;
  /** ISO instant the replay dropped the entry. */
  dropped_at: string;
  /**
   * Why it was dropped: ``'rejected'`` when the server refused it outright,
   * ``'gave_up'`` when an unclassified rejection kept recurring past the
   * replay's attempt cap and age floor (#2473). Records written before the
   * field existed carry none, and read as ``'rejected'``.
   */
  reason?: DroppedCheckInReason;
}

/** The two ways a replay drops a check-in; see ``DroppedCheckIn.reason``. */
export type DroppedCheckInReason = 'rejected' | 'gave_up';

/**
 * Rehydrate Date fields that JSON.parse leaves as strings.
 */
function rehydrateHabit(raw: Habit): Habit {
  return {
    ...raw,
    start_date: new Date(raw.start_date),
    last_completion_date: raw.last_completion_date ? new Date(raw.last_completion_date) : undefined,
    completions: raw.completions?.map((c) => ({
      ...c,
      timestamp: new Date(c.timestamp),
    })),
  };
}

/**
 * #3372: every habit-cache write runs in the cache key's serialized lane, the
 * same lane ``clearHabits`` uses. A caller's generation guard only fences the
 * *start* of a write; an ``AsyncStorage.setItem`` already in flight when
 * account cleanup begins would otherwise commit after the clear and resurrect
 * the rows the wipe removed. In the lane, the clear waits for that write to
 * land and then removes it.
 *
 * The key and account generation are captured at call time, so a write that
 * is still queued when cleanup bumps the generation (logout, a change of
 * owner, or a transition in progress) is dropped instead of committed. A
 * same-owner re-authentication does not bump the generation, so its writes
 * stay durable.
 */
export async function saveHabits(habits: Habit[]): Promise<void> {
  const key = habitsKey();
  const generation = getActiveUserGeneration();
  const payload = JSON.stringify(habits);
  await serialize(key, async () => {
    if (generation !== getActiveUserGeneration() || isActiveUserTransitioning()) return;
    await AsyncStorage.setItem(key, payload);
  });
}

export async function loadHabits(): Promise<Habit[] | null> {
  const parsed = await getJsonArray<Habit>(habitsKey());
  if (parsed === null) return null;
  return parsed.map(rehydrateHabit);
}

/** Drop the habit cache, after any write already in its lane (#3372). */
export async function clearHabits(): Promise<void> {
  const key = habitsKey();
  await serialize(key, () => AsyncStorage.removeItem(key));
}

/**
 * BUG-FE-STORAGE-002: append a check-in to the pending queue under a
 * serialized write lane. AsyncStorage offers no transactional RMW, so
 * two concurrent appenders that both read the queue before
 * either calls `setItem` would each write a single-item array,
 * silently losing one of the user's check-ins. Funnelling every write
 * to `pendingCheckInsKey()` through `serialize(...)` makes the
 * load-modify-write block atomic with respect to other appenders.
 */
export async function savePendingCheckIn(checkIn: PendingCheckIn): Promise<void> {
  // Resolve the scoped key ONCE: the lane and the write it guards must name
  // the same key even if the signed-in account changes while the write waits
  // its turn, and a queued lambda that re-resolved would write to the new
  // owner's queue under the old owner's lane.
  const key = pendingCheckInsKey();
  await serialize(key, async () => {
    let result: PendingCheckIn[] | null;
    try {
      result = await getJsonArrayForUpdate<PendingCheckIn>(key);
    } catch {
      // A transient read must abort the write; falling back to [] here would
      // overwrite an intact on-disk queue with a single-item array.
      reportDiagnostic('storage_read_failed', { storage: 'pending_checkins' });
      return;
    }
    const existing = result ?? [];
    existing.push(checkIn);
    await AsyncStorage.setItem(key, JSON.stringify(existing));
  });
}

/**
 * Replace the pending-check-in queue with `checkIns`. Used by the
 * partial-success replay path so a successful prefix is dropped without
 * a separate clear+rewrite (which would race with savePendingCheckIn).
 * Serialized through the same lane so a replay-driven `replace` can't
 * race with an inflight `savePendingCheckIn` from the foreground.
 */
export async function replacePendingCheckIns(checkIns: PendingCheckIn[]): Promise<void> {
  const key = pendingCheckInsKey();
  await serialize(key, async () => {
    await AsyncStorage.setItem(key, JSON.stringify(checkIns));
  });
}

export async function loadPendingCheckIns(
  scope: PendingCheckInScope = capturePendingCheckInScope(),
  prepareForReplay = false,
): Promise<PendingCheckIn[]> {
  if (!prepareForReplay) return (await getJsonArray<PendingCheckIn>(scope.key)) ?? [];
  return serialize(scope.key, () => preparePendingReplay(scope));
}

/** The fields that name one tap in an entry written before entries had identities. */
type LegacyCheckIn = Pick<
  PendingCheckIn,
  | 'goal_id'
  | 'timestamp'
  | 'did_complete'
  | 'completed_units'
  | 'completed_on'
  | 'operation_id'
  | 'replay_id'
>;

const hasNoIdentity = (entry: LegacyCheckIn): boolean => !entry.operation_id && !entry.replay_id;

const sameTapFields = (a: LegacyCheckIn, b: LegacyCheckIn): boolean =>
  a.goal_id === b.goal_id &&
  a.timestamp === b.timestamp &&
  a.did_complete === b.did_complete &&
  a.completed_units === b.completed_units &&
  a.completed_on === b.completed_on;

/**
 * The id-less quarantine records no queued entry has claimed yet (#3207).
 *
 * Before entries had identities, a check-in was quarantined first and removed
 * from the queue second, so a failed removal left the same tap in both places.
 * Read in the quarantine's own lane, and only when an id-less entry is waiting.
 * A failed read rejects, which defers the whole replay: guessing "no record"
 * would add the duplicate this exists to prevent.
 */
async function unclaimedLegacyLosses(entries: PendingCheckIn[]): Promise<DroppedCheckIn[]> {
  const key = droppedCheckInsKey();
  const records = (await serialize(key, () => getJsonArrayForUpdate<DroppedCheckIn>(key))) ?? [];
  const unclaimed = records.filter(hasNoIdentity);
  for (const entry of entries.filter((candidate) => candidate.loss_recorded)) {
    claimLegacyLoss(entry, unclaimed);
  }
  return unclaimed;
}

/**
 * Take the one record that already reports ``entry``'s loss, if there is one.
 * A record is spent by its first claim, so a second tap with the very same
 * fields still counts as a loss of its own.
 */
function claimLegacyLoss(entry: PendingCheckIn, unclaimed: DroppedCheckIn[]): boolean {
  const index = unclaimed.findIndex((record) => sameTapFields(record, entry));
  if (index < 0) return false;
  unclaimed.splice(index, 1);
  return true;
}

/**
 * Give every id-less entry an identity, marking one whose loss the quarantine
 * already holds. Identity and mark land in the same write, so a crash between
 * them cannot leave an identified entry that no longer matches its record.
 */
async function identifyLegacyEntries(entries: PendingCheckIn[]): Promise<PendingCheckIn[]> {
  const unclaimed = await unclaimedLegacyLosses(entries);
  return entries.map((entry) => {
    if (!hasNoIdentity(entry)) return entry;
    const identified = { ...entry, replay_id: uuidv4() };
    return claimLegacyLoss(entry, unclaimed)
      ? { ...identified, loss_recorded: true as const }
      : identified;
  });
}

/** Persist identities under the append lane before any legacy entry reaches a POST. */
async function preparePendingReplay(scope: PendingCheckInScope): Promise<PendingCheckIn[]> {
  if (!isPendingScopeCurrent(scope)) return [];
  try {
    const entries = (await getJsonArrayForUpdate<PendingCheckIn>(scope.key)) ?? [];
    if (!isPendingScopeCurrent(scope)) return [];
    if (!entries.some(hasNoIdentity)) return entries;
    const prepared = await identifyLegacyEntries(entries);
    if (!isPendingScopeCurrent(scope)) return [];
    await AsyncStorage.setItem(scope.key, JSON.stringify(prepared));
    return isPendingScopeCurrent(scope) ? prepared : [];
  } catch {
    // A failed read or identity write must retain the queue and defer the POST.
    console.warn('[storage] could not prepare pending check-in identities; retaining queue');
    return [];
  }
}

/**
 * Drop the pending-check-in queue. Routed through the same serialized
 * lane as `savePendingCheckIn` and `replacePendingCheckIns` so a clear
 * cannot interleave with an inflight save: a queued save lambda would
 * otherwise read its existing items, race past a clear that ran
 * outside the lane, and re-write the items the clear was supposed to
 * drop — silently resurrecting check-ins.
 */
export async function clearPendingCheckIns(): Promise<void> {
  const key = pendingCheckInsKey();
  await serialize(key, () => AsyncStorage.removeItem(key));
}

/**
 * Remove only terminal replay entries from the queue as it exists now. The
 * foreground may have appended during a POST; rebuilding from the replay's
 * snapshot would erase that tap. Legacy entries are matched one at a time so
 * even an identical later append survives.
 */
export async function removePendingCheckIns(
  completed: PendingCheckIn[],
  scope: PendingCheckInScope,
): Promise<void> {
  const { key } = scope;
  if (completed.length === 0 || !isPendingScopeCurrent(scope)) return;
  await serialize(key, async () => {
    if (!isPendingScopeCurrent(scope)) return;
    let current: PendingCheckIn[] | null;
    try {
      current = await getJsonArrayForUpdate<PendingCheckIn>(key);
    } catch {
      reportDiagnostic('storage_read_failed', { storage: 'pending_checkins' });
      return;
    }
    const remaining = [...(current ?? [])];
    for (const entry of completed) {
      const index = remaining.findIndex((candidate) =>
        entry.operation_id
          ? candidate.operation_id === entry.operation_id
          : entry.replay_id
            ? candidate.replay_id === entry.replay_id
            : hasNoIdentity(candidate) && sameTapFields(candidate, entry),
      );
      if (index >= 0) remaining.splice(index, 1);
    }
    if (!isPendingScopeCurrent(scope)) return;
    if (remaining.length === 0) await AsyncStorage.removeItem(key);
    else await AsyncStorage.setItem(key, JSON.stringify(remaining));
  });
}

/**
 * Append `entry` to the quarantine, keeping only the newest
 * `MAX_DROPPED_CHECK_INS` records. Runs inside the serialized lane, so the
 * read-modify-write is atomic with respect to the other quarantine writers.
 */
async function appendDroppedCheckIn(
  key: string,
  entry: DroppedCheckIn,
  generation: number,
): Promise<void> {
  let result: DroppedCheckIn[] | null;
  try {
    result = await getJsonArrayForUpdate<DroppedCheckIn>(key);
  } catch {
    // Same rule as the pending queue: a transient read aborts the write.
    // Falling back to [] would replace an intact quarantine with one record,
    // erasing the very losses the quarantine exists to report.
    reportDiagnostic('storage_read_failed', { storage: 'quarantine' });
    return;
  }
  const existing = result ?? [];
  if (
    existing.some((item) =>
      entry.operation_id
        ? item.operation_id === entry.operation_id
        : entry.replay_id !== undefined && item.replay_id === entry.replay_id,
    )
  )
    return;
  existing.push(entry);
  // Oldest-first storage, so trimming from the front evicts the oldest.
  if (getActiveUserGeneration() !== generation) return;
  await AsyncStorage.setItem(key, JSON.stringify(existing.slice(-MAX_DROPPED_CHECK_INS)));
}

/**
 * Quarantine a check-in the replay dropped because retrying it is futile, so
 * the loss has a durable record instead of only a console warning the user
 * will never see.
 *
 * Total by construction: the caller is the replay loop's own catch block, and
 * a rejection there would propagate out of ``loadHabits`` and abandon the rest
 * of the drain. ``serialize`` deliberately forwards the lambda's rejection to
 * its caller, so the write is wrapped here rather than left to the lane.
 */
export async function recordDroppedCheckIn(
  entry: DroppedCheckIn,
  owner: number | null = getActiveUser(),
): Promise<void> {
  if (getActiveUser() !== owner) return;
  const key = droppedCheckInsKey();
  const generation = getActiveUserGeneration();
  try {
    await serialize(key, async () => {
      if (getActiveUserGeneration() === generation)
        await appendDroppedCheckIn(key, entry, generation);
    });
  } catch {
    reportDiagnostic('storage_write_failed', { storage: 'quarantine' });
  }
}

/** Read the quarantine; an absent or unreadable key reads as "nothing lost". */
export async function loadDroppedCheckIns(): Promise<DroppedCheckIn[]> {
  return (await getJsonArray<DroppedCheckIn>(droppedCheckInsKey())) ?? [];
}

/**
 * Drop the quarantine — the user dismissed the notice, or logout is wiping the
 * device. Routed through the same serialized lane as `recordDroppedCheckIn` so
 * a clear cannot interleave with an inflight append and resurrect the record
 * it was supposed to remove (see `clearPendingCheckIns`).
 */
export async function clearDroppedCheckIns(): Promise<void> {
  const key = droppedCheckInsKey();
  await serialize(key, () => AsyncStorage.removeItem(key));
}
