import React from 'react';

import ReturnArcCard from './ReturnArcCard';
import ReturnCompletionCard from './ReturnCompletionCard';
import ReturnLetGoCard from './ReturnLetGoCard';
import ReturnOfferCard from './ReturnOfferCard';
import { restingHabits } from './ReturnRecommitSection';
import ReturnRestingCard from './ReturnRestingCard';
import { useMettaReturn } from './useMettaReturn';

import type { ReleasedHabit, ReturnArc } from '@/api';
import { useReportNotificationPresence } from '@/features/Journal/notificationPresence';

/**
 * Whether the Return surface shows a card at all: a running arc (in any of its
 * moments), the soft-landing offer, or a habit still resting. Exactly the cases
 * ``ReturnStack`` renders, so the Notification Center's count (#3142) cannot
 * disagree with what the writer sees.
 */
export function returnSurfaceVisible(state: {
  arc: unknown;
  offerVisible: boolean;
  releasedHabits: ReleasedHabit[];
}): boolean {
  return state.arc !== null || state.offerVisible || restingHabits(state.releasedHabits).length > 0;
}

/**
 * What the Return surface shows when no arc is running: the soft-landing offer
 * when the moment invites it, and — independently — the way back to any habit
 * still resting from a Return already left.
 *
 * The two are not alternatives. Gating the whole surface on a live arc is what
 * stranded rested habits in the first place, so the recovery card must not be
 * displaceable by an offer that happens to be showing at the same time.
 */
function ReturnIdleStack({
  offerVisible,
  resting,
  onAccept,
  onDismiss,
  onRecommit,
}: {
  offerVisible: boolean;
  resting: ReleasedHabit[];
  onAccept: () => void;
  onDismiss: () => void;
  onRecommit: (_habitId: number) => void;
}): React.JSX.Element | null {
  if (!offerVisible && resting.length === 0) return null;
  return (
    <>
      {offerVisible ? <ReturnOfferCard onAccept={onAccept} onDismiss={onDismiss} /> : null}
      {resting.length > 0 ? (
        <ReturnRestingCard restingHabits={resting} onRecommit={onRecommit} />
      ) : null}
    </>
  );
}

/** The Return state, reported to an enclosing Notification Center as one card or none. */
function useReportedMettaReturn(): ReturnType<typeof useMettaReturn> {
  const metta = useMettaReturn();
  const visible = returnSurfaceVisible(metta);
  useReportNotificationPresence('return', visible, visible ? 1 : 0);
  return metta;
}

/** The running arc in its three moments: complete, choosing what to let go, or underway. */
function ActiveArc({
  metta,
  arc,
}: {
  metta: ReturnType<typeof useMettaReturn>;
  arc: ReturnArc;
}): React.JSX.Element {
  if (arc.complete) {
    return (
      <ReturnCompletionCard
        onLeave={() => void metta.leave()}
        releasedHabits={metta.releasedHabits}
        onRecommit={(habitId) => void metta.recommit([habitId])}
      />
    );
  }
  if (metta.letGoVisible) {
    return (
      <ReturnLetGoCard onRelease={(ids) => void metta.release(ids)} onSkip={metta.skipLetGo} />
    );
  }
  return (
    <ReturnArcCard
      weeks={metta.weeks}
      arc={arc}
      onPause={() => void metta.pause()}
      onResume={() => void metta.resume()}
      onLeave={() => void metta.leave()}
      onSit={metta.recordSit}
      satToday={metta.satToday}
    />
  );
}

/** The Return surface: the soft-landing offer when invited, or the active arc. */
const ReturnStack = (): React.JSX.Element | null => {
  const metta = useReportedMettaReturn();
  if (metta.arc !== null) return <ActiveArc metta={metta} arc={metta.arc} />;
  return (
    <ReturnIdleStack
      offerVisible={metta.offerVisible}
      resting={restingHabits(metta.releasedHabits)}
      onAccept={() => void metta.start()}
      onDismiss={metta.dismissOffer}
      onRecommit={(habitId) => void metta.recommit([habitId])}
    />
  );
};

export default ReturnStack;
