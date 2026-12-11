import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { habitGoblin, type HabitGoblinJson } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { accent, colors, ink, radius, SPACING, surface, touchTarget } from '@/design/tokens';
import { drainHabitGoblinQueue } from '@/features/Habits/services/habitGoblinOfflineQueue';
import { enqueueHabitGoblinMutation } from '@/storage/habitGoblinQueueStorage';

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

function useRecordCompletion(
  isOnline: boolean,
  mounted: React.MutableRefObject<boolean>,
  setError: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const onComplete = useCallback(
    async (habit: AuthoritativeHabit): Promise<void> => {
      setRecordingId(habit.id);
      setError(null);
      try {
        await enqueueHabitGoblinMutation({
          kind: 'create_event',
          habit_id: habit.id,
          payload: { kind: 'completed', observed_at: new Date().toISOString() },
        });
        if (isOnline) await drainHabitGoblinQueue();
      } catch {
        if (mounted.current) setError(`Could not record ${habit.name}.`);
      } finally {
        if (mounted.current) setRecordingId(null);
      }
    },
    [isOnline, mounted, setError],
  );
  return { recordingId, onComplete };
}

function useAuthoritativeHabits(isOnline: boolean) {
  const [habits, setHabits] = useState<AuthoritativeHabit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [changingId, setChangingId] = useState<string | null>(null);
  const mounted = useMountedRef();
  const completion = useRecordCompletion(isOnline, mounted, setError);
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
  return { habits, loading, error, changingId, refresh, onTransition, ...completion };
}

interface HabitActionsProps {
  habit: AuthoritativeHabit;
  lifecycleDisabled: boolean;
  eventDisabled: boolean;
  onTransition: (_habit: AuthoritativeHabit, _transition: HabitTransition) => Promise<void>;
  onComplete: (_habit: AuthoritativeHabit) => Promise<void>;
}

interface ReminderFormProps {
  habit: AuthoritativeHabit;
  isOnline: boolean;
  onClose: () => void;
}

const LOCAL_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const IANA_TIMEZONE = /^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)$/;

function useReminderDraft(habit: AuthoritativeHabit, isOnline: boolean) {
  const [localTime, setLocalTime] = useState('');
  const [timezone, setTimezone] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'saved' | 'queued' | null>(null);

  const save = useCallback(async (): Promise<void> => {
    const normalizedTimezone = timezone.trim();
    if (!LOCAL_TIME.test(localTime) || !IANA_TIMEZONE.test(normalizedTimezone)) {
      setError('Use a 24-hour time like 07:30 and enter an IANA timezone.');
      return;
    }
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      await enqueueHabitGoblinMutation({
        kind: 'create_reminder',
        habit_id: habit.id,
        payload: { local_time: `${localTime}:00`, timezone: normalizedTimezone },
      });
      const drain = isOnline ? await drainHabitGoblinQueue() : null;
      setStatus(drain !== null && drain.remaining === 0 ? 'saved' : 'queued');
    } catch {
      setError(`Could not save a reminder for ${habit.name}.`);
    } finally {
      setSaving(false);
    }
  }, [habit.id, habit.name, isOnline, localTime, timezone]);
  return { localTime, setLocalTime, timezone, setTimezone, saving, error, status, save };
}

interface ReminderInputsProps {
  habitName: string;
  localTime: string;
  timezone: string;
  saving: boolean;
  setLocalTime: (_value: string) => void;
  setTimezone: (_value: string) => void;
}

function ReminderInputs(props: ReminderInputsProps): React.JSX.Element {
  return (
    <>
      <Text style={styles.label}>Time (24-hour)</Text>
      <TextInput
        accessibilityLabel={`Reminder time for ${props.habitName}`}
        autoCapitalize="none"
        editable={!props.saving}
        onChangeText={props.setLocalTime}
        placeholder="07:30"
        style={styles.input}
        value={props.localTime}
      />
      <Text style={styles.label}>Timezone</Text>
      <TextInput
        accessibilityLabel={`Reminder timezone for ${props.habitName}`}
        autoCapitalize="none"
        editable={!props.saving}
        onChangeText={props.setTimezone}
        placeholder="America/Los_Angeles"
        style={styles.input}
        value={props.timezone}
      />
    </>
  );
}

function ReminderForm({ habit, isOnline, onClose }: ReminderFormProps): React.JSX.Element {
  const draft = useReminderDraft(habit, isOnline);

  return (
    <View style={styles.form} testID={`habit-goblin-reminder-form-${habit.id}`}>
      <Text style={styles.formHeading}>Reminder for {habit.name}</Text>
      <ReminderInputs habitName={habit.name} {...draft} />
      {draft.error !== null && (
        <Text accessibilityRole="alert" style={styles.error}>
          {draft.error}
        </Text>
      )}
      {draft.status !== null && (
        <Text accessibilityRole="status" style={styles.note}>
          Reminder {draft.status === 'saved' ? 'saved' : 'queued for sync'}.
        </Text>
      )}
      <View style={styles.actions}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Save reminder for ${habit.name}`}
          accessibilityState={{ disabled: draft.saving }}
          disabled={draft.saving}
          onPress={() => void draft.save()}
          style={[styles.action, draft.saving && styles.disabled]}
        >
          <Text style={styles.actionText}>Save reminder</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Close reminder form for ${habit.name}`}
          disabled={draft.saving}
          onPress={onClose}
          style={[styles.action, draft.saving && styles.disabled]}
        >
          <Text style={styles.actionText}>Close</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

interface HabitCardProps {
  habit: AuthoritativeHabit;
  isOnline: boolean;
  changingId: string | null;
  recordingId: string | null;
  reminderOpen: boolean;
  onOpenReminder: (_habitId: string) => void;
  onCloseReminder: () => void;
  onTransition: HabitActionsProps['onTransition'];
  onComplete: HabitActionsProps['onComplete'];
}

function HabitCard(props: HabitCardProps): React.JSX.Element {
  const { habit } = props;
  const busy = props.changingId === habit.id || props.recordingId === habit.id;
  return (
    <View style={styles.habit} testID={`habit-goblin-habit-${habit.id}`}>
      <View style={styles.habitRow}>
        <View style={styles.habitCopy}>
          <Text style={styles.name}>{habit.name}</Text>
          <Text style={styles.state}>{habit.state}</Text>
        </View>
        <HabitActions
          habit={habit}
          lifecycleDisabled={!props.isOnline || busy}
          eventDisabled={busy}
          onTransition={props.onTransition}
          onComplete={props.onComplete}
        />
        {habit.state !== 'archived' && (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={`Add reminder for ${habit.name}`}
            onPress={() => props.onOpenReminder(habit.id)}
            style={styles.action}
          >
            <Text style={styles.actionText}>Reminder</Text>
          </TouchableOpacity>
        )}
      </View>
      {props.reminderOpen && (
        <ReminderForm habit={habit} isOnline={props.isOnline} onClose={props.onCloseReminder} />
      )}
    </View>
  );
}

function PanelHeader({ disabled, refresh }: { disabled: boolean; refresh: () => Promise<void> }) {
  return (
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
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => void refresh()}
        style={[styles.action, disabled && styles.disabled]}
      >
        <Text style={styles.actionText}>Refresh</Text>
      </TouchableOpacity>
    </View>
  );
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

function HabitActions({
  habit,
  lifecycleDisabled,
  eventDisabled,
  onTransition,
  onComplete,
}: HabitActionsProps): React.JSX.Element {
  const primary: HabitTransition | null =
    habit.state === 'active' ? 'pause' : habit.state === 'paused' ? 'resume' : null;
  const actions = primary === null ? [] : [primary, 'archive' as const];
  return (
    <View style={styles.actions}>
      {habit.state === 'active' && (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Mark ${habit.name} done`}
          accessibilityState={{ disabled: eventDisabled }}
          disabled={eventDisabled}
          onPress={() => void onComplete(habit)}
          style={[styles.action, eventDisabled && styles.disabled]}
        >
          <Text style={styles.actionText}>Done</Text>
        </TouchableOpacity>
      )}
      {actions.map((transition) => (
        <TouchableOpacity
          key={transition}
          accessibilityRole="button"
          accessibilityLabel={`${transitionLabel(transition)} ${habit.name}`}
          accessibilityState={{ disabled: lifecycleDisabled }}
          disabled={lifecycleDisabled}
          onPress={() => void onTransition(habit, transition)}
          style={[styles.action, lifecycleDisabled && styles.disabled]}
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
  const [reminderHabitId, setReminderHabitId] = useState<string | null>(null);

  return (
    <View style={styles.panel} testID="habit-goblin-authoritative-panel">
      <PanelHeader disabled={state.loading || !isOnline} refresh={state.refresh} />
      <PanelStatus
        isOnline={isOnline}
        loading={state.loading}
        error={state.error}
        isEmpty={state.habits.length === 0}
      />
      {state.habits.map((habit) => (
        <HabitCard
          key={habit.id}
          habit={habit}
          isOnline={isOnline}
          changingId={state.changingId}
          recordingId={state.recordingId}
          reminderOpen={reminderHabitId === habit.id}
          onOpenReminder={setReminderHabitId}
          onCloseReminder={() => setReminderHabitId(null)}
          onTransition={state.onTransition}
          onComplete={state.onComplete}
        />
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
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: SPACING.sm,
    paddingTop: SPACING.sm,
  },
  habitRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: SPACING.sm,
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
  form: { gap: SPACING.xs, paddingBottom: SPACING.xs },
  formHeading: { color: ink.primary, fontWeight: '600' },
  label: { color: ink.muted },
  input: {
    borderColor: surface.hairline,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    color: ink.primary,
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
  },
});
