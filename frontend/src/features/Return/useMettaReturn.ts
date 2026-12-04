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
import { useReturnOfferState } from './useReturnOfferState';

import { mettaReturn } from '@/api';
import type { ReleasedHabit, ReturnArc, ReturnWeek } from '@/api';
import { useAuth } from '@/context/AuthContext';
import { stageService } from '@/features/Map/services/stageService';
import { todayInUserTZ } from '@/utils/dateUtils';

export interface UseMettaReturnResult {
  eligible: boolean;
  weeks: ReturnWeek[];
  arc: ReturnArc | null;
  /** Whether today's sit is already noted, read in the user's own zone (#3951). */
  satToday: boolean;
  offerVisible: boolean;
  letGoVisible: boolean;
  releasedHabits: ReleasedHabit[];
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
  release: (_habitIds: number[]) => Promise<void>;
  recommit: (_habitIds: number[]) => Promise<void>;
  skipLetGo: () => void;
}

interface LetGoActions {
  letGoVisible: boolean;
  markStarted: () => void;
  skipLetGo: () => void;
  release: (_habitIds: number[]) => Promise<void>;
  recommit: (_habitIds: number[]) => Promise<void>;
}

/**
 * Own the let-go / re-commit moment: its visibility and the release/recommit calls.
 *
 * Visibility resets with the owner ``session``, not with ``current``: a
 * same-account token renewal mints a new ``current`` fence, and keying the
 * reset to it closed the prompt mid-choice (#3374). Requests still capture the
 * latest credential and stay fenced by ``current``.
 */
function useLetGoActions(
  current: () => boolean,
  session: string | null,
  token: string | null,
  setReleasedHabits: (_habits: ReleasedHabit[]) => void,
  beginMutation: () => void,
): LetGoActions {
  const [letGoVisible, setLetGoVisible] = useState(false);
  useEffect(() => setLetGoVisible(false), [session]);
  const markStarted = useCallback((): void => setLetGoVisible(true), []);
  const skipLetGo = useCallback((): void => {
    if (current()) setLetGoVisible(false);
  }, [current]);
  const release = useCallback(
    async (habitIds: number[]): Promise<void> => {
      if (!current() || token === null) return;
      beginMutation();
      try {
        const rested = await mettaReturn.release(habitIds, token);
        if (current()) setReleasedHabits(rested);
      } catch {
        // A failed release stays silent — letting go is a declinable invitation,
        // so even a rejected call (e.g. an empty selection the backend refuses)
        // closes the moment gently rather than stranding the person on the card.
      } finally {
        if (current()) setLetGoVisible(false);
      }
    },
    [current, token, setReleasedHabits, beginMutation],
  );
  const recommit = useCallback(
    async (habitIds: number[]): Promise<void> => {
      if (!current() || token === null) return;
      beginMutation();
      try {
        const updated = await mettaReturn.recommit(habitIds, token);
        if (current()) setReleasedHabits(updated);
      } catch {
        // Mirrors `release`'s hardening: recommit is dispatched fire-and-forget
        // (`void recommit(...)`), so a rejected call resolves silently and leaves
        // the resting list untouched rather than raising an unhandled rejection.
      }
    },
    [current, token, setReleasedHabits, beginMutation],
  );
  return { letGoVisible, markStarted, skipLetGo, release, recommit };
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
  onStarted: () => void,
  beginMutation: () => void,
): ArcLifecycle {
  const start = useCallback(async (): Promise<void> => {
    if (!current() || token === null) return;
    beginMutation();
    const started = await mettaReturn.start(token);
    if (current()) {
      setArc(started);
      onStarted();
    }
  }, [current, token, setArc, onStarted, beginMutation]);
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

export function useMettaReturn(options: UseMettaReturnOptions = {}): UseMettaReturnResult {
  const loaded = useReturnOfferState(options);
  const contractionActive = useContractionSignalActive();
  const { letGoVisible, markStarted, skipLetGo, release, recommit } = useLetGoActions(
    loaded.current,
    loaded.session,
    loaded.token,
    loaded.setReleasedHabits,
    loaded.beginMutation,
  );
  const { start, pause, resume, leave, recordSit } = useArcLifecycle(
    loaded.current,
    loaded.token,
    loaded.setArc,
    markStarted,
    loaded.beginMutation,
  );
  const relaunch = useRelaunch(loaded.current, loaded.token, loaded.setArc, loaded.beginMutation);
  const { userTimezone } = useAuth();
  const lastSatOn = loaded.arc?.last_sat_on ?? null;
  const satToday = lastSatOn !== null && lastSatOn === todayInUserTZ(userTimezone);
  const dismissOffer = loaded.dismissOffer;
  const offerVisible =
    loaded.eligible && contractionActive && !loaded.dismissed && loaded.arc === null;

  return {
    eligible: loaded.eligible,
    weeks: loaded.weeks,
    arc: loaded.arc,
    satToday,
    offerVisible,
    letGoVisible,
    releasedHabits: loaded.releasedHabits,
    dismissOffer,
    start,
    pause,
    resume,
    leave,
    recordSit,
    relaunch,
    release,
    recommit,
    skipLetGo,
  };
}
