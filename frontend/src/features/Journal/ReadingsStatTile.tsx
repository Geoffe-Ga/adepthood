/**
 * The journal "Readings" stat tile: chapters read of the current stage's, with
 * a tap through to that stage on the Course tab. Shows a skeleton while loading
 * and degrades to a countless but still-pressable tile when the stage is locked
 * or the read fails, as the Practices tile does.
 */
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import React from 'react';

import StatTile from './StatTile';
import { useReadingsSummary, type ReadingsSummary } from './useReadingsSummary';

import type { RootTabParamList } from '@/navigation/BottomTabs';

type ReadingsTileNav = BottomTabNavigationProp<RootTabParamList>;

const TITLE = 'Readings';
const CUE = 'Open course';

interface ReadingsDescriptor {
  loading: boolean;
  stat?: string;
  accessibilityLabel: string;
}

/** Resolve the tile's stat and a11y label from the summary. */
function describeReadings(summary: ReadingsSummary): ReadingsDescriptor {
  if (summary.status === 'loading') {
    return { loading: true, accessibilityLabel: `${TITLE}, loading. ${CUE}` };
  }
  if (summary.status === 'unavailable') {
    return { loading: false, accessibilityLabel: `${TITLE}, count unavailable. ${CUE}` };
  }
  if (summary.status === 'notStarted') {
    return {
      loading: false,
      stat: 'Not started yet',
      accessibilityLabel: `${TITLE}, not started yet. ${CUE}`,
    };
  }
  const { readItems, totalItems } = summary;
  if (totalItems === 0) {
    return {
      loading: false,
      stat: 'No readings yet',
      accessibilityLabel: `${TITLE}, no readings yet. ${CUE}`,
    };
  }
  return {
    loading: false,
    stat: `${readItems}/${totalItems} read`,
    accessibilityLabel: `${TITLE}, ${readItems} of ${totalItems} read. ${CUE}`,
  };
}

const ReadingsStatTile = (): React.JSX.Element => {
  const navigation = useNavigation<ReadingsTileNav>();
  const summary = useReadingsSummary();
  const descriptor = describeReadings(summary);
  // Without a count there is no stage worth naming: Course opens where it was.
  const params = summary.status === 'ready' ? { stageNumber: summary.stageNumber } : undefined;

  return (
    <StatTile
      testID="journal-readings-tile"
      title={TITLE}
      cue={CUE}
      stat={descriptor.stat}
      loading={descriptor.loading}
      accessibilityLabel={descriptor.accessibilityLabel}
      onPress={() => navigation.navigate('Course', params)}
    />
  );
};

export default ReadingsStatTile;
