import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import { ArrowRight } from 'lucide-react-native';
import React from 'react';
import { Animated, Pressable, Text } from 'react-native';

import { journalHeroStyles as s } from './JournalHero.styles';

import { IconLabel } from '@/components/IconLabel';
import { ShowcaseCard } from '@/components/layout/ShowcaseCard';
import { useEntrance } from '@/hooks/useEntrance';
import type { RootTabParamList } from '@/navigation/BottomTabs';
import { useStageColorName } from '@/store/stageColorName';
import {
  TOTAL_PROGRAM_WEEKS,
  programStage,
  programWeek,
  selectProgramStartDate,
  useProgramStore,
} from '@/store/useProgramStore';
import { greeting } from '@/utils/greeting';

type JournalHeroNav = BottomTabNavigationProp<RootTabParamList>;

const MAP_HINT = 'Open the map';

interface HeroPosition {
  text: string;
  label: string;
}

/** Pair a position line with an a11y label that names its map-opening action. */
function withMapHint(text: string): HeroPosition {
  return { text, label: `${text}. ${MAP_HINT}` };
}

/** The reader's place in the 36-week journey, as display text + a11y label. */
function heroPosition(week: number | null, stageName: string | undefined): HeroPosition {
  if (week === null) return withMapHint('Your journey awaits');
  const base = `Week ${week} of ${TOTAL_PROGRAM_WEEKS}`;
  if (stageName === undefined) return withMapHint(base);
  return withMapHint(`${base} · ${stageName}`);
}

/** The journal showcase hero: greeting + a tappable position that opens the map. */
const JournalHero = (): React.JSX.Element => {
  const navigation = useNavigation<JournalHeroNav>();
  const anchor = useProgramStore(selectProgramStartDate);
  const week = programWeek(anchor);
  // The stage's served colour name, following the store as the stages arrive.
  const stageName = useStageColorName(programStage(anchor));
  const entrance = useEntrance(0);
  const { text, label } = heroPosition(week, stageName);
  return (
    <Animated.View style={entrance}>
      <ShowcaseCard testID="journal-hero">
        <Text style={s.eyebrow}>Today</Text>
        <Text style={s.greeting} accessibilityRole="header">
          {greeting()}
        </Text>
        <Pressable
          style={s.position}
          onPress={() => navigation.navigate('Map')}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID="journal-hero-position"
        >
          <Text style={s.positionText}>{text}</Text>
          <IconLabel
            icon={ArrowRight}
            side="trailing"
            textStyle={s.positionCue}
            style={s.positionCueRow}
          >
            {MAP_HINT}
          </IconLabel>
        </Pressable>
      </ShowcaseCard>
    </Animated.View>
  );
};

export default JournalHero;
