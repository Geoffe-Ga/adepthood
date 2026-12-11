import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  discardRejectedHabitGoblinOperation,
  drainHabitGoblinQueue,
} from '../services/habitGoblinOfflineQueue';

import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { accent, ink, radius, SPACING, surface, touchTarget } from '@/design/tokens';
import { subscribeHabitGoblinQueueChanges } from '@/storage/habitGoblinQueueEvents';
import {
  HabitGoblinQueueUnavailableError,
  captureHabitGoblinQueueScope,
  loadHabitGoblinQueue,
} from '@/storage/habitGoblinQueueStorage';

interface QueueStatus {
  pending: number;
  syncing: boolean;
  rejected?: {
    operationId: string;
    status: number;
  };
}

const INITIAL_STATUS: QueueStatus = { pending: 0, syncing: false };

interface QueueStatusActions {
  discardRejected: (_operationId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

function useQueueChangeRefresh(refresh: () => Promise<void>): void {
  useEffect(() => subscribeHabitGoblinQueueChanges(() => void refresh()), [refresh]);
}

function useHabitGoblinQueueStatus(): QueueStatus & QueueStatusActions {
  const { isOnline } = useNetworkStatus();
  const [status, setStatus] = useState<QueueStatus>(INITIAL_STATUS);
  const mounted = useRef(true);

  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const refresh = useCallback(async (): Promise<void> => {
    try {
      // Fail before scheduling a state update when auth is unsettled. Besides
      // avoiding UI churn, this ensures an outgoing owner's queue can never
      // flash inside the incoming account's Habits screen.
      captureHabitGoblinQueueScope();
      setStatus((current) => ({ ...current, syncing: isOnline }));
      const result = isOnline ? await drainHabitGoblinQueue() : undefined;
      const pending = (await loadHabitGoblinQueue()).length;
      if (mounted.current) {
        setStatus({ pending, syncing: false, rejected: result?.rejected });
      }
    } catch (error) {
      // Auth/account transitions make the queue intentionally unreadable. The
      // next authenticated render will retry under the settled owner scope.
      if (error instanceof HabitGoblinQueueUnavailableError) {
        if (mounted.current) setStatus(INITIAL_STATUS);
        return;
      }
      if (mounted.current) setStatus((current) => ({ ...current, syncing: false }));
    }
  }, [isOnline]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useQueueChangeRefresh(refresh);

  const discardRejected = useCallback(
    async (operationId: string): Promise<void> => {
      try {
        setStatus((current) => ({ ...current, syncing: true }));
        await discardRejectedHabitGoblinOperation(operationId);
        await refresh();
      } catch (error) {
        if (error instanceof HabitGoblinQueueUnavailableError) {
          if (mounted.current) setStatus(INITIAL_STATUS);
          return;
        }
        if (mounted.current) setStatus((current) => ({ ...current, syncing: false }));
      }
    },
    [refresh],
  );

  return { ...status, discardRejected, refresh };
}

function syncNoticeCopy(pending: number, rejected: boolean): string {
  const noun = pending === 1 ? 'change' : 'changes';
  if (!rejected) return `${pending} habit ${noun} waiting to sync.`;
  return `${pending} habit ${noun} waiting. One change could not be accepted. Check the habit details, then discard that attempt to sync newer changes.`;
}

function syncActionLabel(syncing: boolean, rejected: boolean): string {
  if (syncing) return 'Syncing…';
  return rejected ? 'Discard' : 'Retry';
}

/**
 * Small, self-suppressing bridge between the durable queue and the Habits UI.
 *
 * Reconnecting triggers a FIFO replay. If Habit Goblin still cannot accept the
 * first operation, the notice leaves the queue intact and gives the person an
 * explicit retry instead of silently losing their work.
 */
export function HabitGoblinSyncNotice(): React.JSX.Element | null {
  const { isOnline } = useNetworkStatus();
  const status = useHabitGoblinQueueStatus();

  if (status.pending === 0) return null;
  const rejected = status.rejected;
  const hasRejection = rejected !== undefined;
  const handlePress = (): void => {
    if (rejected) void status.discardRejected(rejected.operationId);
    else void status.refresh();
  };
  return (
    <View style={styles.notice} accessibilityRole="alert" testID="habit-goblin-sync-notice">
      <Text style={styles.copy}>{syncNoticeCopy(status.pending, hasRejection)}</Text>
      {isOnline ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={
            rejected ? 'Discard rejected habit change' : 'Retry syncing habit changes'
          }
          accessibilityState={{ disabled: status.syncing }}
          disabled={status.syncing}
          onPress={handlePress}
          style={[styles.button, status.syncing && styles.disabled]}
          testID={rejected ? 'habit-goblin-sync-discard' : 'habit-goblin-sync-retry'}
        >
          <Text style={styles.buttonText}>{syncActionLabel(status.syncing, hasRejection)}</Text>
        </TouchableOpacity>
      ) : (
        <Text style={styles.offline}>We’ll sync when you’re back online.</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  notice: {
    alignItems: 'center',
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: SPACING.sm,
    justifyContent: 'space-between',
    marginBottom: SPACING.sm,
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs,
  },
  copy: { color: ink.primary, flexShrink: 1 },
  offline: { color: ink.muted, flexShrink: 1 },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
  },
  buttonText: { color: accent.primary, fontWeight: '600' },
  disabled: { opacity: 0.55 },
});
