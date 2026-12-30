/**
 * ``JournalShowcase`` — the Journal's showcase moment (#3971): the greeting
 * hero, or, while a Return is running, the Return's own card in its place. The
 * card carries the same greeting on the same dark ground and names the Return
 * where the hero would name the stage, so the landing never says two things
 * about where the person is.
 *
 * Return is a way back into habits, so a declined habits ring reads nothing and
 * keeps the plain hero, as Prompts quiets its Return section (#3073). A
 * finished arc keeps the plain hero too: its close lives on Prompts.
 */
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import React from 'react';
import { Animated } from 'react-native';

import JournalHero from './JournalHero';

import { useRingEnabled } from '@/features/Depth/depthRings';
import RunningArcCard from '@/features/Return/RunningArcCard';
import { useMettaReturn } from '@/features/Return/useMettaReturn';
import { useEntrance } from '@/hooks/useEntrance';
import { useFocusRefreshKey } from '@/hooks/useFocusRefreshKey';
import type { RootTabParamList } from '@/navigation/BottomTabs';
import { useScreenEnabled } from '@/navigation/useScreenFlags';

type ShowcaseNav = BottomTabNavigationProp<RootTabParamList>;

/** The hero, or the running Return's card, re-read each time the Journal regains focus. */
function ReturnAwareHero(): React.JSX.Element {
  const navigation = useNavigation<ShowcaseNav>();
  const metta = useMettaReturn({ refreshKey: useFocusRefreshKey() });
  const entrance = useEntrance(0);
  const mapShown = useScreenEnabled('enable_map');
  const arc = metta.arc;
  if (arc === null || arc.complete) return <JournalHero />;
  return (
    <Animated.View style={entrance}>
      <RunningArcCard
        metta={metta}
        arc={arc}
        onOpenMap={mapShown ? () => navigation.navigate('Map') : undefined}
      />
    </Animated.View>
  );
}

function JournalShowcase(): React.JSX.Element {
  const habitsEnabled = useRingEnabled('habits');
  return habitsEnabled ? <ReturnAwareHero /> : <JournalHero />;
}

export default JournalShowcase;
