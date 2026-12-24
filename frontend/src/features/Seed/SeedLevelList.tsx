/**
 * The files about to be brought in, each with the privacy level it goes at.
 *
 * Every file starts at the level chosen for everything, and follows that choice
 * as it changes, until it is marked with one of its own. Pressing a file's level
 * opens the same three choices the screen's own control offers, for that file
 * alone; one file is open at a time, so a long list stays a list.
 *
 * It shows {@link SEED_LEVEL_LIST_STEP} files and offers the rest a step at a
 * time: every file can be marked, and a folder of thousands never mounts at once.
 */
import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { folderMoreLine } from './seedFolderCopy';
import { SEED_FILE_INTIMATE_NOTE, seedFileLevelLabel, seedFilePrivacyLabel } from './seedLevelCopy';

import type { JournalClassification } from '@/api';
import { accent, ink, SPACING, touchTarget } from '@/design/tokens';
import PrivacyTierControl, { tierLabel } from '@/features/Journal/PrivacyTierControl';

/** How many files the list shows, and how many more each press adds. */
export const SEED_LEVEL_LIST_STEP = 50;

interface SeedLevelRowProps {
  name: string;
  level: JournalClassification;
  isOpen: boolean;
  onToggle: () => void;
  onChoose: (_level: JournalClassification) => void;
  index: number;
  testIDPrefix: string;
}

/** One file: its name, the level it goes at, and, while open, the choices. */
const SeedLevelRow = ({
  name,
  level,
  isOpen,
  onToggle,
  onChoose,
  index,
  testIDPrefix,
}: SeedLevelRowProps): React.JSX.Element => (
  <View>
    <View style={styles.row}>
      <Text style={styles.name} numberOfLines={1} testID={`${testIDPrefix}-path-${index}`}>
        {name}
      </Text>
      <TouchableOpacity
        style={styles.level}
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={seedFileLevelLabel(name, tierLabel(level))}
        accessibilityState={{ expanded: isOpen }}
        testID={`${testIDPrefix}-level-${index}`}
      >
        <Text style={styles.levelText}>{tierLabel(level)}</Text>
      </TouchableOpacity>
    </View>
    {isOpen ? (
      <PrivacyTierControl
        value={level}
        onChange={onChoose}
        showExplainer={false}
        groupLabel={seedFilePrivacyLabel(name)}
        testIDPrefix={`${testIDPrefix}-level-${index}`}
      />
    ) : null}
    {level === 'intimate' ? (
      <Text style={styles.note} testID={`${testIDPrefix}-intimate-${index}`}>
        {SEED_FILE_INTIMATE_NOTE}
      </Text>
    ) : null}
  </View>
);

export interface SeedLevelListProps {
  /** The files' names, in the order they will go. */
  names: readonly string[];
  /** The level a file was marked with, or undefined when it was left alone. */
  levelOf: (_index: number) => JournalClassification | undefined;
  /** The level chosen for everything, which an unmarked file goes at. */
  classification: JournalClassification;
  onChoose: (_index: number, _level: JournalClassification) => void;
  testIDPrefix: string;
}

/** The list, a step of files at a time. */
export const SeedLevelList = ({
  names,
  levelOf,
  classification,
  onChoose,
  testIDPrefix,
}: SeedLevelListProps): React.JSX.Element => {
  const [shownCount, setShownCount] = useState(SEED_LEVEL_LIST_STEP);
  const [openName, setOpenName] = useState<string | null>(null);
  const more = folderMoreLine(names.length - shownCount);
  return (
    <View style={styles.list}>
      {names.slice(0, shownCount).map((name, index) => {
        // Two loose files may share a name, so a row is known by both.
        const key = `${index}:${name}`;
        return (
          <SeedLevelRow
            key={key}
            name={name}
            level={levelOf(index) ?? classification}
            isOpen={openName === key}
            onToggle={() => setOpenName(openName === key ? null : key)}
            onChoose={(level) => {
              onChoose(index, level);
              setOpenName(null);
            }}
            index={index}
            testIDPrefix={testIDPrefix}
          />
        );
      })}
      {more ? (
        <TouchableOpacity
          style={styles.more}
          onPress={() => setShownCount(shownCount + SEED_LEVEL_LIST_STEP)}
          accessibilityRole="button"
          testID={`${testIDPrefix}-show-more`}
        >
          <Text style={styles.levelText}>{more}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  list: {
    marginTop: SPACING.md,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: SPACING.sm,
  },
  name: {
    color: ink.soft,
    flex: 1,
  },
  level: {
    alignItems: 'flex-end',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
  },
  levelText: {
    color: accent.primary,
    fontWeight: '600',
  },
  note: {
    color: ink.soft,
    marginBottom: SPACING.sm,
  },
  more: {
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
  },
});
