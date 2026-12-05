/**
 * ``RunningArcCard`` — the Return card wired to the Return's own state and
 * actions, so every surface that shows a running arc (Prompts, and the Journal
 * hero, #3971) drives it the same way.
 */
import React from 'react';

import ReturnArcCard from './ReturnArcCard';
import type { UseMettaReturnResult } from './useMettaReturn';

import type { ReturnArc } from '@/api';

export interface RunningArcCardProps {
  metta: UseMettaReturnResult;
  arc: ReturnArc;
  /** Opens the map from the card's position line, where the surface has a way there. */
  onOpenMap?: () => void;
}

function RunningArcCard({ metta, arc, onOpenMap }: RunningArcCardProps): React.JSX.Element {
  return (
    <ReturnArcCard
      weeks={metta.weeks}
      arc={arc}
      onPause={() => void metta.pause()}
      onResume={() => void metta.resume()}
      onLeave={() => void metta.leave()}
      onSit={metta.recordSit}
      satToday={metta.satToday}
      onOpenMap={onOpenMap}
    />
  );
}

export default RunningArcCard;
