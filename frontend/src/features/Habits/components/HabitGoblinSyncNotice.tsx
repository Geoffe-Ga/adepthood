import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { drainHabitGoblinQueue } from '../services/habitGoblinOfflineQueue';

import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { accent, ink, radius, SPACING, surface, touchTarget } from '@/design/tokens';
import {
  HabitGoblinQueueUnavailableError,
  captureHabitGoblinQueueScope,
  loadHabitGoblinQueue,
} from '@/storage/habitGoblinQueueStorage';

interface QueueStatus {
  pending: number;
  syncing: boolean;
}

const INITIAL_STATUS: QueueStatus = { pending: 0, syncing: false };

function useHabitGoblinQueueStatus(): QueueStatus & { refresh: () => Promise<void> } {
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
      if (isOnline) await drainHabitGoblinQueue();
      const pending = (await loadHabitGoblinQueue()).length;
      if (mounted.current) setStatus({ pending, syncing: false });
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

  return { ...status, refresh };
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
  const noun = status.pending === 1 ? 'change' : 'changes';
  return (
    <View style={styles.notice} accessibilityRole="alert" testID="habit-goblin-sync-notice">
      <Text style={styles.copy}>
        {status.pending} habit {noun} waiting to sync.
      </Text>
      {isOnline ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Retry syncing habit changes"
          accessibilityState={{ disabled: status.syncing }}
          disabled={status.syncing}
          onPress={() => void status.refresh()}
          style={[styles.button, status.syncing && styles.disabled]}
          testID="habit-goblin-sync-retry"
        >
          <Text style={styles.buttonText}>{status.syncing ? 'Syncing…' : 'Retry'}</Text>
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
    borderRadius: radius.card,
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
