/**
 * The journal stat tiles under the hero, two to a line: today's habits, the
 * week's practices, the stage's readings, and today's writing against its own
 * target (#3144). Each is ring-gated by the user's depth preferences: a tile
 * appears only when its ring is on, and the whole row disappears when none of
 * the three rings are (nothing to summarise).
 */
import React from 'react';
import { View } from 'react-native';

import HabitsStatTile from './HabitsStatTile';
import JournalTargetStatTile from './JournalTargetStatTile';
import { useReportNotificationPresence } from './notificationPresence';
import PracticesStatTile from './PracticesStatTile';
import ReadingsStatTile from './ReadingsStatTile';
import s from './StatTile.styles';

import DepthGate from '@/features/Depth/DepthGate';
import {
  selectEnableCourse,
  selectEnableHabits,
  selectEnablePractices,
  useDepthPreferencesStore,
} from '@/store/useDepthPreferencesStore';

const StatTileRow = (): React.JSX.Element | null => {
  const habitsOn = useDepthPreferencesStore(selectEnableHabits);
  const practicesOn = useDepthPreferencesStore(selectEnablePractices);
  const courseOn = useDepthPreferencesStore(selectEnableCourse);
  const anyOn = habitsOn || practicesOn || courseOn;
  // Counters, not items: the row shows in the Notification Center but never counts.
  useReportNotificationPresence('today', anyOn, 0);

  if (!anyOn) return null;

  return (
    <View style={s.row} testID="journal-stat-tile-row">
      {habitsOn ? <HabitsStatTile /> : null}
      {practicesOn ? <PracticesStatTile /> : null}
      <DepthGate ring="course">
        <ReadingsStatTile />
      </DepthGate>
      <DepthGate ring="habits">
        <JournalTargetStatTile />
      </DepthGate>
    </View>
  );
};

export default StatTileRow;
