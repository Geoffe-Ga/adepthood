/**
 * ``ReturnPracticeRecord`` — the foot of the Return's player: this week's
 * practices, and the habit linked to the practice the metta stands in for.
 *
 * While an arc runs the Practice tab plays the week's metta in place of the
 * person's own practice (#3973). The sit is their practice for the day, so it
 * fills the same weekly bar (#4157) and logs to the same linked habit (#4158)
 * as a sitting of the practice it replaces. The metta has no link of its own.
 *
 * It is a sibling of the sit, never its parent: the person's practice is read
 * while the timer may already be running, and nothing that arrives late may
 * remount the timer.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';

import PracticeHabitConnection from './PracticeHabitConnection';
import {
  PracticeHabitSessionControls,
  usePracticeHabitSession,
  type PracticeHabitBindings,
} from './PracticeHabitSessionProvider';

import type { ReturnArc } from '@/api';
import { captureAuthScope } from '@/api/sessionToken';
import type { useActivePractice } from '@/features/Practice/hooks/useActivePractice';
import type { SittingWindow } from '@/features/Practice/practiceHabitLogging';
import { notifyPracticeRecordSaved } from '@/features/Practice/practiceRecordEvents';
import WeeklyProgress from '@/features/Practice/WeeklyProgress';
import type { OnSitComplete } from '@/features/Return/useMettaSit';
import { getActiveUser, getActiveUserGeneration } from '@/storage/userScope';
import { dayKeyInTZ } from '@/utils/dateUtils';

interface NotedSitParams {
  arc: ReturnArc;
  timezone: string;
  /** Note the sit on the arc; rejects when the note could not be made. */
  record: OnSitComplete;
  refreshWeek: () => Promise<void>;
}

export interface NotedSit {
  onSitComplete: OnSitComplete;
  /** The day's first noted sit, until its habit log has been handed over. */
  unlogged: SittingWindow | null;
  markTaken: () => void;
}

/**
 * Note a sit, move the week, and hold the day's first one for its habit log.
 * The arc keeps one sit per local day, so a second sit that day counts nowhere
 * and logs nothing. A sit whose note failed is held only once a retry lands.
 */
export function useNotedSit({ arc, timezone, record, refreshWeek }: NotedSitParams): NotedSit {
  const [unlogged, setUnlogged] = useState<SittingWindow | null>(null);
  const lastSatOn = arc.last_sat_on;
  const onSitComplete = useCallback<OnSitComplete>(
    async (startedAt, endedAt) => {
      const firstToday = lastSatOn !== dayKeyInTZ(new Date(endedAt), timezone);
      const scope = captureAuthScope();
      await record(startedAt, endedAt);
      notifyPracticeRecordSaved(scope);
      void refreshWeek();
      if (firstToday) setUnlogged({ started_at: startedAt, ended_at: endedAt });
    },
    [lastSatOn, timezone, record, refreshWeek],
  );
  const markTaken = useCallback(() => setUnlogged(null), []);
  return { onSitComplete, unlogged, markTaken };
}

/** Hand the held sit to the linked-habit controller, once, whenever that is ready. */
function SitHabitLog({
  unlogged,
  markTaken,
}: Pick<NotedSit, 'unlogged' | 'markTaken'>): React.JSX.Element | null {
  const controller = usePracticeHabitSession();
  useEffect(() => {
    if (unlogged === null || controller === null) return;
    markTaken();
    void controller.onSat(unlogged);
  }, [unlogged, controller, markTaken]);
  return null;
}

interface Props {
  active: ReturnType<typeof useActivePractice>;
  timezone: string;
  weekCount: number;
  sit: NotedSit;
  /** Whether a sit holds the screen; the link controls step aside for it. */
  sitting: boolean;
  /** Injected by tests; the habit store's own bindings by default. */
  bindings?: PracticeHabitBindings;
}

export default function ReturnPracticeRecord({
  active,
  timezone,
  weekCount,
  sit,
  sitting,
  bindings,
}: Props): React.JSX.Element {
  const { activeUserPractice: adoption, practice } = active;
  return (
    <View testID="return-practice-record">
      {adoption && practice ? (
        <PracticeHabitConnection
          key={`${getActiveUserGeneration()}:${getActiveUser()}:${adoption.id}`}
          userPractice={adoption}
          practiceName={active.effectiveName ?? practice.name}
          timezone={timezone}
          bindings={bindings}
          onUpdated={active.updateActivePractice}
        >
          <SitHabitLog unlogged={sit.unlogged} markTaken={sit.markTaken} />
          {sitting ? null : <PracticeHabitSessionControls standingLink />}
        </PracticeHabitConnection>
      ) : null}
      <WeeklyProgress count={weekCount} />
    </View>
  );
}
