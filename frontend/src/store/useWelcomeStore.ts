// First-run state for the program welcome (issue #836). The SERVER owns the
// per-account ``has_seen_welcome`` flag after login; AsyncStorage is only an
// offline/latency cache. On mount we hydrate from ``GET /ui-flags`` and re-seed
// the local cache to match, falling back to the cache when the server is
// unreachable. This keeps the intro per-account instead of per-device.
//
// The same GET says whether an account that saw the welcome before the screen
// chooser existed still owes that chooser (#4047 follow-up). That flag has no
// local cache: when the server cannot be reached it reads as owed nothing, so
// the chooser waits for a session that can save its answer.
import { useCallback, useEffect } from 'react';
import { create } from 'zustand';

import { uiFlags } from '../api';
import {
  clearHasSeenWelcome,
  loadHasSeenWelcome,
  saveHasSeenWelcome,
} from '../storage/welcomeStorage';

import { registerStoreReset } from './registry';

import { reportDiagnostic } from '@/observability/diagnostics';

export interface WelcomeStoreState {
  // ``null`` while the persisted flag has not yet been read from storage; the
  // welcome gate stays closed until hydration resolves so returning users never
  // see a flash of the intro on cold start.
  hasSeenWelcome: boolean | null;
  // ``null`` until hydrated; ``true`` while this account still owes the
  // one-time screen chooser.
  screenChooserPending: boolean | null;
  // Seed from storage on boot without re-writing it.
  hydrateHasSeenWelcome: (_seen: boolean) => void;
  // Seed whether the screen chooser is still owed.
  hydrateScreenChooserPending: (_pending: boolean) => void;
  // Mark the welcome complete (Begin or Skip); persists local + syncs server.
  markWelcomeSeen: (_token?: string) => void;
  // Mark the one-time screen chooser answered (Begin or Skip); syncs server.
  markScreenChooserSeen: (_token?: string) => void;
  // BUG-FE-STATE-001: wipe on logout. Also clears persisted storage.
  reset: () => void;
}

const INITIAL_STATE = {
  hasSeenWelcome: null as boolean | null,
  screenChooserPending: null as boolean | null,
};

const persistAsync = (seen: boolean): void => {
  const op = seen ? saveHasSeenWelcome() : clearHasSeenWelcome();
  op.catch(() => {
    reportDiagnostic('storage_write_failed', { storage: 'welcome' });
  });
};

// Server is source of truth after login; fall back to the local cache only when
// the GET rejects (offline / 401). Kept flat to stay well under the cognitive
// complexity budget.
interface ResolvedFlags {
  seen: boolean;
  chooserPending: boolean;
}

async function resolveWelcomeFlags(token?: string): Promise<ResolvedFlags> {
  try {
    const flags = await uiFlags.get(token);
    return { seen: flags.has_seen_welcome, chooserPending: flags.screen_chooser_pending };
  } catch {
    return { seen: await loadHasSeenWelcome(), chooserPending: false };
  }
}

export const useWelcomeStore = create<WelcomeStoreState>((set) => ({
  ...INITIAL_STATE,

  hydrateHasSeenWelcome: (seen) => {
    set({ hasSeenWelcome: seen });
  },
  hydrateScreenChooserPending: (pending) => {
    set({ screenChooserPending: pending });
  },
  markWelcomeSeen: (token) => {
    set({ hasSeenWelcome: true });
    persistAsync(true);
    uiFlags.update({ has_seen_welcome: true }, token).catch(() => {
      reportDiagnostic('storage_write_failed', { storage: 'welcome' });
    });
  },
  markScreenChooserSeen: (token) => {
    set({ screenChooserPending: false });
    uiFlags.update({ screen_chooser_pending: false }, token).catch(() => {
      reportDiagnostic('storage_write_failed', { storage: 'welcome' });
    });
  },
  reset: () => {
    set({ ...INITIAL_STATE });
    persistAsync(false);
  },
}));

registerStoreReset(() => {
  useWelcomeStore.getState().reset();
});

export interface FirstRun {
  // ``true`` only once storage has resolved and the flag is unset; ``false``
  // before hydration and for returning users.
  isFirstRun: boolean;
  // ``true`` once the persisted flag has been read (regardless of its value).
  hydrated: boolean;
  // Persist the flag and close the welcome gate (Begin or Skip).
  markSeen: () => void;
  // ``true`` once hydrated for an account that saw the welcome before the
  // screen chooser existed and has not answered it yet (#4047 follow-up).
  needsScreenChooser: boolean;
  // Record the one-time chooser as answered (Begin or Skip).
  markScreenChooserSeen: () => void;
}

/**
 * First-run gate for the program welcome. On mount it hydrates the flag from the
 * server (``GET /ui-flags``, source of truth after login), re-seeding the local
 * cache both directions, and falls back to that cache when the server is
 * unreachable. ``isFirstRun`` is ``true`` exactly when the flag resolves to
 * unset; it flips to ``false`` the moment ``markSeen`` runs, so the welcome
 * shows once per account and never again. Without a token it stays unhydrated.
 */
export function useFirstRun(token?: string | null): FirstRun {
  const normalizedToken = token ?? undefined;
  const hasSeenWelcome = useWelcomeStore((s) => s.hasSeenWelcome);
  const hydrate = useWelcomeStore((s) => s.hydrateHasSeenWelcome);
  const markWelcomeSeen = useWelcomeStore((s) => s.markWelcomeSeen);
  const screenChooserPending = useWelcomeStore((s) => s.screenChooserPending);
  const hydrateChooser = useWelcomeStore((s) => s.hydrateScreenChooserPending);
  const markChooserSeen = useWelcomeStore((s) => s.markScreenChooserSeen);

  useEffect(() => {
    // The flag belongs to an account, so with nobody signed in there is nothing
    // to ask. An account taking over at the re-auth sheet passes through here:
    // its stores are wiped before its token arrives, and a tokenless read then
    // answered 401 and played the welcome over the page they came to (#3319).
    if (hasSeenWelcome !== null || normalizedToken === undefined) return;
    let cancelled = false;
    void resolveWelcomeFlags(normalizedToken).then(({ seen, chooserPending }) => {
      if (cancelled) return;
      hydrateChooser(chooserPending);
      hydrate(seen);
      persistAsync(seen);
    });
    return () => {
      cancelled = true;
    };
  }, [hasSeenWelcome, hydrate, hydrateChooser, normalizedToken]);

  const markSeen = useCallback(() => {
    markWelcomeSeen(normalizedToken);
  }, [markWelcomeSeen, normalizedToken]);

  const markScreenChooserSeen = useCallback(() => {
    markChooserSeen(normalizedToken);
  }, [markChooserSeen, normalizedToken]);

  return {
    isFirstRun: hasSeenWelcome === false,
    hydrated: hasSeenWelcome !== null,
    markSeen,
    needsScreenChooser: hasSeenWelcome === true && screenChooserPending === true,
    markScreenChooserSeen,
  };
}
