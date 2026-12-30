import { create } from 'zustand';

import { vault, type VaultPraxisList } from '@/api';
import { captureAuthScope, isAuthScopeCurrent } from '@/api/sessionToken';
import { registerStoreReset } from '@/store/registry';

/**
 * Your Corpus's Praxis pages (``GET /vault/praxis``, #3908), read beside the
 * dashboard's own read each time the screen comes into focus.
 *
 * A separate read rather than a field of ``GET /vault/pipeline`` because it is
 * a separate call to the Corpus, gated on its own contract: a Corpus that
 * cannot list praxis still answers everything else. Every answer is bound to
 * the account and session it was asked under, and the store is cleared on
 * every account boundary, so one account's pages never render on another's
 * screen.
 *
 * ``behind`` is true when the latest read brought no listing: it failed, or the
 * Corpus could not be read. The listing before it stays, never emptied, and the
 * screen asks again (#4210).
 */

interface PraxisState {
  answer: VaultPraxisList | null;
  behind: boolean;
}

const INITIAL: PraxisState = { answer: null, behind: false };

const usePraxisState = create<PraxisState>(() => INITIAL);
let generation = 0;

registerStoreReset(() => {
  generation += 1;
  usePraxisState.setState(INITIAL);
});

/** Read the Praxis pages once. Resolves ``true`` when an answer landed for this account. */
export async function refreshVaultPraxis(): Promise<boolean> {
  const epoch = generation;
  const scope = captureAuthScope();
  const current = (): boolean => generation === epoch && isAuthScopeCurrent(scope);
  try {
    const answer = await vault.praxis();
    if (!current()) return false;
    usePraxisState.setState(
      answer.vault_unreachable ? { behind: true } : { answer, behind: false },
    );
    return true;
  } catch {
    if (current()) usePraxisState.setState({ behind: true });
    return false;
  }
}

/** The Praxis listing as last known, null before one came, and whether the latest read brought none. */
export function useVaultPraxis(): PraxisState {
  return usePraxisState((state) => state);
}
