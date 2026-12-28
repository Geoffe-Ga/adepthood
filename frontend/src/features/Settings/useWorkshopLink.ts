/**
 * Whether a Workshop account can be linked here, whether one is, and the two
 * things a person can do about it (#4058, ADR 0016).
 *
 * Linking opens the Workshop's own sign-in page and comes back with a one-time
 * code. The app cannot use that code and does not try: it hands it to the
 * server, with the secret this attempt was started with, and the server learns
 * from Clerk who signed in.
 */
import { makeRedirectUri, useAuthRequest } from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';

import { WORKSHOP_LINK_FAILED, WORKSHOP_UNLINK_FAILED } from './workshopLinkCopy';

import {
  ApiError,
  workshopLink,
  type WorkshopLinkStatus,
  type WorkshopSignIn,
  type WorkshopSignInOffer,
} from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { captureCourseSession } from '@/features/Course/courseSession';

// On web the Workshop's page opens in a window of its own, which comes back to
// this app and has to hand its result to the window that opened it. Must run at
// module scope, before any component mounts.
WebBrowser.maybeCompleteAuthSession();

/**
 * Where the Workshop sends people back to: a path on this web address, or the
 * app's own scheme on a phone. Both are registered with Clerk (DEPLOYMENT.md).
 */
const RETURN_PATH = 'workshop-link';

/** Who the person is, and nothing else about them. */
const SCOPES = ['openid'];

/** What the Workshop reports when somebody turns back: a choice, not a failure. */
const DECLINED_CODE = 'access_denied';

const ALREADY_LINKED = 'workshop_account_already_linked';

type AuthRequest = NonNullable<ReturnType<typeof useAuthRequest>[0]>;
type SignInResult = Awaited<ReturnType<ReturnType<typeof useAuthRequest>[2]>>;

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

/** What came back from the Workshop's page. */
type Outcome =
  { kind: 'signed-in'; signIn: WorkshopSignIn } | { kind: 'turned-back' } | { kind: 'failed' };

const TURNED_AROUND: Outcome = { kind: 'turned-back' };

/** Read the result; ``success`` only means the Workshop's page came back at all. */
function outcomeOf(result: SignInResult, request: AuthRequest): Outcome {
  if (result.type !== 'success' && result.type !== 'error') return TURNED_AROUND;
  if ((result.error?.code ?? result.params?.error) === DECLINED_CODE) return TURNED_AROUND;
  const code = result.type === 'success' ? result.params.code : undefined;
  if (code === undefined || request.codeVerifier === undefined) return { kind: 'failed' };
  return {
    kind: 'signed-in',
    signIn: {
      code,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
    },
  };
}

/** ``start`` opens the Workshop's sign-in and links whoever signs in there. */
export function useLinking(
  offer: WorkshopSignInOffer,
  link: WorkshopLink,
): { pending: boolean; start: () => void } {
  const [request, , promptAsync] = useAuthRequest(
    {
      clientId: offer.client_id,
      redirectUri: makeRedirectUri({ path: RETURN_PATH }),
      scopes: SCOPES,
    },
    { authorizationEndpoint: offer.authorization_endpoint },
  );
  const { setError, setLinked, reread } = link;
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const run = useCallback(async (): Promise<void> => {
    const session = captureCourseSession();
    if (request === null || session === null) return;
    const outcome = outcomeOf(await promptAsync(), request);
    // Somebody else may be signed in by now. The link was asked for by whoever
    // pressed, so it is made for them or not at all.
    if (outcome.kind === 'turned-back' || !session.current()) return;
    if (outcome.kind === 'failed') {
      setError(WORKSHOP_LINK_FAILED);
      return;
    }
    await workshopLink.link(outcome.signIn, session.token);
    setLinked(true);
  }, [promptAsync, request, setError, setLinked]);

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
