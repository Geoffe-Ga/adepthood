/**
 * The six screen switches, grouped under their three features (#4017).
 *
 * One component for both places the choice is offered -- the first-login
 * chooser and Settings › Choose your depths -- so the grouping, pitches, labels
 * and the last-screen rule cannot drift between them. It owns no state: the
 * caller passes the current values and decides what a flip does (a local draft
 * in the chooser, a server write in Settings).
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  LAST_SCREEN_EXPLANATION,
  SCREEN_GROUPS,
  isLastScreenOn,
  type ScreenFlag,
  type ScreenFlags,
  type ScreenGroup,
  type ScreenToggle,
} from './screens';

import { editorialType, ink, onShowcase, rhythm, surface, touchTarget } from '@/design/tokens';
import { SettingsSwitch } from '@/features/Settings/shared/SettingsSwitch';

/** Which ground the groups sit on: the paper page, or a dark showcase card. */
export type ScreenToggleTone = 'page' | 'showcase';

export interface ScreenToggleGroupsProps {
  values: ScreenFlags;
  onChange: (_flag: ScreenFlag, _value: boolean) => void;
  /** Prefix for every testID, e.g. ``depth`` gives ``depth-toggle-journal``. */
  testIDPrefix: string;
  tone?: ScreenToggleTone;
}

/** The three inks each tone reads its text in. */
const INKS: Readonly<Record<ScreenToggleTone, { primary: string; soft: string; muted: string }>> = {
  page: ink,
  showcase: onShowcase,
};

interface RowProps {
  screen: ScreenToggle;
  value: boolean;
  locked: boolean;
  onChange: ScreenToggleGroupsProps['onChange'];
  testIDPrefix: string;
  tone: ScreenToggleTone;
}

/** One screen: its label and gain beside a switch, and the reason when it is locked on. */
const ScreenRow = ({
  screen,
  value,
  locked,
  onChange,
  testIDPrefix,
  tone,
}: RowProps): React.JSX.Element => {
  const colors = INKS[tone];
  return (
    <View style={styles.row} testID={`${testIDPrefix}-row-${screen.key}`}>
      <View style={styles.rowLine}>
        <View style={styles.rowCopy}>
          <Text style={[styles.label, { color: colors.primary }]}>{screen.label}</Text>
          <Text
            style={[styles.gain, { color: colors.soft }]}
            testID={`${testIDPrefix}-gain-${screen.key}`}
          >
            {screen.gain}
          </Text>
        </View>
        <SettingsSwitch
          testID={`${testIDPrefix}-toggle-${screen.key}`}
          accessibilityLabel={screen.label}
          accessibilityHint={screen.gain}
          accessibilityState={{ checked: value, disabled: locked }}
          disabled={locked}
          value={value}
          onValueChange={(next) => onChange(screen.flag, next)}
        />
      </View>
      {locked ? (
        <Text
          style={[styles.locked, { color: colors.muted }]}
          testID={`${testIDPrefix}-locked-${screen.key}`}
        >
          {LAST_SCREEN_EXPLANATION}
        </Text>
      ) : null}
    </View>
  );
};

interface GroupProps extends Required<Omit<ScreenToggleGroupsProps, 'tone'>> {
  group: ScreenGroup;
  tone: ScreenToggleTone;
}

/** A feature's title and pitch above its two screen rows. */
const Group = ({ group, values, onChange, testIDPrefix, tone }: GroupProps): React.JSX.Element => {
  const colors = INKS[tone];
  return (
    <View style={styles.group} testID={`${testIDPrefix}-group-${group.key}`}>
      <Text style={[styles.title, { color: colors.primary }]} accessibilityRole="header">
        {group.title}
      </Text>
      <Text style={[styles.pitch, { color: colors.soft }]}>{group.pitch}</Text>
      {group.screens.map((screen) => (
        <ScreenRow
          key={screen.key}
          screen={screen}
          value={values[screen.flag]}
          locked={isLastScreenOn(values, screen.flag)}
          onChange={onChange}
          testIDPrefix={testIDPrefix}
          tone={tone}
        />
      ))}
    </View>
  );
};

export const ScreenToggleGroups = ({
  values,
  onChange,
  testIDPrefix,
  tone = 'page',
}: ScreenToggleGroupsProps): React.JSX.Element => (
  <View style={styles.groups}>
    {SCREEN_GROUPS.map((group) => (
      <Group
        key={group.key}
        group={group}
        values={values}
        onChange={onChange}
        testIDPrefix={testIDPrefix}
        tone={tone}
      />
    ))}
  </View>
);

/** A third of the block gap: the space between a line and its own caption. */
const CAPTION_GAP = rhythm.blockGap / 3;

const styles = StyleSheet.create({
  groups: {
    gap: rhythm.blockGap,
  },
  group: {
    gap: CAPTION_GAP,
  },
  title: {
    ...editorialType.heading,
  },
  pitch: {
    ...editorialType.note,
  },
  row: {
    minHeight: touchTarget.minimum,
    paddingVertical: rhythm.blockGap,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
    justifyContent: 'center',
  },
  rowLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    paddingRight: rhythm.blockGap,
  },
  label: {
    ...editorialType.body,
  },
  gain: {
    ...editorialType.caption,
    marginTop: CAPTION_GAP,
  },
  locked: {
    ...editorialType.caption,
    marginTop: CAPTION_GAP,
  },
});

export default ScreenToggleGroups;
