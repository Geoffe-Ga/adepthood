/**
 * ``useLinkedHabitCheckOff`` — wraps a page's writing-session handler so a
 * finished session also checks off the habit the writer linked (#2861).
 *
 * Composed in ``EntryWritingSurfaces``, which serves both the ordinary journal
 * page and a quick-launched one, so a single seam covers both kinds of page.
 * It sits beside ``useQuickLaunchedSession`` rather than inside it: that hook
 * records practices and has no business with auth or ui-flags, and the screen
 * already lives under the ``AuthProvider`` this one reads.
 *
 * A quick-launched page also carries the habit linked to the practice it runs
 * (#4161). That habit is checked off by the same seam, so a session whose
 * practice and writing timer name the same habit logs it once, not twice.
 *
 * On mount it hydrates the link from ``GET /ui-flags`` (the server owns it, so a
 * fresh device honours a link made elsewhere). The returned handler always
 * calls the wrapped one first, then — only when a link is known — checks the
 * habit off, fire-and-forget: the page never waits on it and never hears of a
 * failure beyond a fixed diagnostic. Confirmed logs can supply a factual note
 * to the page, including a session the writer stopped early.
 *
 * A session can end before the mount read has answered — a slow network, or a
 * read that timed out or failed while the writer wrote. The link is the
 * server's, so "not known yet" is not "none": the session waits for the read
 * on the wire and, if that one does not answer, asks once more of its own.
 */
import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';

import { usePaymentScope } from './usePaymentScope';
import { checkOffLinkedHabit } from './writingHabitCheckOff';
import type { LoggedWritingSession, WritingSessionResult } from './writingSession';

import { useToast } from '@/components/ToastProvider';
import { useAuth } from '@/context/AuthContext';
import {
  getWritingHabitLinkGeneration,
  isWritingHabitLinkReadInFlight,
  markWritingHabitLinkPicks,
  useWritingHabitLinkStore,
  wasLinkPickedAfter,
} from '@/store/useWritingHabitLinkStore';

type SessionHandler = (_result: WritingSessionResult) => void;

/**
 * The linked habit as the server says it, or ``null`` when none or unknowable:
 * wait for the read already on the wire, and if no read has answered, ask once.
 * A habit the writer picks while this waits is for the next session, as it is
 * when the link was known all along, so it answers ``null`` too.
 */
async function linkOnceKnown(token: string | undefined): Promise<number | null> {
  const store = useWritingHabitLinkStore;
  const picksBefore = markWritingHabitLinkPicks();
  if (isWritingHabitLinkReadInFlight()) await store.getState().hydrate(token);
  if (!store.getState().hydrated) await store.getState().hydrate(token);
  const { hydrated, habitId } = store.getState();
  return hydrated && !wasLinkPickedAfter(picksBefore) ? habitId : null;
}

/** Whether the page that owns the hook is still mounted, read at any moment. */
function useMountedRef(): React.RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** The session a page last finished, and the logs it has been told of so far. */
interface FinishedSession {
  result: WritingSessionResult;
  logged: string[];
}

type CheckOff = (
  _habitId: number,
  _result: WritingSessionResult,
  _isLinkCurrent?: () => boolean,
) => void;

/** Check one habit off for a session, naming it in the page's note if it lands in time. */
function useCheckOff(
  latest: React.RefObject<FinishedSession | null>,
  currentSession: () => boolean,
  onLogged: ((_notice: LoggedWritingSession) => void) | undefined,
): CheckOff {
  const { userTimezone } = useAuth();
  const { showToast } = useToast();
  const mounted = useMountedRef();
  return useCallback(
    (habitId, result, isLinkCurrent = () => true) => {
      void checkOffLinkedHabit({
        habitId,
        result,
        tz: userTimezone,
        showToast,
        isCurrent: () => currentSession() && isLinkCurrent(),
        onLogged: (message) => {
          const session = latest.current;
          if (!mounted.current || session?.result !== result) return;
          // Two habits can come of one session; the note names both.
          session.logged.push(message);
          onLogged?.({ result, message: session.logged.join('\n') });
        },
      });
    },
    [currentSession, latest, mounted, onLogged, showToast, userTimezone],
  );
}

export function useLinkedHabitCheckOff(
  inner: SessionHandler,
  onLogged?: (_notice: LoggedWritingSession) => void,
  practiceHabitId?: number,
): SessionHandler {
  const { token } = useAuth();
  const currentSession = usePaymentScope();
  const latest = useRef<FinishedSession | null>(null);
  const checkOff = useCheckOff(latest, currentSession, onLogged);
  const hydrate = useWritingHabitLinkStore((state) => state.hydrate);

  useEffect(() => {
    void hydrate(token ?? undefined);
  }, [hydrate, token]);

  const checkOffWritingLink = useCallback(
    (habitId: number | null, result: WritingSessionResult) => {
      if (habitId === null || habitId === practiceHabitId) return;
      const linkGeneration = getWritingHabitLinkGeneration();
      checkOff(habitId, result, () => getWritingHabitLinkGeneration() === linkGeneration);
    },
    [checkOff, practiceHabitId],
  );

  return useCallback(
    (result: WritingSessionResult) => {
      latest.current = { result, logged: [] };
      inner(result);
      if (!currentSession()) return;
      if (practiceHabitId !== undefined) checkOff(practiceHabitId, result);
      // Read at the moment the session ends, not at render: a link chosen from
      // the offer mid-page must count for the very next session.
      const { habitId, hydrated } = useWritingHabitLinkStore.getState();
      if (hydrated) {
        checkOffWritingLink(habitId, result);
        return;
      }
      void linkOnceKnown(token ?? undefined).then((known) => {
        if (currentSession()) checkOffWritingLink(known, result);
      });
    },
    [checkOff, checkOffWritingLink, currentSession, inner, practiceHabitId, token],
  );
}
