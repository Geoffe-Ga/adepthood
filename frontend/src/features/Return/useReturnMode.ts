/**
 * ``useReturnMode`` — the Return chosen on purpose (#3950).
 *
 * The Settings "Return mode" switch and the Map's Return entry both read this,
 * and this reads ``useMettaReturn``: one Return state, never a second store, so
 * the switch, the Map, the Journal card and the Notification Center agree. It
 * re-reads on focus, and skips the read entirely while the habits ring is
 * declined, exactly as the Notification Center does (#3073).
 *
 * Beginning is gated on the server's eligibility and on no arc running — never
 * on a contraction being seen or the offer having been set aside. Those govern
 * only the offers the app makes unprompted. Each move waits behind its confirm,
 * and cancelling either confirm changes nothing.
 */
import { useCallback, useRef, useState } from 'react';

import { RETURN_START_ERROR } from './returnCopy';
import { RETURN_LEAVE_ERROR, returnModeWeekLine } from './returnModeCopy';
import { useMettaReturn } from './useMettaReturn';

import type { ReturnArc, ReturnWeek } from '@/api';
import { useRingEnabled } from '@/features/Depth/depthRings';
import { useFocusRefreshKey } from '@/hooks/useFocusRefreshKey';

/** Which confirm is open, if any. */
export type ReturnModeConfirm = 'begin' | 'leave' | null;

export interface ReturnMode {
  /** False while the habits ring is declined: neither surface shows the Return then. */
  shown: boolean;
  eligible: boolean;
  arc: ReturnArc | null;
  weeks: ReturnWeek[];
  /** Eligible, and no arc running. */
  canBegin: boolean;
  /** The running arc's place, or ``null`` with none running. */
  weekLine: string | null;
  confirming: ReturnModeConfirm;
  /** A begin or leave is on its way to the server. */
  pending: boolean;
  /** The last move that did not go through, said plainly; cleared by the next ask. */
  error: string | null;
  askToBegin: () => void;
  askToLeave: () => void;
  cancel: () => void;
  confirmBegin: () => Promise<void>;
  confirmLeave: () => Promise<void>;
}

function weekTitle(weeks: readonly ReturnWeek[], week: number): string | null {
  return weeks.find((candidate) => candidate.week_number === week)?.title ?? null;
}

/** Run one confirmed move at a time, closing the confirm and keeping a failure's line. */
function useConfirmedMove(
  setConfirming: (_next: ReturnModeConfirm) => void,
  setError: (_next: string | null) => void,
): { pending: boolean; run: (_move: () => Promise<void>, _failure: string) => Promise<void> } {
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const run = useCallback(
    async (move: () => Promise<void>, failure: string): Promise<void> => {
      if (inFlight.current) return;
      inFlight.current = true;
      setPending(true);
      try {
        await move();
      } catch {
        setError(failure);
      } finally {
        inFlight.current = false;
        setPending(false);
        setConfirming(null);
      }
    },
    [setConfirming, setError],
  );
  return { pending, run };
}

export function useReturnMode(): ReturnMode {
  const shown = useRingEnabled('habits');
  const refreshKey = useFocusRefreshKey();
  const { eligible, weeks, arc, start, leave } = useMettaReturn({ enabled: shown, refreshKey });
  const [confirming, setConfirming] = useState<ReturnModeConfirm>(null);
  const [error, setError] = useState<string | null>(null);
  const { pending, run } = useConfirmedMove(setConfirming, setError);
  const canBegin = eligible && arc === null;
  const running = arc !== null;

  const askToBegin = useCallback((): void => {
    if (!canBegin) return;
    setError(null);
    setConfirming('begin');
  }, [canBegin]);
  const askToLeave = useCallback((): void => {
    if (!running) return;
    setError(null);
    setConfirming('leave');
  }, [running]);
  const cancel = useCallback((): void => setConfirming(null), []);
  const confirmBegin = useCallback(() => run(start, RETURN_START_ERROR), [run, start]);
  const confirmLeave = useCallback(() => run(leave, RETURN_LEAVE_ERROR), [run, leave]);

  return {
    shown,
    eligible,
    arc,
    weeks,
    canBegin,
    weekLine:
      arc === null ? null : returnModeWeekLine(arc.week, weekTitle(weeks, arc.week), arc.paused),
    confirming,
    pending,
    error,
    askToBegin,
    askToLeave,
    cancel,
    confirmBegin,
    confirmLeave,
  };
}
