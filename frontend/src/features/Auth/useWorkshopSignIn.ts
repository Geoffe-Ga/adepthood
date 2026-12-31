/**
 * "Sign in with Workshop": whether it is on offer here, and the one press that
 * goes to the Workshop's page and comes back signed in (ADR 0016).
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useWorkshopPrompt } from './useWorkshopPrompt';

import { auth, type WorkshopSignInOffer } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { useAuth } from '@/context/AuthContext';

/** Shown when it did not go through and the server gave no reason of its own. */
export const WORKSHOP_SIGN_IN_FAILED =
  "We couldn't finish that sign-in. Try again, or use your email instead.";

/**
 * How to start, once the server has said; ``null`` until then, where it offers
 * none, and when it does not answer. Email is always there, so nothing is said.
 */
export function useWorkshopOffer(): WorkshopSignInOffer | null {
  const [offer, setOffer] = useState<WorkshopSignInOffer | null>(null);
  useEffect(() => {
    let live = true;
    auth.workshopOffer().then(
      (answer) => {
        if (live) setOffer(answer.sign_in);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return offer;
}

export interface WorkshopSignInState {
  submitting: boolean;
  error: string | null;
  signIn: () => void;
}

export function useWorkshopSignIn(offer: WorkshopSignInOffer): WorkshopSignInState {
  const { loginWithWorkshop } = useAuth();
  const prompt = useWorkshopPrompt(offer);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (open: NonNullable<typeof prompt>): Promise<void> => {
      const outcome = await open();
      // The Workshop's window can outlive the screen that opened it. By then
      // somebody may have signed in another way, and this must not replace them.
      if (outcome.kind === 'turned-back' || !mounted.current) return;
      if (outcome.kind === 'failed') setError(WORKSHOP_SIGN_IN_FAILED);
      else await loginWithWorkshop(outcome.signIn);
    },
    [loginWithWorkshop],
  );

  const signIn = useCallback((): void => {
    if (inFlight.current || prompt === null) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    run(prompt)
      .catch((failure: unknown) => {
        if (mounted.current)
          setError(formatApiError(failure, { fallback: WORKSHOP_SIGN_IN_FAILED }));
      })
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setSubmitting(false);
      });
  }, [prompt, run]);

  return { submitting, error, signIn };
}
