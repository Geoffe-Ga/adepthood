import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { habitGoblin, type HabitGoblinJson } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { accent, colors, ink, radius, SPACING, surface, touchTarget } from '@/design/tokens';

type HabitState = 'active' | 'paused' | 'archived';
type HabitTransition = 'pause' | 'resume' | 'archive';

interface AuthoritativeHabit {
  id: string;
  name: string;
  state: HabitState;
}

function asAuthoritativeHabit(value: HabitGoblinJson): AuthoritativeHabit | null {
  const { id, name, state } = value;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    (state !== 'active' && state !== 'paused' && state !== 'archived')
  ) {
    return null;
  }
  return { id, name, state };
}

function transitionHabitFrom(value: HabitGoblinJson): AuthoritativeHabit | null {
  const nested = value.habit;
  return nested !== null && typeof nested === 'object' && !Array.isArray(nested)
    ? asAuthoritativeHabit(nested as HabitGoblinJson)
    : null;
}

function transitionLabel(transition: HabitTransition): string {
  if (transition === 'pause') return 'Pause';
  if (transition === 'resume') return 'Resume';
  return 'Archive';
}

async function fetchAuthoritativeHabits(): Promise<AuthoritativeHabit[]> {
  const response = await habitGoblin.listHabits();
  return response
    .map(asAuthoritativeHabit)
    .filter((habit): habit is AuthoritativeHabit => habit !== null);
}

function replaceHabit(
  current: AuthoritativeHabit[],
  updated: AuthoritativeHabit,
): AuthoritativeHabit[] {
  return current.map((item) => (item.id === updated.id ? updated : item));
}

function useMountedRef(): React.MutableRefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

function useAuthoritativeHabits(isOnline: boolean) {
  const [habits, setHabits] = useState<AuthoritativeHabit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [changingId, setChangingId] = useState<string | null>(null);
  const mounted = useMountedRef();
  const refresh = useCallback(async (): Promise<void> => {
    if (!isOnline) return setLoading(false);
    setLoading(true);
    setError(null);
    try {
      const authoritative = await fetchAuthoritativeHabits();
      if (mounted.current) setHabits(authoritative);
    } catch {
      if (mounted.current) setError('Authoritative habits are unavailable right now.');
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [isOnline, mounted]);
  useEffect(() => void refresh(), [refresh]);
  const onTransition = useCallback(
    async (habit: AuthoritativeHabit, transition: HabitTransition): Promise<void> => {
      setChangingId(habit.id);
      setError(null);
      try {
        const result = await habitGoblin.transitionHabit(
          habit.id,
          transition,
          new Date().toISOString(),
        );
        const updated = transitionHabitFrom(result);
        if (updated !== null && mounted.current) setHabits((value) => replaceHabit(value, updated));
      } catch {
        if (mounted.current) setError(`Could not ${transition} ${habit.name}.`);
      } finally {
        if (mounted.current) setChangingId(null);
      }
    },
    [mounted],
  );
  return { habits, loading, error, changingId, refresh, onTransition };
}

interface HabitActionsProps {
  habit: AuthoritativeHabit;
  disabled: boolean;
  onTransition: (_habit: AuthoritativeHabit, _transition: HabitTransition) => Promise<void>;
}

interface PanelStatusProps {
  isOnline: boolean;
  loading: boolean;
  error: string | null;
  isEmpty: boolean;
}

function PanelStatus({ isOnline, loading, error, isEmpty }: PanelStatusProps) {
  return (
    <>
      {!isOnline && <Text style={styles.note}>Lifecycle controls are available online only.</Text>}
      {loading && <Text style={styles.note}>Loading authoritative habits…</Text>}
      {error !== null && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
      {!loading && isEmpty && error === null && (
        <Text style={styles.note}>No Habit Goblin experiments yet.</Text>
      )}
    </>
  );
}

function HabitActions({ habit, disabled, onTransition }: HabitActionsProps): React.JSX.Element {
  const primary: HabitTransition | null =
    habit.state === 'active' ? 'pause' : habit.state === 'paused' ? 'resume' : null;
  const actions = primary === null ? [] : [primary, 'archive' as const];
  return (
    <View style={styles.actions}>
      {actions.map((transition) => (
        <TouchableOpacity
          key={transition}
          accessibilityRole="button"
          accessibilityLabel={`${transitionLabel(transition)} ${habit.name}`}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => void onTransition(habit, transition)}
          style={[styles.action, disabled && styles.disabled]}
        >
          <Text style={styles.actionText}>{transitionLabel(transition)}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

/**
 * Thin online-only controls for Habit Goblin's authoritative records.
 *
 * Lifecycle policy remains in Habit Goblin. These commands intentionally stay
 * out of the offline queue until the owning service gives transitions durable
 * idempotency receipts.
 */
export function HabitGoblinAuthoritativePanel(): React.JSX.Element {
  const { isOnline } = useNetworkStatus();
  const state = useAuthoritativeHabits(isOnline);

  return (
    <View style={styles.panel} testID="habit-goblin-authoritative-panel">
      <View style={styles.headingRow}>
        <View style={styles.headingCopy}>
          <Text accessibilityRole="header" style={styles.heading}>
            Habit experiments
          </Text>
          <Text style={styles.subheading}>Authoritative state from Habit Goblin.</Text>
        </View>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Refresh authoritative habits"
          accessibilityState={{ disabled: state.loading || !isOnline }}
          disabled={state.loading || !isOnline}
          onPress={() => void state.refresh()}
          style={[styles.action, (state.loading || !isOnline) && styles.disabled]}
        >
          <Text style={styles.actionText}>Refresh</Text>
        </TouchableOpacity>
      </View>
      <PanelStatus
        isOnline={isOnline}
        loading={state.loading}
        error={state.error}
        isEmpty={state.habits.length === 0}
      />
      {state.habits.map((habit) => (
        <View key={habit.id} style={styles.habit} testID={`habit-goblin-habit-${habit.id}`}>
          <View style={styles.habitCopy}>
            <Text style={styles.name}>{habit.name}</Text>
            <Text style={styles.state}>{habit.state}</Text>
          </View>
          <HabitActions
            habit={habit}
            disabled={!isOnline || state.changingId === habit.id}
            onTransition={state.onTransition}
          />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    gap: SPACING.sm,
    marginBottom: SPACING.md,
    padding: SPACING.md,
  },
  headingRow: { alignItems: 'center', flexDirection: 'row', gap: SPACING.sm },
  headingCopy: { flex: 1 },
  heading: { color: ink.primary, fontSize: 18, fontWeight: '600' },
  subheading: { color: ink.muted, marginTop: SPACING.xs },
  habit: {
    alignItems: 'center',
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: SPACING.sm,
    paddingTop: SPACING.sm,
  },
  habitCopy: { flex: 1 },
  name: { color: ink.primary, fontWeight: '600' },
  state: { color: ink.muted, textTransform: 'capitalize' },
  actions: { flexDirection: 'row', gap: SPACING.xs },
  action: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
  },
  actionText: { color: accent.primary, fontWeight: '600' },
  disabled: { opacity: 0.55 },
  note: { color: ink.muted },
  error: { color: colors.danger },
});
