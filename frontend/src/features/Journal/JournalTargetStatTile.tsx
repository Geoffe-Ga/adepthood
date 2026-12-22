/**
 * The journal "Journal" stat tile: today's writing against the target the
 * writer set on their linked habit, tapping through to Habits. Renders nothing
 * until a habit is linked, so an unlinked writer sees no gap.
 */
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import React from 'react';

import StatTile from './StatTile';
import { useJournalTargetSummary, type JournalTarget } from './useJournalTargetSummary';

import type { RootTabParamList } from '@/navigation/BottomTabs';

type JournalTargetTileNav = BottomTabNavigationProp<RootTabParamList>;

const TITLE = 'Journal';
const CUE = 'Open habits';

const PERIOD_LABEL: Readonly<Record<JournalTarget['period'], string>> = {
  day: 'today',
  week: 'this week',
  month: 'this month',
};

/** Units shortened to fit a half-width tile; any other unit reads as it is stored. */
const SHORT_UNIT: Readonly<Record<string, string>> = { minutes: 'min' };

const DECIMAL_SCALE = 100;

/** At most two decimals and no trailing zeros, as the habit tile's own fraction reads. */
const formatAmount = (value: number): string =>
  String(Math.round(value * DECIMAL_SCALE) / DECIMAL_SCALE);

/** The tile's stat line, once known, and the fuller sentence a screen reader hears. */
function describeTarget(summary: JournalTarget | 'loading'): { stat?: string; label: string } {
  if (summary === 'loading') return { label: `${TITLE}, loading. ${CUE}` };
  const amounts = `${formatAmount(summary.done)} of ${formatAmount(summary.target)}`;
  const unit = summary.unit.replace(/_/gu, ' ');
  const period = PERIOD_LABEL[summary.period];
  return {
    stat: `${amounts} ${SHORT_UNIT[unit] ?? unit} ${period}`,
    label: `${TITLE}, ${amounts} ${unit} ${period}. ${CUE}`,
  };
}

const JournalTargetStatTile = (): React.JSX.Element | null => {
  const navigation = useNavigation<JournalTargetTileNav>();
  const summary = useJournalTargetSummary();
  if (summary === null) return null;
  const { stat, label } = describeTarget(summary);

  return (
    <StatTile
      testID="journal-target-tile"
      title={TITLE}
      cue={CUE}
      stat={stat}
      loading={summary === 'loading'}
      accessibilityLabel={label}
      onPress={() => navigation.navigate('Habits')}
    />
  );
};

export default JournalTargetStatTile;
