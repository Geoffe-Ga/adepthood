import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import React from 'react';
import { Animated } from 'react-native';

import { ShowcaseGreeting } from './ShowcaseGreeting';

import { ShowcaseCard } from '@/components/layout/ShowcaseCard';
import { useEntrance } from '@/hooks/useEntrance';
import type { RootTabParamList } from '@/navigation/BottomTabs';
import { useScreenEnabled } from '@/navigation/useScreenFlags';
import { useStageColorName } from '@/store/stageColorName';
import {
  TOTAL_PROGRAM_WEEKS,
  programStage,
  programWeek,
  selectProgramStartDate,
  useProgramStore,
} from '@/store/useProgramStore';

type JournalHeroNav = BottomTabNavigationProp<RootTabParamList>;

/** The reader's place in the 36-week journey. */
function heroPosition(week: number | null, stageName: string | undefined): string {
  if (week === null) return 'Your journey awaits';
  const base = `Week ${week} of ${TOTAL_PROGRAM_WEEKS}`;
  if (stageName === undefined) return base;
  return `${base} · ${stageName}`;
}

/** The journal showcase hero: greeting + a tappable position that opens the map. */
const JournalHero = (): React.JSX.Element => {
  const navigation = useNavigation<JournalHeroNav>();
  const anchor = useProgramStore(selectProgramStartDate);
  const week = programWeek(anchor);
  // The stage's served colour name, following the store as the stages arrive.
  const stageName = useStageColorName(programStage(anchor));
  const entrance = useEntrance(0);
  // No door into a Map the person turned off (#4017): the position reads as text.
  const mapShown = useScreenEnabled('enable_map');
  return (
    <Animated.View style={entrance}>
      <ShowcaseCard testID="journal-hero">
        <ShowcaseGreeting
          position={heroPosition(week, stageName)}
          onOpenMap={mapShown ? () => navigation.navigate('Map') : undefined}
          positionTestID="journal-hero-position"
        />
      </ShowcaseCard>
    </Animated.View>
  );
};

export default JournalHero;
