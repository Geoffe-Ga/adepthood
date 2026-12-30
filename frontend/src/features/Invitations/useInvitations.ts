/**
 * ``useInvitations`` — loads the pending invitation surface on mount and decays
 * it one tap at a time.
 *
 * Silent by default: an empty list is the common, un-nagging case. ``dismiss``
 * removes the row optimistically, calls ``invitations.dismiss`` (idempotent),
 * and reverts on error. A per-id guard prevents a double-tap from double-firing,
 * and an unmount guard keeps late resolutions from setting state on a dead hook.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import { invitations } from '@/api';
import type { Invitation } from '@/api';
import { useAuth } from '@/context/AuthContext';
import { useMountedRef } from '@/hooks/useMountedRef';
import { getActiveUser } from '@/storage/userScope';

export interface UseInvitationsResult {
  invitations: Invitation[];
  dismiss: (_id: number) => Promise<void>;
}

/**
 * Whose invitations these are: the account the device's caches are scoped to,
 * or the session's own token when no account is in scope.
 *
 * Everything here that asks "is this still the same person?" -- the load that
 * starts a new generation, and the late answers that must not land on somebody
 * else -- compares two results of this one function. So it has to hold still
 * for as long as one account is signed in, although its token does not.
 *
 * It does, because of when ``AuthContext`` moves the scope (``setActiveUser``):
 *
 *  - cold start: ``scopeResumedSession`` names the stored token's account
 *    before that token reaches React state;
 *  - sign-in: ``adoptDeviceOwner`` names the incoming account, again before the
 *    token is published. Arriving over another account's session, this is the
 *    change that rightly starts afresh;
 *  - sign-out: ``tearDownSession`` clears it to ``null``, with the token;
 *  - a token refresh (``saveTokenThenApply``) and an expired session waiting on
 *    the re-auth sheet (``clearTokenForReauth``) change the token and leave the
 *    scope alone. Signing the same account back in finds the scope as it was.
 *
 * So a refresh never passes through ``null``, and the token fallback is not
 * what keeps a signed-in account recognisable. It speaks only where there is no
 * account to name: signed out, or a stored token whose subject will not parse,
 * which runs its whole session unscoped. In that session a refresh does look
 * like a new owner, and the list is simply read again.
 *
 * Whoever changes the login or refresh flow: clearing the scope during a
 * refresh would make every refresh a change of owner here, forgetting a decline
 * still in flight. ``useInvitations.test.tsx`` pins the rotation, the account
 * switch and the unscoped session.
 */
function invitationOwner(token: string | null): number | string | null {
  return getActiveUser() ?? token;
}

/** Return the list without the invitation carrying ``id`` (order-preserving). */
function withoutId(list: Invitation[], id: number): Invitation[] {
  return list.filter((invitation) => invitation.id !== id);
}

/** Restore one failed row against the original server order, never a whole snapshot. */
function restoreRow(current: Invitation[], original: Invitation[], id: number): Invitation[] {
  const row = original.find((item) => item.id === id);
  if (!row || current.some((item) => item.id === id)) return current;
  const order = new Map(original.map((item, index) => [item.id, index]));
  return [...current, row].sort(
    (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity),
  );
}

interface InvitationState {
  itemsRef: MutableRefObject<Invitation[]>;
  originalRef: MutableRefObject<Invitation[]>;
  pendingIdsRef: MutableRefObject<Set<number>>;
  generation: MutableRefObject<number>;
  currentToken: MutableRefObject<string | null>;
  mountedRef: MutableRefObject<boolean>;
}

async function dismissRow(
  id: number,
  state: InvitationState,
  publish: (_next: Invitation[]) => void,
): Promise<void> {
  const { pendingIdsRef, itemsRef, originalRef, generation, currentToken, mountedRef } = state;
  const pending = pendingIdsRef.current;
  if (pending.has(id) || !itemsRef.current.some((item) => item.id === id)) return;
  pending.add(id);
  const requestGeneration = generation.current;
  const owner = invitationOwner(currentToken.current);
  const token = currentToken.current;
  const original = originalRef.current;
  publish(withoutId(itemsRef.current, id));
  try {
    await invitations.dismiss(id, token ?? undefined);
  } catch (err) {
    if (
      mountedRef.current &&
      generation.current === requestGeneration &&
      invitationOwner(currentToken.current) === owner
    ) {
      publish(restoreRow(itemsRef.current, original, id));
    }
    throw err;
  } finally {
    pending.delete(id);
  }
}

function loadRows(state: InvitationState, publish: (_next: Invitation[]) => void): () => void {
  const { generation, pendingIdsRef, originalRef, mountedRef, currentToken } = state;
  const requestGeneration = ++generation.current;
  const owner = invitationOwner(currentToken.current);
  const token = currentToken.current;
  pendingIdsRef.current = new Set();
  originalRef.current = [];
  publish([]);
  void invitations
    .list(token ?? undefined)
    .then((loaded) => {
      if (
        !mountedRef.current ||
        generation.current !== requestGeneration ||
        invitationOwner(currentToken.current) !== owner
      )
        return;
      originalRef.current = loaded;
      publish(loaded);
    })
    .catch(() => {
      // A failed load stays silent — invitations must never nag or crash the tab.
    });
  return () => {
    generation.current += 1;
  };
}

/**
 * @param refreshKey - Re-read the list whenever this changes. The shelf's stack
 *   reads once per owner; the Notification Center's count (#3142) passes a key
 *   that moves on refocus, so a card dismissed elsewhere leaves its count.
 */
export function useInvitations(refreshKey = 0): UseInvitationsResult {
  const { token } = useAuth();
  const [items, setItems] = useState<Invitation[]>([]);
  const itemsRef = useRef<Invitation[]>([]);
  const originalRef = useRef<Invitation[]>([]);
  const pendingIdsRef = useRef<Set<number>>(new Set());
  const generation = useRef(0);
  const currentToken = useRef(token);
  currentToken.current = token;
  const mountedRef = useMountedRef();
  const state = useRef({
    itemsRef,
    originalRef,
    pendingIdsRef,
    generation,
    currentToken,
    mountedRef,
  });
  const owner = invitationOwner(token);
  const publish = useCallback((next: Invitation[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  // A token refresh keeps this account's pending choices; a different owner starts afresh.
  useEffect(() => loadRows(state.current, publish), [owner, publish, refreshKey]);
  const dismiss = useCallback((id: number) => dismissRow(id, state.current, publish), [publish]);
  return { invitations: items, dismiss };
}
