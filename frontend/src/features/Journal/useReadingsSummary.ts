/**
 * `useReadingsSummary` owns the "Readings" tile's data: how much of the current
 * stage's reading is done. The server names the stage (`GET
 * /stages/program-calendar`, the source the Course tab opens on) and counts its
 * chapters, re-read on every return to the screen. Both answers belong to the
 * account session that asked; a later session drops them.
 */
import { useCallback, useRef, useState } from 'react';

import { course, stages } from '@/api';
import { captureCourseSession, type CourseSession } from '@/features/Course/courseSession';
import {
  useCourseSessionKey,
  useEachCourseSession,
} from '@/features/Course/courseSessionLifecycle';
import { useRefetchOnReturn } from '@/hooks/useRefetchOnReturn';

export type ReadingsSummary =
  | { status: 'loading' }
  /** No program yet. Counting would begin one, so the tile does not ask. */
  | { status: 'notStarted' }
  /** The stage is locked, or either read failed: there is no count to show. */
  | { status: 'unavailable' }
  | { status: 'ready'; stageNumber: number; readItems: number; totalItems: number };

const LOADING: ReadingsSummary = { status: 'loading' };

/**
 * The stage's counts, or null once the session that asked is over.
 *
 * The Course router starts a person's program on their first Course read, so a
 * tile on the Journal home must not send one for them: beginning is theirs to
 * choose, by opening Course. The calendar only looks, and says whether they have.
 */
async function fetchReadings(session: CourseSession): Promise<ReadingsSummary | null> {
  try {
    const calendar = await stages.programCalendar(session.token);
    if (!session.current()) return null;
    if (calendar.program_started_at === null) return { status: 'notStarted' };
    const stageNumber = calendar.current_stage;
    const progress = await course.stageProgress(stageNumber, session.token);
    return {
      status: 'ready',
      stageNumber,
      readItems: progress.read_items,
      totalItems: progress.total_items,
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export function useReadingsSummary(): ReadingsSummary {
  const sessionKey = useCourseSessionKey();
  const requestSeq = useRef(0);
  const [answer, setAnswer] = useState<{ key: string | null; summary: ReadingsSummary }>({
    key: null,
    summary: LOADING,
  });

  // A refresh leaves the last count up until the new one lands, so coming back
  // to the shelf never flashes a skeleton over a number that is still true.
  const read = useCallback(async () => {
    const session = captureCourseSession();
    if (sessionKey === null || session === null) return;
    const request = ++requestSeq.current;
    const summary = await fetchReadings(session);
    if (summary === null || request !== requestSeq.current || !session.current()) return;
    setAnswer({ key: sessionKey, summary });
  }, [sessionKey]);

  const start = useCallback(() => void read(), [read]);
  const supersede = useCallback(() => {
    requestSeq.current += 1;
  }, []);
  useEachCourseSession(sessionKey, start, supersede);
  useRefetchOnReturn(start);

  return sessionKey !== null && answer.key === sessionKey ? answer.summary : LOADING;
}
