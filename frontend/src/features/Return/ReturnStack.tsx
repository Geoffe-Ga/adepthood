import React, { useCallback, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import HabitTriageCard from './HabitTriageCard';
import ReturnArcCard from './ReturnArcCard';
import ReturnCompletionCard from './ReturnCompletionCard';
import { RETURN_RELAUNCH_ERROR } from './returnCopy';
import ReturnOfferCard from './ReturnOfferCard';
import { restingHabits } from './ReturnRecommitSection';
import ReturnRelaunchDialog from './ReturnRelaunchDialog';
import ReturnRestingCard from './ReturnRestingCard';
import { useMettaReturn } from './useMettaReturn';

import type { ReleasedHabit, ReturnArc } from '@/api';
import { spacing } from '@/design/tokens';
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

interface RelaunchConfirm {
  open: boolean;
  pending: boolean;
  error: string | null;
  ask: () => void;
  cancel: () => void;
  confirm: () => void;
}

/**
 * The relaunch confirm's state (#3952). A ref guards the call so a second press
 * in the same frame sends nothing; a failure keeps the confirm open with its
 * error so it can be tried again. A success clears the arc, which unmounts the
 * finished card and this state with it, so nothing is set after it lands.
 */
function useRelaunchConfirm(relaunch: () => Promise<void>): RelaunchConfirm {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const ask = useCallback((): void => {
    setError(null);
    setOpen(true);
  }, []);
  const cancel = useCallback((): void => setOpen(false), []);
  const confirm = useCallback((): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    relaunch().catch(() => {
      inFlight.current = false;
      setPending(false);
      setError(RETURN_RELAUNCH_ERROR);
    });
  }, [relaunch]);
  return { open, pending, error, ask, cancel, confirm };
}

/** The finished arc: its close, with the way back in at Beige behind one confirm. */
function CompletedArc({ metta }: { metta: ReturnType<typeof useMettaReturn> }): React.JSX.Element {
  const relaunch = useRelaunchConfirm(metta.relaunch);
  return (
    <>
      <ReturnCompletionCard
        onLeave={() => void metta.leave()}
        onRelaunch={relaunch.ask}
        releasedHabits={metta.releasedHabits}
        onRecommit={(habitId) => void metta.recommit([habitId])}
      />
      <ReturnRelaunchDialog
        visible={relaunch.open}
        pending={relaunch.pending}
        error={relaunch.error}
        onConfirm={relaunch.confirm}
        onCancel={relaunch.cancel}
      />
    </>
  );
}

/**
 * The running arc: complete, or underway with its habit triage (#3953) offered
 * above it while the server still asks. The triage is a declinable invitation,
 * so it never takes the arc card's place: the day's sit stays one tap away
 * (#3949) whether or not the habits have been sorted yet.
 */
function ActiveArc({
  metta,
  arc,
}: {
  metta: ReturnType<typeof useMettaReturn>;
  arc: ReturnArc;
}): React.JSX.Element {
  if (arc.complete) return <CompletedArc metta={metta} />;
  return (
    <>
      {metta.triageVisible ? (
        <HabitTriageCard
          pending={metta.triagePending}
          error={metta.triageError}
          onAnswer={(answer) => void metta.answerTriage(answer)}
          onDefer={() => void metta.deferTriage()}
        />
      ) : null}
      <View style={metta.triageVisible ? styles.followsTriage : undefined}>
        <ReturnArcCard
          weeks={metta.weeks}
          arc={arc}
          onPause={() => void metta.pause()}
          onResume={() => void metta.resume()}
          onLeave={() => void metta.leave()}
          onSit={metta.recordSit}
          satToday={metta.satToday}
        />
      </View>
    </>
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

const styles = StyleSheet.create({
  // The gap a second card in the stack keeps from the first, as the resting card does.
  followsTriage: { marginTop: spacing(1) },
});

export default ReturnStack;
