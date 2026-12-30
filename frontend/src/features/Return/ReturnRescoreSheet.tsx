/**
 * ``ReturnRescoreSheet`` — re-weigh the habits marked "Re-weigh later" during
 * the Return's triage, once the Return has ended (#3953).
 *
 * Just those habits are listed, each with the shared Cost / Return / Net
 * editor every Habits surface uses. "Save" keeps the values as they now stand;
 * "Save and re-order" keeps them and then opens the habit re-order; "Not now"
 * changes nothing. The caller owns the save; the sheet only gathers drafts.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  RETURN_RESCORE_BODY,
  RETURN_RESCORE_DEFER,
  RETURN_RESCORE_DEFER_A11Y,
  RETURN_RESCORE_HEADING,
  RETURN_RESCORE_REORDER,
  RETURN_RESCORE_REORDER_A11Y,
  RETURN_RESCORE_SAVE,
  RETURN_RESCORE_SAVE_A11Y,
  RETURN_RESCORE_SCRIM_A11Y,
} from './returnCopy';

import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  journalLayout,
  spacing,
  touchTarget,
} from '@/design/tokens';
import { EnergyCostReturnEditor } from '@/features/Habits/components/EnergyCostReturnEditor';
import type { Habit } from '@/features/Habits/Habits.types';
import JournalModalShell from '@/features/Journal/JournalModalShell';

/** One habit's energy as the person has now set it. */
export interface RescoreDraft {
  habitId: number;
  energyCost: number;
  energyReturn: number;
}

export interface ReturnRescoreSheetProps {
  visible: boolean;
  /** The marked habits, as the store holds them. */
  habits: readonly Habit[];
  pending: boolean;
  error: string | null;
  onSave: (_drafts: RescoreDraft[], _reorder: boolean) => void;
  onDefer: () => void;
}

const draftsFrom = (habits: readonly Habit[]): RescoreDraft[] =>
  habits.map((h) => ({ habitId: h.id, energyCost: h.energy_cost, energyReturn: h.energy_return }));

/** Seed the drafts each time the sheet opens, so a reopen starts from the stored values. */
function useDrafts(visible: boolean, habits: readonly Habit[]) {
  const [drafts, setDrafts] = useState<RescoreDraft[]>(() => draftsFrom(habits));
  // Seed on open only, from the habits as they stand then: a store refresh
  // mid-edit must not stomp the values the person is typing.
  const latest = useRef(habits);
  latest.current = habits;
  useEffect(() => {
    if (visible) setDrafts(draftsFrom(latest.current));
  }, [visible]);
  const edit = (habitId: number, change: Partial<RescoreDraft>): void =>
    setDrafts((prev) => prev.map((d) => (d.habitId === habitId ? { ...d, ...change } : d)));
  return { drafts, edit };
}

function RescoreActions({
  pending,
  onSave,
  onDefer,
}: {
  pending: boolean;
  onSave: (_reorder: boolean) => void;
  onDefer: () => void;
}): React.JSX.Element {
  const held = pending ? styles.held : undefined;
  return (
    <View style={styles.actions}>
      <TouchableOpacity
        style={[styles.primary, held]}
        onPress={() => onSave(false)}
        disabled={pending}
        accessibilityRole="button"
        accessibilityState={{ disabled: pending }}
        accessibilityLabel={RETURN_RESCORE_SAVE_A11Y}
        testID="return-rescore-save"
      >
        <Text style={styles.primaryText}>{RETURN_RESCORE_SAVE}</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={[styles.secondary, held]}
        onPress={() => onSave(true)}
        disabled={pending}
        accessibilityRole="button"
        accessibilityState={{ disabled: pending }}
        accessibilityLabel={RETURN_RESCORE_REORDER_A11Y}
        testID="return-rescore-reorder"
      >
        <Text style={styles.secondaryText}>{RETURN_RESCORE_REORDER}</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.quiet}
        onPress={onDefer}
        accessibilityRole="button"
        accessibilityLabel={RETURN_RESCORE_DEFER_A11Y}
        testID="return-rescore-defer"
      >
        <Text style={styles.quietText}>{RETURN_RESCORE_DEFER}</Text>
      </TouchableOpacity>
    </View>
  );
}

/** Each marked habit with the shared energy editor bound to its draft. */
function RescoreRows({
  habits,
  drafts,
  edit,
}: {
  habits: readonly Habit[];
  drafts: readonly RescoreDraft[];
  edit: (_habitId: number, _change: Partial<RescoreDraft>) => void;
}): React.JSX.Element {
  return (
    <>
      {habits.map((h) => {
        const draft = drafts.find((d) => d.habitId === h.id);
        return (
          <View key={h.id} style={styles.row} testID={`return-rescore-habit-${String(h.id)}`}>
            <Text style={styles.name}>
              {h.icon} {h.name}
            </Text>
            <EnergyCostReturnEditor
              cost={draft?.energyCost ?? h.energy_cost}
              energyReturn={draft?.energyReturn ?? h.energy_return}
              onCommitCost={(value) => edit(h.id, { energyCost: value })}
              onCommitReturn={(value) => edit(h.id, { energyReturn: value })}
              costTestID={`return-rescore-${String(h.id)}-cost`}
              returnTestID={`return-rescore-${String(h.id)}-return`}
            />
          </View>
        );
      })}
    </>
  );
}

function ReturnRescoreSheet({
  visible,
  habits,
  pending,
  error,
  onSave,
  onDefer,
}: ReturnRescoreSheetProps): React.JSX.Element {
  const { drafts, edit } = useDrafts(visible, habits);
  const save = (reorder: boolean): void => {
    if (!pending) onSave(drafts, reorder);
  };
  return (
    <JournalModalShell
      visible={visible}
      onDismiss={onDefer}
      scrimTestID="return-rescore-scrim"
      scrimLabel={RETURN_RESCORE_SCRIM_A11Y}
      modalTestID="return-rescore-sheet"
      cardTestID="return-rescore-card"
      cardStyle={styles.measure}
    >
      {visible ? (
        <ScrollView>
          <Text style={styles.heading} accessibilityRole="header">
            {RETURN_RESCORE_HEADING}
          </Text>
          <Text style={styles.body}>{RETURN_RESCORE_BODY}</Text>
          <RescoreRows habits={habits} drafts={drafts} edit={edit} />
          {error === null ? null : (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          )}
          <RescoreActions pending={pending} onSave={save} onDefer={onDefer} />
        </ScrollView>
      ) : null}
    </JournalModalShell>
  );
}

const styles = StyleSheet.create({
  // The journal's reading measure on wide web; a phone keeps the shell's width.
  measure: {
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth,
    maxHeight: '90%',
    alignSelf: 'center',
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
  row: {
    marginTop: spacing(1.5),
    paddingTop: spacing(1),
    borderTopWidth: 1,
    borderTopColor: colors.paper.hairline,
  },
  name: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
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
    marginTop: spacing(2),
    gap: spacing(1),
  },
  primary: {
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    borderRadius: BORDER_RADIUS.sm,
    backgroundColor: colors.tier.clear,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: {
    ...editorialType.action,
    color: colors.paper.background,
  },
  secondary: {
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    borderRadius: BORDER_RADIUS.sm,
    borderWidth: 1,
    borderColor: colors.tier.clear,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryText: {
    ...editorialType.action,
    color: colors.paper.ink,
  },
  quiet: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quietText: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
  held: {
    opacity: 0.5,
  },
});

export default ReturnRescoreSheet;
