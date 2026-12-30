/**
 * ``useReturnPractice`` — what the Practice tab needs of the Return (#3973).
 *
 * While an arc runs (resting included: the arc's card still offers the day's
 * sit while it rests), the tab plays this week's metta in place of the
 * person's own practice; once the arc ends, or while none runs, ``week`` is
 * null and the tab is the person's own again. ``loaded`` holds the tab on its
 * loading state until the first read has settled, so it never flashes the
 * practice the Return is about to replace.
 *
 * The Return is part of the habits ring, so the read is skipped entirely while
 * that ring is declined. It is re-read each time the tab regains focus, so an
 * arc begun or set down elsewhere moves the tab with it.
 */
import { returnWeekOf } from './returnWeekPractice';
import { useMettaReturn, type UseMettaReturnResult } from './useMettaReturn';

import type { ReturnArc, ReturnWeek } from '@/api';
import { useRingEnabled } from '@/features/Depth/depthRings';
import { useFocusRefreshKey } from '@/hooks/useFocusRefreshKey';

export interface ReturnPractice {
  /** Whether the first read has settled; until then the tab decides nothing. */
  loaded: boolean;
  /** The running arc, or null when none runs or it has come full round. */
  arc: ReturnArc | null;
  /** This week of the running arc, or null when the tab is the person's own. */
  week: ReturnWeek | null;
  /** Whether today's sit is already noted. */
  satToday: boolean;
  /** Note one finished sit; rejects when the note could not be made. */
  recordSit: UseMettaReturnResult['recordSit'];
}

export function useReturnPractice(): ReturnPractice {
  const enabled = useRingEnabled('habits');
  const metta = useMettaReturn({ enabled, refreshKey: useFocusRefreshKey() });
  const arc = metta.arc !== null && !metta.arc.complete ? metta.arc : null;
  return {
    loaded: metta.loaded,
    arc,
    week: arc === null ? null : returnWeekOf(metta.weeks, arc),
    satToday: metta.satToday,
    recordSit: metta.recordSit,
  };
}
