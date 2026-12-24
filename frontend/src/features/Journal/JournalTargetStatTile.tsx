/**
 * The journal "Journal" stat tile: today's writing against the target the
 * writer set on their linked habit, tapping through to Prompts, where there is
 * a question to write to. Renders nothing until a habit is linked, so an
 * unlinked writer sees no gap.
 */
import { useNavigation, useRoute } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React from 'react';

import StatTile from './StatTile';
import { useJournalTargetSummary, type JournalTarget } from './useJournalTargetSummary';

import { navigateToTab } from '@/navigation/navigateToTab';
import type { RootStackParamList } from '@/navigation/RootStack';
import { useScreenEnabled } from '@/navigation/useScreenFlags';

const TITLE = 'Journal';

type Destination = 'Prompts' | 'Habits';

const CUE: Readonly<Record<Destination, string>> = {
  Prompts: 'Open prompts',
  Habits: 'Open habits',
};

/** The routes that already show Prompts: its tab, and the page its link opens. */
const PROMPTS_ROUTES: ReadonlySet<string> = new Set(['Prompts', 'JournalNotifications']);

/**
 * Prompts, unless it is turned off or already on screen. Then the tile opens
 * the linked habit's own screen instead, so a tap always goes somewhere.
 */
function useDestination(): Destination {
  const promptsShown = useScreenEnabled('enable_prompts');
  const { name } = useRoute();
  return promptsShown && !PROMPTS_ROUTES.has(name) ? 'Prompts' : 'Habits';
}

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
function describeTarget(
  summary: JournalTarget | 'loading',
  cue: string,
): { stat?: string; label: string } {
  if (summary === 'loading') return { label: `${TITLE}, loading. ${cue}` };
  const amounts = `${formatAmount(summary.done)} of ${formatAmount(summary.target)}`;
  const unit = summary.unit.replace(/_/gu, ' ');
  const period = PERIOD_LABEL[summary.period];
  return {
    stat: `${amounts} ${SHORT_UNIT[unit] ?? unit} ${period}`,
    label: `${TITLE}, ${amounts} ${unit} ${period}. ${cue}`,
  };
}

/** The tile itself, mounted only once there is a target to show or load. */
const LinkedTargetTile = ({
  summary,
}: {
  summary: JournalTarget | 'loading';
}): React.JSX.Element => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const destination = useDestination();
  const cue = CUE[destination];
  const { stat, label } = describeTarget(summary, cue);

  return (
    <StatTile
      testID="journal-target-tile"
      title={TITLE}
      cue={cue}
      stat={stat}
      loading={summary === 'loading'}
      accessibilityLabel={label}
      onPress={() => navigateToTab(navigation, destination)}
    />
  );
};

const JournalTargetStatTile = (): React.JSX.Element | null => {
  const summary = useJournalTargetSummary();
  return summary === null ? null : <LinkedTargetTile summary={summary} />;
};

export default JournalTargetStatTile;
