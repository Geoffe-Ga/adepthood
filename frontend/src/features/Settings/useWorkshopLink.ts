/**
 * Whether a Workshop account can be linked here, whether one is, and the two
 * things a person can do about it (#4058, ADR 0016).
 *
 * Linking goes through the Workshop's own sign-in page (``useWorkshopPrompt``),
 * and the server, not the app, learns who signed in there.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { WORKSHOP_LINK_FAILED, WORKSHOP_UNLINK_FAILED } from './workshopLinkCopy';

import { ApiError, workshopLink, type WorkshopLinkStatus, type WorkshopSignInOffer } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { useWorkshopPrompt } from '@/features/Auth/useWorkshopPrompt';
import { captureCourseSession } from '@/features/Course/courseSession';

const ALREADY_LINKED = 'workshop_account_already_linked';

/** What the row knows, and how each action reports back to it. */
export interface WorkshopLink {
  status: WorkshopLinkStatus | null;
  /** The one line under the row after a link that did not go through. */
  error: string | null;
  /** Linking and unlinking both leave Habit Goblin off (#4186). */
  setLinked: (_linked: boolean) => void;
  setHabitsAllowed: (_allowed: boolean) => void;
  setError: (_error: string | null) => void;
  reread: () => void;
}

/** ``status`` with Habit Goblin on or off; the same where there is no such switch. */
function withHabits(status: WorkshopLinkStatus, allowed: boolean): WorkshopLinkStatus {
  return status.habits === undefined
    ? status
    : { ...status, habits: { ...status.habits, allowed } };
}

/**
 * Read once on mount. No answer leaves nothing to show, and says nothing. An
 * answer that was already on its way when something here changed is dropped: it
 * may describe how things stood before.
 */
export function useWorkshopLink(): WorkshopLink {
  const [status, setStatus] = useState<WorkshopLinkStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const changes = useRef(0);
  const reread = useCallback((): void => {
    const asOf = changes.current;
    workshopLink.read().then(
      (answer) => {
        if (live.current && changes.current === asOf) setStatus(answer);
      },
      () => undefined,
    );
  }, []);
  useEffect(() => {
    live.current = true;
    reread();
    return () => {
      live.current = false;
    };
  }, [reread]);
  const change = useCallback((next: (_from: WorkshopLinkStatus) => WorkshopLinkStatus): void => {
    changes.current += 1;
    setStatus((current) => (current === null ? null : next(current)));
  }, []);
  const setLinked = useCallback(
    (linked: boolean): void => change((from) => withHabits({ ...from, linked }, false)),
    [change],
  );
  const setHabitsAllowed = useCallback(
    (allowed: boolean): void => change((from) => withHabits(from, allowed)),
    [change],
  );
  return { status, error, setLinked, setHabitsAllowed, setError, reread };
}

/** ``start`` opens the Workshop's sign-in and links whoever signs in there. */
export function useLinking(
  offer: WorkshopSignInOffer,
  link: WorkshopLink,
): { pending: boolean; start: () => void } {
  const prompt = useWorkshopPrompt(offer);
  const { setError, setLinked, reread } = link;
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const run = useCallback(async (): Promise<void> => {
    const session = captureCourseSession();
    if (prompt === null || session === null) return;
    const outcome = await prompt();
    // Somebody else may be signed in by now. The link was asked for by whoever
    // pressed, so it is made for them or not at all.
    if (outcome.kind === 'turned-back' || !session.current()) return;
    if (outcome.kind === 'failed') {
      setError(WORKSHOP_LINK_FAILED);
      return;
    }
    await workshopLink.link(outcome.signIn, session.token);
    setLinked(true);
  }, [prompt, setError, setLinked]);

  const start = useCallback((): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    run()
      .catch((failure: unknown) => {
        setError(formatApiError(failure, { fallback: WORKSHOP_LINK_FAILED }));
        if (failure instanceof ApiError && failure.detail === ALREADY_LINKED) reread();
      })
      .finally(() => {
        inFlight.current = false;
        setPending(false);
      });
  }, [reread, run, setError]);

  return { pending, start };
}

export interface Unlinking {
  open: boolean;
  pending: boolean;
  error: string | null;
  ask: () => void;
  cancel: () => void;
  confirm: () => void;
}

/** One question, then the link is removed. A refusal keeps the question open. */
export function useUnlinking(link: WorkshopLink): Unlinking {
  const { setError: setRowError, setLinked } = link;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const ask = useCallback((): void => {
    setRowError(null);
    setError(null);
    setOpen(true);
  }, [setRowError]);
  const cancel = useCallback((): void => setOpen(false), []);
  const confirm = useCallback((): void => {
    const session = captureCourseSession();
    if (inFlight.current || session === null) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    workshopLink
      .unlink(session.token)
      .then(
        () => {
          setOpen(false);
          setLinked(false);
        },
        (failure: unknown) =>
          setError(formatApiError(failure, { fallback: WORKSHOP_UNLINK_FAILED })),
      )
      .finally(() => {
        inFlight.current = false;
        setPending(false);
      });
  }, [setLinked]);
  return { open, pending, error, ask, cancel, confirm };
}
