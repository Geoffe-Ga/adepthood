import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { habitGoblin, type HabitGoblinJson } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { accent, colors, ink, radius, SPACING, surface, touchTarget } from '@/design/tokens';
import { drainHabitGoblinQueue } from '@/features/Habits/services/habitGoblinOfflineQueue';
import { subscribeHabitGoblinQueueChanges } from '@/storage/habitGoblinQueueEvents';
import { enqueueHabitGoblinMutation } from '@/storage/habitGoblinQueueStorage';
import { useAccountScope, useActiveUserTransitioning } from '@/storage/useActiveUser';

type HabitState = 'active' | 'paused' | 'archived';
type HabitTransition = 'pause' | 'resume' | 'archive';
type ReviewDecision = 'keep' | 'pause' | 'release';
type EnergyAnswer = 'lighter' | 'steady' | 'draining';
type FrictionAnswer = 'low' | 'manageable' | 'high';

interface AuthoritativeHabit {
  id: string;
  name: string;
  state: HabitState;
}

function isHabitGoblinNotConfigured(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { detail?: unknown; status?: unknown };
  return candidate.status === 503 && candidate.detail === 'habit_goblin_unavailable';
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
          payload: { kind: 'completion', occurred_at: new Date().toISOString() },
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

function useHabitTransition(
  mounted: React.MutableRefObject<boolean>,
  requestVersion: React.MutableRefObject<number>,
  setHabits: React.Dispatch<React.SetStateAction<AuthoritativeHabit[]>>,
  setLoading: React.Dispatch<React.SetStateAction<boolean>>,
  setError: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [changingId, setChangingId] = useState<string | null>(null);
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
        if (updated !== null && mounted.current) {
          // A list request that started before this confirmed write may contain
          // the pre-transition state. Invalidate it before applying the service
          // response so it cannot restore stale lifecycle controls afterward.
          requestVersion.current += 1;
          setHabits((value) => replaceHabit(value, updated));
          setLoading(false);
        }
      } catch {
        if (mounted.current) setError(`Could not ${transition} ${habit.name}.`);
      } finally {
        if (mounted.current) setChangingId(null);
      }
    },
    [mounted, requestVersion, setError, setHabits, setLoading],
  );
  return { changingId, onTransition };
}

function isCurrentRequest(
  mounted: React.MutableRefObject<boolean>,
  version: number,
  requestVersion: React.MutableRefObject<number>,
): boolean {
  return mounted.current && version === requestVersion.current;
}

function useAuthoritativeHabits(isOnline: boolean) {
  const [habits, setHabits] = useState<AuthoritativeHabit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const mounted = useMountedRef();
  const requestVersion = useRef(0);
  const completion = useRecordCompletion(isOnline, mounted, setError);
  const transition = useHabitTransition(mounted, requestVersion, setHabits, setLoading, setError);
  const refresh = useCallback(async (): Promise<void> => {
    if (!isOnline) return setLoading(false);
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const authoritative = await fetchAuthoritativeHabits();
      if (isCurrentRequest(mounted, version, requestVersion)) {
        setEnabled(true);
        setHabits(authoritative);
      }
    } catch (failure) {
      if (!isCurrentRequest(mounted, version, requestVersion)) return;
      if (isHabitGoblinNotConfigured(failure)) {
        setEnabled(false);
        setHabits([]);
      } else {
        setError('Authoritative habits are unavailable right now.');
      }
    } finally {
      if (isCurrentRequest(mounted, version, requestVersion)) setLoading(false);
    }
  }, [isOnline, mounted]);
  useEffect(() => void refresh(), [refresh]);
  useEffect(
    () =>
      subscribeHabitGoblinQueueChanges((change) => {
        if (change.authoritativeChanged) void refresh();
      }),
    [refresh],
  );
  return { habits, loading, error, enabled, refresh, ...transition, ...completion };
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

interface ReviewFormProps {
  habit: AuthoritativeHabit;
  isOnline: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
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
        <Text accessibilityLiveRegion="polite" style={styles.note}>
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

const ENERGY_CHOICES: readonly EnergyAnswer[] = ['lighter', 'steady', 'draining'];
const FRICTION_CHOICES: readonly FrictionAnswer[] = ['low', 'manageable', 'high'];
const DECISION_CHOICES: readonly ReviewDecision[] = ['keep', 'pause', 'release'];

interface ChoiceGroupProps<T extends string> {
  accessibilityPrefix: string;
  disabled: boolean;
  onSelect: (_value: T) => void;
  selected: T | null;
  values: readonly T[];
}

function ChoiceGroup<T extends string>(props: ChoiceGroupProps<T>): React.JSX.Element {
  return (
    <View accessibilityRole="radiogroup" style={styles.actions}>
      {props.values.map((value) => {
        const checked = props.selected === value;
        return (
          <TouchableOpacity
            key={value}
            accessibilityRole="radio"
            accessibilityLabel={`${props.accessibilityPrefix} ${value}`}
            accessibilityState={{ checked, disabled: props.disabled }}
            disabled={props.disabled}
            onPress={() => props.onSelect(value)}
            style={[
              styles.choice,
              checked && styles.choiceSelected,
              props.disabled && styles.disabled,
            ]}
          >
            <Text style={styles.actionText}>{value}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

async function saveReviewMutation(
  habitId: string,
  isOnline: boolean,
  energy: EnergyAnswer,
  friction: FrictionAnswer,
  decision: ReviewDecision,
): Promise<boolean> {
  await enqueueHabitGoblinMutation({
    kind: 'create_review',
    habit_id: habitId,
    payload: {
      energy_answer: energy,
      friction_answer: friction,
      decision,
      reviewed_at: new Date().toISOString(),
    },
  });
  const drain = isOnline ? await drainHabitGoblinQueue() : null;
  return drain !== null && drain.remaining === 0;
}

function useReviewDraft(
  habit: AuthoritativeHabit,
  isOnline: boolean,
  onSaved: () => Promise<void>,
) {
  const [energy, setEnergy] = useState<EnergyAnswer | null>(null);
  const [friction, setFriction] = useState<FrictionAnswer | null>(null);
  const [decision, setDecision] = useState<ReviewDecision | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'saved' | 'queued' | null>(null);

  const save = useCallback(async (): Promise<void> => {
    if (energy === null || friction === null || decision === null) {
      setError('Choose an energy, friction, and decision answer.');
      return;
    }
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const saved = await saveReviewMutation(habit.id, isOnline, energy, friction, decision);
      setStatus(saved ? 'saved' : 'queued');
      if (saved) await onSaved();
    } catch {
      setError(`Could not save a review for ${habit.name}.`);
    } finally {
      setSaving(false);
    }
  }, [decision, energy, friction, habit.id, habit.name, isOnline, onSaved]);

  return {
    decision,
    energy,
    error,
    friction,
    save,
    saving,
    setDecision,
    setEnergy,
    setFriction,
    status,
  };
}

type ReviewDraft = ReturnType<typeof useReviewDraft>;

function ReviewQuestions({ draft }: { draft: ReviewDraft }): React.JSX.Element {
  return (
    <>
      <Text style={styles.label}>How did your energy feel?</Text>
      <ChoiceGroup
        accessibilityPrefix="Energy felt"
        disabled={draft.saving}
        onSelect={draft.setEnergy}
        selected={draft.energy}
        values={ENERGY_CHOICES}
      />
      <Text style={styles.label}>How much friction did you notice?</Text>
      <ChoiceGroup
        accessibilityPrefix="Friction felt"
        disabled={draft.saving}
        onSelect={draft.setFriction}
        selected={draft.friction}
        values={FRICTION_CHOICES}
      />
      <Text style={styles.label}>What do you choose?</Text>
      <ChoiceGroup
        accessibilityPrefix="Decision"
        disabled={draft.saving}
        onSelect={draft.setDecision}
        selected={draft.decision}
        values={DECISION_CHOICES}
      />
    </>
  );
}

function ReviewForm({ habit, isOnline, onClose, onSaved }: ReviewFormProps): React.JSX.Element {
  const draft = useReviewDraft(habit, isOnline, onSaved);
  return (
    <View style={styles.form} testID={`habit-goblin-review-form-${habit.id}`}>
      <Text style={styles.formHeading}>Review {habit.name}</Text>
      <ReviewQuestions draft={draft} />
      <Text style={styles.note}>
        Release archives this experiment. This queue stores only these choices, not private
        reflection.
      </Text>
      {draft.error !== null && (
        <Text accessibilityRole="alert" style={styles.error}>
          {draft.error}
        </Text>
      )}
      {draft.status !== null && (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          Review {draft.status === 'saved' ? 'saved' : 'queued for sync'}.
        </Text>
      )}
      <View style={styles.actions}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Save review for ${habit.name}`}
          accessibilityState={{ disabled: draft.saving }}
          disabled={draft.saving}
          onPress={() => void draft.save()}
          style={[styles.action, draft.saving && styles.disabled]}
        >
          <Text style={styles.actionText}>Save review</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Close review form for ${habit.name}`}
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
  reviewOpen: boolean;
  onOpenReminder: (_habitId: string) => void;
  onOpenReview: (_habitId: string) => void;
  onCloseReminder: () => void;
  onCloseReview: () => void;
  onReviewSaved: () => Promise<void>;
  onTransition: HabitActionsProps['onTransition'];
  onComplete: HabitActionsProps['onComplete'];
}

function HabitReviewActions(
  props: Pick<HabitCardProps, 'habit' | 'onOpenReminder' | 'onOpenReview'>,
) {
  if (props.habit.state === 'archived') return null;
  return (
    <>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Add reminder for ${props.habit.name}`}
        onPress={() => props.onOpenReminder(props.habit.id)}
        style={styles.action}
      >
        <Text style={styles.actionText}>Reminder</Text>
      </TouchableOpacity>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Review ${props.habit.name}`}
        onPress={() => props.onOpenReview(props.habit.id)}
        style={styles.action}
      >
        <Text style={styles.actionText}>Review</Text>
      </TouchableOpacity>
    </>
  );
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
        <View style={styles.habitActionTray} testID={`habit-goblin-actions-${habit.id}`}>
          <HabitActions
            habit={habit}
            lifecycleDisabled={!props.isOnline || busy}
            eventDisabled={busy}
            onTransition={props.onTransition}
            onComplete={props.onComplete}
          />
          <HabitReviewActions
            habit={habit}
            onOpenReminder={props.onOpenReminder}
            onOpenReview={props.onOpenReview}
          />
        </View>
      </View>
      {props.reminderOpen && (
        <ReminderForm habit={habit} isOnline={props.isOnline} onClose={props.onCloseReminder} />
      )}
      {props.reviewOpen && (
        <ReviewForm
          habit={habit}
          isOnline={props.isOnline}
          onClose={props.onCloseReview}
          onSaved={props.onReviewSaved}
        />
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
function ScopedHabitGoblinAuthoritativePanel(): React.JSX.Element | null {
  const { isOnline } = useNetworkStatus();
  const state = useAuthoritativeHabits(isOnline);
  const [openForm, setOpenForm] = useState<{
    habitId: string;
    kind: 'reminder' | 'review';
  } | null>(null);

  if (!state.enabled) return null;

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
          reminderOpen={openForm?.kind === 'reminder' && openForm.habitId === habit.id}
          reviewOpen={openForm?.kind === 'review' && openForm.habitId === habit.id}
          onOpenReminder={(habitId) => setOpenForm({ habitId, kind: 'reminder' })}
          onOpenReview={(habitId) => setOpenForm({ habitId, kind: 'review' })}
          onCloseReminder={() => setOpenForm(null)}
          onCloseReview={() => setOpenForm(null)}
          onReviewSaved={state.refresh}
          onTransition={state.onTransition}
          onComplete={state.onComplete}
        />
      ))}
    </View>
  );
}

/**
 * Bind every authoritative read, form, and in-flight mutation to one account epoch.
 *
 * Account cleanup announces its transition before replacing the active owner. The
 * wrapper disappears on that first announcement, which immediately removes the
 * departing owner's records and unmounts the scoped request guards. The epoch key
 * then gives the incoming owner a fresh panel even for A -> B -> A transitions or
 * same-owner reauthentication, so an obsolete response cannot repopulate it.
 */
export function HabitGoblinAuthoritativePanel(): React.JSX.Element | null {
  const scope = useAccountScope();
  const transitioning = useActiveUserTransitioning();

  if (scope.owner === null || transitioning) return null;

  return <ScopedHabitGoblinAuthoritativePanel key={`${scope.owner}:${scope.epoch}`} />;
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
    alignItems: 'stretch',
    gap: SPACING.sm,
  },
  habitCopy: { alignSelf: 'stretch' },
  habitActionTray: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.xs,
  },
  name: { color: ink.primary, fontWeight: '600' },
  state: { color: ink.muted, textTransform: 'capitalize' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs },
  action: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
  },
  actionText: { color: accent.primary, fontWeight: '600' },
  choice: {
    alignItems: 'center',
    borderColor: surface.hairline,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
  },
  choiceSelected: { backgroundColor: surface.sunken, borderColor: accent.primary },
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
