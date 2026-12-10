/**
 * ``HabitTriageCard`` — the one habit triage asked on entering the Return (#3953).
 *
 * Every unlocked habit is listed with four declinable choices: Keep (the
 * default), Rest (locked until the program reaches it again), Let go (set down
 * for good, history kept) and Re-weigh later (its energy asked afresh when the
 * Return ends). "Done" carries the choices out — all Keep is a whole answer —
 * and "Not now" sets the question aside. The Notification Center and the
 * Habits screen both show this same card, so there is one triage, not two.
 *
 * Presentational apart from reading the habit list; tokens only.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View, type TouchableOpacityProps } from 'react-native';

import {
  RETURN_TRIAGE_BODY,
  RETURN_TRIAGE_DEFER,
  RETURN_TRIAGE_DEFER_A11Y,
  RETURN_TRIAGE_DONE,
  RETURN_TRIAGE_DONE_A11Y,
  RETURN_TRIAGE_EMPTY,
  RETURN_TRIAGE_HEADING,
  RETURN_TRIAGE_KEEP,
  RETURN_TRIAGE_LEGEND,
  RETURN_TRIAGE_LET_GO,
  RETURN_TRIAGE_LOAD_ERROR,
  RETURN_TRIAGE_LOCK,
  RETURN_TRIAGE_RESCORE,
  buildReturnTriageChoiceA11y,
} from './returnCopy';

import { habits } from '@/api';
import type { ApiHabitWithGoals, HabitTriageAnswer } from '@/api';
import { webRadioSpace, webRadioState } from '@/components/webAria';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  paperShadow,
  spacing,
  touchTarget,
} from '@/design/tokens';

export type TriageChoice = 'keep' | 'lock' | 'letGo' | 'rescore';

const CHOICES: readonly { choice: TriageChoice; label: string }[] = [
  { choice: 'keep', label: RETURN_TRIAGE_KEEP },
  { choice: 'lock', label: RETURN_TRIAGE_LOCK },
  { choice: 'letGo', label: RETURN_TRIAGE_LET_GO },
  { choice: 'rescore', label: RETURN_TRIAGE_RESCORE },
];

export interface HabitTriageCardProps {
  /** True while an answer or a "not now" is on its way; Done waits for it. */
  pending: boolean;
  /** A save error to show above the actions, or null. */
  error: string | null;
  onAnswer: (_answer: HabitTriageAnswer) => void;
  onDefer: () => void;
  /** Drop the card chrome when a modal already frames it (the Habits screen). */
  bare?: boolean;
}

/** Gather the habits into the three buckets the server takes; Keep is none of them. */
export function answerFrom(choices: Readonly<Record<number, TriageChoice>>): HabitTriageAnswer {
  const answer: HabitTriageAnswer = { lock: [], letGo: [], rescore: [] };
  for (const [id, choice] of Object.entries(choices)) {
    if (choice !== 'keep') answer[choice].push(Number(id));
  }
  return answer;
}

interface UnlockedHabits {
  /** ``null`` while loading. */
  unlocked: ApiHabitWithGoals[] | null;
  loadFailed: boolean;
}

/** True for a habit the person has unlocked: the only kind the triage sorts. */
const isUnlocked = (habit: ApiHabitWithGoals): boolean => habit.revealed === true;

/** Read the habit list once and keep the unlocked ones. */
function useUnlockedHabits(): UnlockedHabits {
  const [state, setState] = useState<UnlockedHabits>({ unlocked: null, loadFailed: false });
  useEffect(() => {
    let mounted = true;
    habits
      .listAll()
      .then((all) => {
        if (mounted) setState({ unlocked: all.filter(isUnlocked), loadFailed: false });
      })
      .catch(() => {
        // A failed load is its own line, never the empty state: a flaky
        // connection must not read as "you have nothing to sort".
        if (mounted) setState({ unlocked: [], loadFailed: true });
      });
    return () => {
      mounted = false;
    };
  }, []);
  return state;
}

/** One choice chip within a habit's row. */
function ChoiceChip({
  habit,
  choice,
  label,
  selected,
  onChoose,
}: {
  habit: ApiHabitWithGoals;
  choice: TriageChoice;
  label: string;
  selected: boolean;
  onChoose: (_habitId: number, _choice: TriageChoice) => void;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={[styles.chip, selected ? styles.chipSelected : undefined]}
      onPress={() => onChoose(habit.id, choice)}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={buildReturnTriageChoiceA11y(habit.name, choice)}
      testID={`return-triage-${String(habit.id)}-${choice}`}
      // react-native-web drops accessibilityState: give the browser the same facts.
      {...webRadioState<TouchableOpacityProps>(selected, false)}
      {...webRadioSpace<TouchableOpacityProps>(false, () => onChoose(habit.id, choice))}
    >
      <Text style={[styles.chipText, selected ? styles.chipTextSelected : undefined]}>{label}</Text>
    </TouchableOpacity>
  );
}

/** A habit's name and its four choices. */
function HabitRow({
  habit,
  choice,
  onChoose,
}: {
  habit: ApiHabitWithGoals;
  choice: TriageChoice;
  onChoose: (_habitId: number, _choice: TriageChoice) => void;
}): React.JSX.Element {
  return (
    <View
      style={styles.habitRow}
      accessibilityRole="radiogroup"
      accessibilityLabel={habit.name}
      testID={`return-triage-habit-${String(habit.id)}`}
    >
      <Text style={styles.habitName}>
        {habit.icon} {habit.name}
      </Text>
      <View style={styles.chips}>
        {CHOICES.map((entry) => (
          <ChoiceChip
            key={entry.choice}
            habit={habit}
            choice={entry.choice}
            label={entry.label}
            selected={choice === entry.choice}
            onChoose={onChoose}
          />
        ))}
      </View>
    </View>
  );
}

/** The list, the empty line, or the load-error line. */
function TriageBody({
  unlocked,
  loadFailed,
  choices,
  onChoose,
}: {
  unlocked: ApiHabitWithGoals[];
  loadFailed: boolean;
  choices: Readonly<Record<number, TriageChoice>>;
  onChoose: (_habitId: number, _choice: TriageChoice) => void;
}): React.JSX.Element {
  if (loadFailed) return <Text style={styles.note}>{RETURN_TRIAGE_LOAD_ERROR}</Text>;
  if (unlocked.length === 0) return <Text style={styles.note}>{RETURN_TRIAGE_EMPTY}</Text>;
  return (
    <View>
      {unlocked.map((habit) => (
        <HabitRow
          key={habit.id}
          habit={habit}
          choice={choices[habit.id] ?? 'keep'}
          onChoose={onChoose}
        />
      ))}
      <Text style={styles.legend}>{RETURN_TRIAGE_LEGEND}</Text>
    </View>
  );
}

/** Done (unless the list never loaded) and Not now. */
function TriageActions({
  showDone,
  pending,
  onDone,
  onDefer,
}: {
  showDone: boolean;
  pending: boolean;
  onDone: () => void;
  onDefer: () => void;
}): React.JSX.Element {
  return (
    <View style={styles.actions}>
      {showDone ? (
        <TouchableOpacity
          style={[styles.done, pending ? styles.doneDisabled : undefined]}
          onPress={onDone}
          disabled={pending}
          accessibilityRole="button"
          accessibilityState={{ disabled: pending }}
          accessibilityLabel={RETURN_TRIAGE_DONE_A11Y}
          testID="return-triage-done"
        >
          <Text style={styles.doneText}>{RETURN_TRIAGE_DONE}</Text>
        </TouchableOpacity>
      ) : null}
      <TouchableOpacity
        style={styles.defer}
        onPress={onDefer}
        accessibilityRole="button"
        accessibilityLabel={RETURN_TRIAGE_DEFER_A11Y}
        testID="return-triage-defer"
      >
        <Text style={styles.deferText}>{RETURN_TRIAGE_DEFER}</Text>
      </TouchableOpacity>
    </View>
  );
}

function HabitTriageCard({
  pending,
  error,
  onAnswer,
  onDefer,
  bare = false,
}: HabitTriageCardProps): React.JSX.Element {
  const { unlocked, loadFailed } = useUnlockedHabits();
  const [choices, setChoices] = useState<Record<number, TriageChoice>>({});
  const onChoose = useCallback((habitId: number, choice: TriageChoice): void => {
    setChoices((prev) => ({ ...prev, [habitId]: choice }));
  }, []);
  const answer = useMemo(() => answerFrom(choices), [choices]);
  const onDone = useCallback((): void => {
    if (!pending) onAnswer(answer);
  }, [pending, onAnswer, answer]);

  return (
    <View style={bare ? undefined : styles.card} testID="return-triage-card">
      <Text style={styles.heading} accessibilityRole="header">
        {RETURN_TRIAGE_HEADING}
      </Text>
      <Text style={styles.body}>{RETURN_TRIAGE_BODY}</Text>
      {unlocked === null ? (
        <View testID="return-triage-loading" />
      ) : (
        <>
          <TriageBody
            unlocked={unlocked}
            loadFailed={loadFailed}
            choices={choices}
            onChoose={onChoose}
          />
          {error === null ? null : (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          )}
          <TriageActions
            showDone={!loadFailed}
            pending={pending}
            onDone={onDone}
            onDefer={onDefer}
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: SPACING.md,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: colors.paper.background,
    borderLeftWidth: 3,
    borderLeftColor: colors.tier.low,
    ...paperShadow.card,
  },
  heading: {
    ...editorialType.heading,
    color: colors.paper.ink,
  },
  body: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
    marginTop: spacing(1),
  },
  note: {
    ...editorialType.marginNote,
    color: colors.paper.inkSoft,
    marginTop: spacing(1.5),
  },
  habitRow: {
    marginTop: spacing(1.5),
    paddingTop: spacing(1),
    borderTopWidth: 1,
    borderTopColor: colors.paper.hairline,
  },
  habitName: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
  },
  chips: {
    flexDirection: 'row',
    // Four choices are wider than a phone card at enlarged text; wrap them
    // onto a second line rather than clipping one off.
    flexWrap: 'wrap',
    gap: spacing(1),
    marginTop: spacing(1),
  },
  chip: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
    borderRadius: BORDER_RADIUS.sm,
    borderWidth: 1,
    borderColor: colors.paper.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipSelected: {
    borderColor: colors.tier.clear,
    backgroundColor: colors.paper.anchorHighlight,
  },
  chipText: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
  chipTextSelected: {
    color: colors.paper.ink,
  },
  legend: {
    ...editorialType.marginNote,
    color: colors.paper.inkSoft,
    marginTop: spacing(1.5),
  },
  error: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
    marginTop: spacing(1.5),
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: spacing(1.5),
    gap: spacing(1),
  },
  done: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: BORDER_RADIUS.sm,
    backgroundColor: colors.tier.clear,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneDisabled: {
    opacity: 0.5,
  },
  doneText: {
    ...editorialType.action,
    color: colors.paper.background,
  },
  defer: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: BORDER_RADIUS.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deferText: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
});

export default HabitTriageCard;
