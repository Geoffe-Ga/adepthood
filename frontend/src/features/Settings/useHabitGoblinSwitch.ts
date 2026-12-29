/**
 * Whether Habit Goblin may use this account's habits, and the one tap that
 * changes it (#4186).
 *
 * The switch moves at once and is put back if the server does not take the
 * change. A lost answer is not a refusal, so the server is then asked how things
 * stand: a switch that reads off while Habit Goblin can still see the habits
 * would be the worst thing this row could say.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { WorkshopLink } from './useWorkshopLink';
import { HABIT_GOBLIN_STILL_OFF, HABIT_GOBLIN_STILL_ON } from './workshopLinkCopy';

import { ApiError, workshopLink } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { captureCourseSession } from '@/features/Course/courseSession';

const NOT_LINKED = 'workshop_account_not_linked';

/** A change that did not go through: what was asked for, and why not. */
interface Refusal {
  asked: boolean;
  words: string;
}

export interface HabitGoblinSwitch {
  /** The one line under the row, gone once the switch holds what was asked. */
  error: string | null;
  set: (_next: boolean) => void;
}

/** Drive the switch, whose position ``allowed`` is kept in ``link``. */
export function useHabitGoblinSwitch(link: WorkshopLink, allowed: boolean): HabitGoblinSwitch {
  const { setHabitsAllowed, setLinked, setError: setLinkError, reread } = link;
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const inFlight = useRef(false);
  // Unlinking takes the row away. A change still on its way then has nothing
  // left to put back, even if the account has been linked again since.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const putBack = useCallback(
    (asked: boolean, failure: unknown): void => {
      if (!live.current) return;
      const words = formatApiError(failure, {
        fallback: asked ? HABIT_GOBLIN_STILL_OFF : HABIT_GOBLIN_STILL_ON,
      });
      if (failure instanceof ApiError && failure.detail === NOT_LINKED) {
        // This row goes with the link, so the words belong under the one that stays.
        setLinked(false);
        setLinkError(words);
        return;
      }
      setHabitsAllowed(!asked);
      setRefusal({ asked, words });
      reread();
    },
    [reread, setHabitsAllowed, setLinkError, setLinked],
  );

  const set = useCallback(
    (next: boolean): void => {
      const session = captureCourseSession();
      if (inFlight.current || session === null) return;
      inFlight.current = true;
      setRefusal(null);
      setHabitsAllowed(next);
      const { token } = session;
      (next ? workshopLink.allowHabits(token) : workshopLink.stopHabits(token))
        .catch((failure: unknown) => putBack(next, failure))
        .finally(() => {
          inFlight.current = false;
        });
    },
    [putBack, setHabitsAllowed],
  );

  return { error: refusal === null || refusal.asked === allowed ? null : refusal.words, set };
}
