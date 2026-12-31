/**
 * One question, then every session this account has is ended.
 *
 * The server goes first: this device is signed out only once it has said yes, so
 * a refusal never leaves somebody signed out here and still signed in elsewhere.
 */
import { useCallback, useRef, useState } from 'react';

import { SIGN_OUT_EVERYWHERE_FAILED } from './signOutEverywhereCopy';

import { auth } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { useAuth } from '@/context/AuthContext';
import { captureCourseSession } from '@/features/Course/courseSession';

export interface SignOutEverywhere {
  open: boolean;
  pending: boolean;
  error: string | null;
  ask: () => void;
  cancel: () => void;
  confirm: () => Promise<void>;
}

export function useSignOutEverywhere(): SignOutEverywhere {
  const { logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const ask = useCallback((): void => {
    setError(null);
    setOpen(true);
  }, []);
  const cancel = useCallback((): void => setOpen(false), []);
  const confirm = useCallback(async (): Promise<void> => {
    const session = captureCourseSession();
    if (inFlight.current || session === null) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      await auth.signOutEverywhere(session.token);
      // Somebody else may be signed in here by now, with a session of their own.
      if (session.current()) await logout();
    } catch (failure: unknown) {
      setError(formatApiError(failure, { fallback: SIGN_OUT_EVERYWHERE_FAILED }));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }, [logout]);
  return { open, pending, error, ask, cancel, confirm };
}
