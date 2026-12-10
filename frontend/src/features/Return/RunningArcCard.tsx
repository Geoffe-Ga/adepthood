/**
 * ``RunningArcCard`` — the Return card wired to the Return's own state and
 * actions, so every surface that shows a running arc (Prompts, and the Journal
 * hero, #3971) drives it the same way.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React from 'react';

import ReturnArcCard from './ReturnArcCard';
import type { UseMettaReturnResult } from './useMettaReturn';

import type { ReturnArc } from '@/api';
import { useRingEnabled } from '@/features/Depth/depthRings';
import type { RootStackParamList } from '@/navigation/RootStack';

export interface RunningArcCardProps {
  metta: UseMettaReturnResult;
  arc: ReturnArc;
  /** Opens the map from the card's position line, where the surface has a way there. */
  onOpenMap?: () => void;
}

/**
 * Today's sit plays on the Practice tab, as this week's practice (#3973). The
 * tab exists only while the practices ring is on, so with it declined the card
 * offers no sit rather than a way to nowhere.
 */
function useSitToday(): (() => void) | undefined {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const practicesEnabled = useRingEnabled('practices');
  if (!practicesEnabled) return undefined;
  return () => navigation.navigate('Tabs', { screen: 'Practice' });
}

function RunningArcCard({ metta, arc, onOpenMap }: RunningArcCardProps): React.JSX.Element {
  const onSitToday = useSitToday();
  return (
    <ReturnArcCard
      weeks={metta.weeks}
      arc={arc}
      onPause={() => void metta.pause()}
      onResume={() => void metta.resume()}
      onLeave={() => void metta.leave()}
      onSitToday={onSitToday}
      satToday={metta.satToday}
      onOpenMap={onOpenMap}
    />
  );
}

export default RunningArcCard;
