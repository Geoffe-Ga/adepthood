/**
 * Whether to offer the screen chooser to an account that predates it (#4047
 * follow-up). Such an account has already seen the welcome, so the chooser is
 * offered on its own, once: its draft must start from the choices the account
 * already holds -- a ring it turned off before #4047 must not be switched back
 * on by a Begin that never showed it -- so the chooser waits for the server's
 * answer. If that read fails the chooser is not offered this session and stays
 * unseen for the next; the outcome is latched, so a later answer never swaps
 * the shell out from under someone already using it.
 */
import { useEffect, useState } from 'react';

import {
  load,
  selectServerConfirmed,
  useDepthPreferencesStore,
} from '@/store/useDepthPreferencesStore';

/** ``pending`` while the account's choices are read; then show or skip the chooser. */
export type ReturningChooserOutcome = 'pending' | 'show' | 'skip';

export function useReturningScreenChooser(
  token: string | null | undefined,
  needed: boolean,
): ReturningChooserOutcome {
  const [outcome, setOutcome] = useState<ReturningChooserOutcome>('pending');
  const active = needed && Boolean(token);

  useEffect(() => {
    if (!active || !token) return undefined;
    let cancelled = false;
    void load(token).then(() => {
      if (cancelled) return;
      setOutcome(selectServerConfirmed(useDepthPreferencesStore.getState()) ? 'show' : 'skip');
    });
    return () => {
      cancelled = true;
    };
  }, [active, token]);

  return active ? outcome : 'skip';
}
