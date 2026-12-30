/**
 * ``ReturnHabitsMoments`` — the Return's two moments on the Habits screen (#3953).
 *
 * 1. **Triage.** While the server says a running arc's triage is ``pending``,
 *    the same ``HabitTriageCard`` the Notification Center shows opens here in a
 *    sheet. "Not now" sets it aside on every device; from then on a quiet
 *    notice offers it back and nothing opens by itself.
 * 2. **Re-weigh.** Once the Return has ended (finished or relaunched), the
 *    habits marked "Re-weigh later" open once in ``ReturnRescoreSheet``; after a
 *    "not now" a quiet notice offers it back. Saving updates each changed habit
 *    through the screen's own habit update, settles the marks, and can hand on
 *    to the habit re-order.
 *
 * The Return state is re-read each time the screen regains focus.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import HabitTriageCard from './HabitTriageCard';
import {
  RETURN_RESCORE_OPEN,
  RETURN_RESCORE_OPEN_A11Y,
  RETURN_RESCORE_SAVE_ERROR,
  RETURN_TRIAGE_OPEN,
  RETURN_TRIAGE_OPEN_A11Y,
  RETURN_TRIAGE_SCRIM_A11Y,
  RETURN_TRIAGE_WAITING,
  buildReturnRescoreWaiting,
} from './returnCopy';
import ReturnRescoreSheet, { type RescoreDraft } from './ReturnRescoreSheet';
import { useMettaReturn, type UseMettaReturnResult } from './useMettaReturn';

import type { HabitTriageAnswer } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  journalLayout,
  spacing,
  touchTarget,
} from '@/design/tokens';
import type { Habit } from '@/features/Habits/Habits.types';
import JournalModalShell from '@/features/Journal/JournalModalShell';

export interface ReturnHabitsMomentsProps {
  /** The habit list as the screen holds it. */
  habits: readonly Habit[];
  /** The screen's own habit update (optimistic, queued, retried). */
  onUpdateHabit: (_habit: Habit) => void;
  onOpenReorder: () => void;
  /** Re-read the habit list: lock and let go change it on the server. */
  onHabitsChanged: () => void;
  /** Subscribe to the screen regaining focus; returns the unsubscribe. */
  addFocusListener?: (_listener: () => void) => () => void;
}

/**
 * A counter that moves each time the screen regains focus. Not the shared
 * ``useFocusRefreshKey``: that one needs a navigation context, and the Habits
 * screen takes ``navigation`` as optional and renders without one in its tests,
 * so the screen hands its own focus subscription in instead.
 */
function useFocusRefreshKey(addFocusListener?: ReturnHabitsMomentsProps['addFocusListener']) {
  const [refreshKey, setRefreshKey] = useState(0);
  const bump = useCallback((): void => setRefreshKey((key) => key + 1), []);
  useEffect(() => addFocusListener?.(bump), [addFocusListener, bump]);
  return refreshKey;
}

/** The triage sheet: asked by the server, or reopened from the quiet notice. */
function useTriageMoment(metta: UseMettaReturnResult, onHabitsChanged: () => void) {
  const [reopened, setReopened] = useState(false);
  const open = metta.triageVisible || (reopened && metta.triageDeferred);
  const answer = useCallback(
    async (next: HabitTriageAnswer): Promise<void> => {
      if (await metta.answerTriage(next)) {
        setReopened(false);
        onHabitsChanged();
      }
    },
    [metta, onHabitsChanged],
  );
  const defer = useCallback((): void => {
    setReopened(false);
    if (metta.triageVisible) void metta.deferTriage();
  }, [metta]);
  return { open, answer, defer, reopen: () => setReopened(true) };
}

/** Write each changed habit's energy through the screen's update; return them all. */
function applyDrafts(
  drafts: readonly RescoreDraft[],
  marked: readonly Habit[],
  onUpdateHabit: (_habit: Habit) => void,
): number[] {
  for (const draft of drafts) {
    const current = marked.find((h) => h.id === draft.habitId);
    if (!current) continue;
    if (current.energy_cost === draft.energyCost && current.energy_return === draft.energyReturn)
      continue;
    onUpdateHabit({
      ...current,
      energy_cost: draft.energyCost,
      energy_return: draft.energyReturn,
    });
  }
  return drafts.map((d) => d.habitId);
}

/** The re-weigh sheet: opens once when the Return has ended, then only on request. */
function useRescoreMoment(metta: UseMettaReturnResult, props: ReturnHabitsMomentsProps) {
  const { habits, onUpdateHabit, onOpenReorder } = props;
  const ended = metta.arc === null || metta.arc.complete;
  const ids = metta.rescoreHabitIds;
  const marked = useMemo(() => habits.filter((h) => ids.includes(h.id)), [habits, ids]);
  const waiting = ended && marked.length > 0;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offered = useRef(false);
  useEffect(() => {
    if (waiting && !offered.current) {
      offered.current = true;
      setOpen(true);
    }
  }, [waiting]);
  const save = useCallback(
    async (drafts: RescoreDraft[], reorder: boolean): Promise<void> => {
      setPending(true);
      setError(null);
      try {
        await metta.settleRescore(applyDrafts(drafts, marked, onUpdateHabit));
        setOpen(false);
        if (reorder) onOpenReorder();
      } catch {
        setError(RETURN_RESCORE_SAVE_ERROR);
      } finally {
        setPending(false);
      }
    },
    [metta, marked, onUpdateHabit, onOpenReorder],
  );
  return { waiting, marked, open: open && waiting, pending, error, save, setOpen };
}

/** A quiet line with one way in: never a nudge, only an offer. */
function QuietNotice({
  testID,
  text,
  action,
  actionA11y,
  onOpen,
}: {
  testID: string;
  text: string;
  action: string;
  actionA11y: string;
  onOpen: () => void;
}): React.JSX.Element {
  return (
    <View style={styles.notice} testID={`${testID}-notice`}>
      <Text style={styles.noticeText}>{text}</Text>
      <TouchableOpacity
        style={styles.noticeAction}
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={actionA11y}
        testID={`${testID}-open`}
      >
        <Text style={styles.noticeActionText}>{action}</Text>
      </TouchableOpacity>
    </View>
  );
}

/** The two quiet notices: a set-aside triage, and habits waiting to be weighed. */
function ReturnHabitsNotices({
  triageWaiting,
  rescoreWaiting,
  rescoreCount,
  onOpenTriage,
  onOpenRescore,
}: {
  triageWaiting: boolean;
  rescoreWaiting: boolean;
  rescoreCount: number;
  onOpenTriage: () => void;
  onOpenRescore: () => void;
}): React.JSX.Element {
  return (
    <>
      {triageWaiting ? (
        <QuietNotice
          testID="return-habits-triage"
          text={RETURN_TRIAGE_WAITING}
          action={RETURN_TRIAGE_OPEN}
          actionA11y={RETURN_TRIAGE_OPEN_A11Y}
          onOpen={onOpenTriage}
        />
      ) : null}
      {rescoreWaiting ? (
        <QuietNotice
          testID="return-habits-rescore"
          text={buildReturnRescoreWaiting(rescoreCount)}
          action={RETURN_RESCORE_OPEN}
          actionA11y={RETURN_RESCORE_OPEN_A11Y}
          onOpen={onOpenRescore}
        />
      ) : null}
    </>
  );
}

/** The triage in a sheet, framed by the journal's modal shell. */
function TriageSheet({
  metta,
  triage,
}: {
  metta: UseMettaReturnResult;
  triage: ReturnType<typeof useTriageMoment>;
}): React.JSX.Element {
  return (
    <JournalModalShell
      visible={triage.open}
      onDismiss={triage.defer}
      scrimTestID="return-habits-triage-scrim"
      scrimLabel={RETURN_TRIAGE_SCRIM_A11Y}
      modalTestID="return-habits-triage-sheet"
      cardStyle={styles.measure}
    >
      {triage.open ? (
        <ScrollView>
          <HabitTriageCard
            bare
            pending={metta.triagePending}
            error={metta.triageError}
            onAnswer={(answer) => void triage.answer(answer)}
            onDefer={triage.defer}
          />
        </ScrollView>
      ) : null}
    </JournalModalShell>
  );
}

function ReturnHabitsMoments(props: ReturnHabitsMomentsProps): React.JSX.Element {
  const refreshKey = useFocusRefreshKey(props.addFocusListener);
  const metta = useMettaReturn({ refreshKey });
  const triage = useTriageMoment(metta, props.onHabitsChanged);
  const rescore = useRescoreMoment(metta, props);
  return (
    <>
      <ReturnHabitsNotices
        triageWaiting={metta.triageDeferred && !triage.open}
        rescoreWaiting={rescore.waiting && !rescore.open}
        rescoreCount={rescore.marked.length}
        onOpenTriage={triage.reopen}
        onOpenRescore={() => rescore.setOpen(true)}
      />
      <TriageSheet metta={metta} triage={triage} />
      <ReturnRescoreSheet
        visible={rescore.open}
        habits={rescore.marked}
        pending={rescore.pending}
        error={rescore.error}
        onSave={(drafts, reorder) => void rescore.save(drafts, reorder)}
        onDefer={() => rescore.setOpen(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  measure: {
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth,
    maxHeight: '90%',
    alignSelf: 'center',
  },
  notice: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing(1),
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    marginBottom: spacing(1),
    borderRadius: BORDER_RADIUS.sm,
    borderWidth: 1,
    borderColor: colors.paper.hairline,
    backgroundColor: colors.paper.background,
  },
  noticeText: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
    flexShrink: 1,
  },
  noticeAction: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noticeActionText: {
    ...editorialType.action,
    color: colors.tier.clear,
  },
});

export default ReturnHabitsMoments;
