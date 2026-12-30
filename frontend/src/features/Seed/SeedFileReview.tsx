/**
 * Setting a privacy level file by file, for files chosen one by one: the switch
 * that asks for it, and the review the chosen files then wait in.
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { PickedDocument } from './pickSeedDocuments';
import { SEED_FOLDER_REVIEW_TITLE } from './seedFolderCopy';
import { ReviewActions } from './SeedFolderReview';
import { SEED_PER_FILE_HINT, SEED_PER_FILE_LABEL } from './seedLevelCopy';
import { SeedLevelList } from './SeedLevelList';
import type { SeedFileReviewController } from './useSeedFileReview';

import type { JournalClassification } from '@/api';
import { EditorialSection } from '@/components/layout/EditorialSection';
import { ink, SPACING, touchTarget } from '@/design/tokens';
import { SettingsSwitch } from '@/features/Settings/shared/SettingsSwitch';

/** The switch: off, files go as soon as they are chosen; on, they wait here. */
export const SeedPerFileSwitch = ({
  review,
}: {
  review: SeedFileReviewController;
}): React.JSX.Element => (
  <View style={styles.block}>
    <View style={styles.switchRow}>
      <Text style={styles.switchLabel}>{SEED_PER_FILE_LABEL}</Text>
      <SettingsSwitch
        value={review.perFile}
        onValueChange={review.setPerFile}
        accessibilityLabel={SEED_PER_FILE_LABEL}
        testID="seed-per-file-switch"
      />
    </View>
    {review.perFile ? <Text style={styles.hint}>{SEED_PER_FILE_HINT}</Text> : null}
  </View>
);

/** The files waiting for a level, and the way to send them or put them aside. */
export const SeedFileReview = ({
  review,
  waiting,
  classification,
}: {
  review: SeedFileReviewController;
  waiting: readonly PickedDocument[];
  /** The level chosen for everything, which an unmarked file goes at. */
  classification: JournalClassification;
}): React.JSX.Element => (
  <EditorialSection title={SEED_FOLDER_REVIEW_TITLE} testID="seed-file-review">
    <SeedLevelList
      names={waiting.map((document) => document.name)}
      levelOf={(index) => waiting[index]?.tier}
      classification={classification}
      onChoose={review.setLevel}
      testIDPrefix="seed-file"
    />
    <ReviewActions
      blocked={false}
      onStart={() => void review.start()}
      onDismiss={review.dismiss}
      testIDPrefix="seed-file"
    />
  </EditorialSection>
);

const styles = StyleSheet.create({
  block: {
    marginTop: SPACING.sm,
  },
  switchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: SPACING.sm,
    minHeight: touchTarget.minimum,
  },
  switchLabel: {
    color: ink.primary,
    flex: 1,
  },
  hint: {
    color: ink.soft,
  },
});
