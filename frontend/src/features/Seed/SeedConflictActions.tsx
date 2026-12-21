/**
 * The writer's answer to a name already taken by a different document (#3992).
 *
 * A loose file carries a name and bytes and nothing else, so the device cannot
 * tell an edited re-send from a different file that happens to share a name.
 * Every loose file is therefore sent asking; when the server answers that the
 * name holds different bytes, nothing was stored, and the row waits here on
 * one of two text buttons: "Keep both", first because it loses nothing, and
 * "Replace it". Leaving the row alone sends nothing.
 *
 * A run with more than one such row also offers one answer for all of them,
 * so twenty conflicts are not twenty presses. Either way the answer goes back
 * through the upload queue's one paced run, never around it.
 *
 * Each button is a real button to a screen reader and a keyboard, named for
 * the file it answers, and sized to the touch target.
 */
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import type { SeedConflictAnswer } from './importSeedDocument';
import {
  SEED_KEEP_BOTH_LABEL,
  SEED_REPLACE_LABEL,
  seedConflictsLine,
  seedKeepAllLabel,
  seedKeepBothAccessibilityLabel,
  seedKeptAsLine,
  seedReplaceAccessibilityLabel,
  seedReplaceAllLabel,
} from './seedCopy';
import { isAwaitingAnswerSeedStatus, type SeedItem } from './seedRun';

import { accent, ink, SPACING, touchTarget } from '@/design/tokens';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/** The fewest conflicts that earn one answer for all of them. */
const ANSWER_ALL_MIN = 2;

/** Hand the queue the writer's answer: for `ids`, or for every conflict when none are named. */
function answer(choice: SeedConflictAnswer, ids?: readonly string[]): void {
  const { answerConflicts } = useUploadQueueStore.getState();
  void (ids === undefined ? answerConflicts(choice) : answerConflicts(choice, ids));
}

interface AnswerButtonProps {
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
}

/** One text button in the Candle & Ink vocabulary: the accent ink, no fill. */
const AnswerButton = ({
  label,
  accessibilityLabel,
  onPress,
  testID,
}: AnswerButtonProps): React.JSX.Element => (
  <TouchableOpacity
    onPress={onPress}
    accessibilityRole="button"
    accessibilityLabel={accessibilityLabel}
    style={styles.action}
    testID={testID}
  >
    <Text style={styles.actionText}>{label}</Text>
  </TouchableOpacity>
);

/**
 * Beneath a row: its two answers while it waits on one, or where a kept-both
 * document landed once it has. Nothing for any other row.
 */
export const SeedRowConflict = ({ item }: { item: SeedItem }): React.JSX.Element | null => {
  if (item.storedAs !== undefined) {
    return (
      <Text style={styles.keptAs} testID={`seed-item-stored-as-${item.id}`}>
        {seedKeptAsLine(item.storedAs)}
      </Text>
    );
  }
  if (!isAwaitingAnswerSeedStatus(item.status)) return null;
  return (
    <View style={styles.actions}>
      <AnswerButton
        label={SEED_KEEP_BOTH_LABEL}
        accessibilityLabel={seedKeepBothAccessibilityLabel(item.name)}
        onPress={() => answer('keep_both', [item.id])}
        testID={`seed-item-keep-both-${item.id}`}
      />
      <AnswerButton
        label={SEED_REPLACE_LABEL}
        accessibilityLabel={seedReplaceAccessibilityLabel(item.name)}
        onPress={() => answer('replace', [item.id])}
        testID={`seed-item-replace-${item.id}`}
      />
    </View>
  );
};

/**
 * One answer for every conflict in the run, once there is more than one.
 * Read off the counts the run keeps, so it costs nothing per row.
 */
export const SeedConflictAnswerAll = (): React.JSX.Element | null => {
  const count = useUploadQueueStore((state) => state.run.counts.name_conflict ?? 0);
  if (count < ANSWER_ALL_MIN) return null;
  return (
    <View style={styles.all} testID="seed-conflicts">
      <Text style={styles.allLine} testID="seed-conflicts-line">
        {seedConflictsLine(count)}
      </Text>
      <View style={styles.actions}>
        <AnswerButton
          label={seedKeepAllLabel(count)}
          accessibilityLabel={seedKeepAllLabel(count)}
          onPress={() => answer('keep_both')}
          testID="seed-conflicts-keep-both"
        />
        <AnswerButton
          label={seedReplaceAllLabel(count)}
          accessibilityLabel={seedReplaceAllLabel(count)}
          onPress={() => answer('replace')}
          testID="seed-conflicts-replace"
        />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  action: {
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
  },
  actionText: {
    color: accent.primary,
    fontWeight: '600',
  },
  actions: {
    columnGap: SPACING.lg,
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  all: {
    marginTop: SPACING.md,
  },
  allLine: {
    color: ink.primary,
  },
  keptAs: {
    color: ink.soft,
    marginTop: SPACING.xs,
  },
});
