/**
 * ``useMettaReturn`` — loads the Return surface on mount and drives its
 * lifecycle without ever nagging.
 *
 * Silent by default: a failed load leaves everything empty rather than crashing
 * the tab, and the offer only becomes visible when the person is eligible, a
 * contraction is currently observed, they have not already set the offer aside,
 * and no arc is running. ``dismissOffer`` hides the offer and persists the
 * decline; ``start``/``pause``/``resume``/``leave``/``recordSit``/``relaunch`` commit the
 * local arc only after the API confirms — a rejected call propagates the error and leaves the
 * arc unchanged. An unmount guard keeps late resolutions from setting state on a
 * dead hook.
 */
import { useCallback, useEffect, useState } from 'react';

import { useContractionSignalActive } from './contractionSignal';
import { RETURN_TRIAGE_SAVE_ERROR } from './returnCopy';
import { useReturnOfferState } from './useReturnOfferState';

import { mettaReturn } from '@/api';
import type {
  HabitTriageAnswer,
  MettaReturnState,
  ReleasedHabit,
  ReturnArc,
  ReturnWeek,
} from '@/api';
import { useAuth } from '@/context/AuthContext';
import { stageService } from '@/features/Map/services/stageService';
import { todayInUserTZ } from '@/utils/dateUtils';

export interface UseMettaReturnResult {
  /**
   * Whether the first read has finished, landed or failed alike (#3973). A
   * surface that the Return would replace waits on it instead of flashing what
   * it replaces; a refresh never moves it back to false.
   */
  loaded: boolean;
  eligible: boolean;
  weeks: ReturnWeek[];
  arc: ReturnArc | null;
  /** Whether today's sit is already noted, read in the user's own zone (#3951). */
  satToday: boolean;
  offerVisible: boolean;
  /**
   * Whether a "Not now" here has a server-side decline to persist: the offer is
   * visible, or the first read has not landed yet while a contraction is seen
   * (#4049). In the second case ``dismissOffer`` holds the decline on that read
   * and sends it once the read lands, only if the offer it shows is still live.
   */
  offerDeclinable: boolean;
  /** The arc is running and its habit triage has not been answered or set aside (#3953). */
  triageVisible: boolean;
  /** The arc is running and its triage was set aside: a quiet entry may offer it. */
  triageDeferred: boolean;
  triagePending: boolean;
  triageError: string | null;
  releasedHabits: ReleasedHabit[];
  /** Habits marked "re-weigh later" whose re-score has not run (#3953). */
  rescoreHabitIds: number[];
  dismissOffer: () => Promise<void>;
  start: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  leave: () => Promise<void>;
  /** Note one finished daily sit (#3951); rejects when the note could not be made. */
  recordSit: (_startedAt: string, _endedAt: string) => Promise<void>;
  /**
   * Begin this cycle again at Beige once the arc is finished (#3952), then
   * re-read the stages so the Map and Course move with it; rejects on refusal.
   */
  relaunch: () => Promise<void>;
  /** Answer the habit triage; resolves whether it was saved, else ``triageError`` says so. */
  answerTriage: (_answer: HabitTriageAnswer) => Promise<boolean>;
  /** Set the triage aside ("not now"): the card closes at once. */
  deferTriage: () => Promise<void>;
  /** Clear the re-weigh marks the re-score covered; rejects when it could not. */
  settleRescore: (_habitIds: number[]) => Promise<void>;
  recommit: (_habitIds: number[]) => Promise<void>;
}

interface HabitTriageActions {
  triagePending: boolean;
  triageError: string | null;
  answerTriage: (_answer: HabitTriageAnswer) => Promise<boolean>;
  deferTriage: () => Promise<void>;
  settleRescore: (_habitIds: number[]) => Promise<void>;
  recommit: (_habitIds: number[]) => Promise<void>;
}

interface TriageWriters {
  setArc: (_arc: ReturnArc | null) => void;
  setReleasedHabits: (_habits: ReleasedHabit[]) => void;
  applyHabitState: (_state: MettaReturnState) => void;
}

interface TriageFence {
  current: () => boolean;
  token: string | null;
  beginMutation: () => void;
}

/**
 * Own the habit triage (#3953): the answer and the "not now".
 *
 * Whether the triage is asked is the server's word (``arc.triage``), so every
 * device agrees and a same-account token renewal cannot close it mid-choice
 * (#3374). Its saving and error state reset with the owner ``session``;
 * requests capture the latest credential and stay fenced by ``current``.
 */
function useTriageAnswer(
  fence: TriageFence,
  session: string | null,
  arc: ReturnArc | null,
  writers: TriageWriters,
): Pick<HabitTriageActions, 'triagePending' | 'triageError' | 'answerTriage' | 'deferTriage'> {
  const { current, token, beginMutation } = fence;
  const { setArc, applyHabitState } = writers;
  const [triagePending, setTriagePending] = useState(false);
  const [triageError, setTriageError] = useState<string | null>(null);
  useEffect(() => {
    setTriagePending(false);
    setTriageError(null);
  }, [session]);
  const answerTriage = useCallback(
    async (answer: HabitTriageAnswer): Promise<boolean> => {
      if (!current() || token === null) return false;
      beginMutation();
      setTriagePending(true);
      setTriageError(null);
      try {
        const next = await mettaReturn.triage(answer, token);
        applyHabitState(next);
        return current();
      } catch {
        // Nothing moved on the server, so the card stays with the choices made
        // and says so plainly; Not now is still there.
        if (current()) setTriageError(RETURN_TRIAGE_SAVE_ERROR);
        return false;
      } finally {
        if (current()) setTriagePending(false);
      }
    },
    [current, token, applyHabitState, beginMutation],
  );
  const deferTriage = useCallback(async (): Promise<void> => {
    if (!current() || token === null || arc === null) return;
    beginMutation();
    // Close the card at once: "not now" must never strand the person on it.
    setArc({ ...arc, triage: 'deferred' });
    setTriageError(null);
    try {
      applyHabitState(await mettaReturn.deferTriage(token));
    } catch {
      // Unrecorded, the next read simply asks again; nothing else rides on it.
    }
  }, [current, token, arc, setArc, applyHabitState, beginMutation]);
  return { triagePending, triageError, answerTriage, deferTriage };
}

/** The re-weigh settle and taking a resting habit up again. */
function useHabitCommitments(
  fence: TriageFence,
  writers: TriageWriters,
): Pick<HabitTriageActions, 'settleRescore' | 'recommit'> {
  const { current, token, beginMutation } = fence;
  const { setReleasedHabits, applyHabitState } = writers;
  const settleRescore = useCallback(
    async (habitIds: number[]): Promise<void> => {
      if (!current() || token === null || habitIds.length === 0) return;
      beginMutation();
      applyHabitState(await mettaReturn.settleRescore(habitIds, token));
    },
    [current, token, applyHabitState, beginMutation],
  );
  const recommit = useCallback(
    async (habitIds: number[]): Promise<void> => {
      if (!current() || token === null) return;
      beginMutation();
      try {
        const updated = await mettaReturn.recommit(habitIds, token);
        if (current()) setReleasedHabits(updated);
      } catch {
        // Recommit is dispatched fire-and-forget (`void recommit(...)`), so a
        // rejected call resolves silently and leaves the resting list untouched
        // rather than raising an unhandled rejection.
      }
    },
    [current, token, setReleasedHabits, beginMutation],
  );
  return { settleRescore, recommit };
}

interface ArcLifecycle {
  start: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  leave: () => Promise<void>;
  recordSit: (_startedAt: string, _endedAt: string) => Promise<void>;
}

/** Drive the arc lifecycle, committing the local arc only after the API confirms. */
function useArcLifecycle(
  current: () => boolean,
  token: string | null,
  setArc: (_arc: ReturnArc | null) => void,
  beginMutation: () => void,
): ArcLifecycle {
  const start = useCallback(async (): Promise<void> => {
    if (!current() || token === null) return;
    beginMutation();
    const started = await mettaReturn.start(token);
    if (current()) setArc(started);
  }, [current, token, setArc, beginMutation]);
  const runLifecycle = useCallback(
    async (call: () => Promise<ReturnArc>): Promise<void> => {
      if (!current()) return;
      beginMutation();
      const updated = await call();
      if (current()) setArc(updated);
    },
    [current, setArc, beginMutation],
  );
  const pause = useCallback(
    () => runLifecycle(() => mettaReturn.pause(token ?? undefined)),
    [runLifecycle, token],
  );
  const resume = useCallback(
    () => runLifecycle(() => mettaReturn.resume(token ?? undefined)),
    [runLifecycle, token],
  );
  const leave = useCallback(async (): Promise<void> => {
    if (!current() || token === null) return;
    beginMutation();
    await mettaReturn.leave(token);
    if (current()) setArc(null);
  }, [current, token, setArc, beginMutation]);
  const recordSit = useCallback(
    (startedAt: string, endedAt: string) =>
      runLifecycle(() => mettaReturn.sit(startedAt, endedAt, token ?? undefined)),
    [runLifecycle, token],
  );
  return { start, pause, resume, leave, recordSit };
}

/**
 * Begin the cycle again at Beige: the server moves the stage and sets the arc
 * down, then the stage store is re-read in the account zone so every surface
 * counts from the new start day (#3702's reason for passing ``tz``). A refusal
 * rejects before anything local moves; once the server has relaunched, a
 * failed re-read never rejects.
 */
function useRelaunch(
  current: () => boolean,
  token: string | null,
  setArc: (_arc: ReturnArc | null) => void,
  beginMutation: () => void,
): () => Promise<void> {
  const { userTimezone } = useAuth();
  return useCallback(async (): Promise<void> => {
    if (!current() || token === null) return;
    beginMutation();
    await mettaReturn.relaunch(token);
    if (!current()) return;
    setArc(null);
    try {
      await stageService.loadStages(token, userTimezone);
    } catch {
      // The relaunch is already committed, so a failed re-read must not tell
      // the person nothing changed; the next Map or Course read catches up.
    }
  }, [current, token, setArc, beginMutation, userTimezone]);
}

/** How a caller wants the Return state read. */
export interface UseMettaReturnOptions {
  /** False skips the read entirely, e.g. while the habits ring is declined. */
  enabled?: boolean;
  /** Re-read the state whenever this changes. */
  refreshKey?: number;
}

/** What a running arc's triage asks of the surfaces, read from the server's word. */
function triageFlags(arc: ReturnArc | null): { visible: boolean; deferred: boolean } {
  if (arc === null || arc.complete) return { visible: false, deferred: false };
  return { visible: arc.triage === 'pending', deferred: arc.triage === 'deferred' };
}

export function useMettaReturn(options: UseMettaReturnOptions = {}): UseMettaReturnResult {
  const loaded = useReturnOfferState(options);
  const contractionActive = useContractionSignalActive();
  const triage = useTriageAnswer(loaded, loaded.session, loaded.arc, loaded);
  const commitments = useHabitCommitments(loaded, loaded);
  const { start, pause, resume, leave, recordSit } = useArcLifecycle(
    loaded.current,
    loaded.token,
    loaded.setArc,
    loaded.beginMutation,
  );
  const relaunch = useRelaunch(loaded.current, loaded.token, loaded.setArc, loaded.beginMutation);
  const { userTimezone } = useAuth();
  const lastSatOn = loaded.arc?.last_sat_on ?? null;
  const satToday = lastSatOn !== null && lastSatOn === todayInUserTZ(userTimezone);
  const dismissOffer = loaded.dismissOffer;
  const flags = triageFlags(loaded.arc);
  const offerVisible =
    loaded.eligible && contractionActive && !loaded.dismissed && loaded.arc === null;
  const offerDeclinable = offerVisible || (!loaded.loaded && contractionActive);

  return {
    loaded: loaded.loaded,
    eligible: loaded.eligible,
    weeks: loaded.weeks,
    arc: loaded.arc,
    satToday,
    offerVisible,
    offerDeclinable,
    triageVisible: flags.visible,
    triageDeferred: flags.deferred,
    triagePending: triage.triagePending,
    triageError: triage.triageError,
    releasedHabits: loaded.releasedHabits,
    rescoreHabitIds: loaded.rescoreHabitIds,
    dismissOffer,
    start,
    pause,
    resume,
    leave,
    recordSit,
    relaunch,
    answerTriage: triage.answerTriage,
    deferTriage: triage.deferTriage,
    settleRescore: commitments.settleRescore,
    recommit: commitments.recommit,
  };
}
