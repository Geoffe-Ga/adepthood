import { useCallback, useEffect, useRef, useState } from 'react';

import { mettaReturn, type MettaReturnState } from '@/api';
import { captureAuthScope, getAuthSession } from '@/api/sessionToken';
import { useAuth } from '@/context/AuthContext';
import { useMountedRef } from '@/hooks/useMountedRef';
import {
  loadReturnOfferDismissed,
  saveReturnOfferDismissed,
  type ReturnOfferIdentity,
} from '@/storage/returnOfferStorage';
import { useActiveUser, useActiveUserGeneration } from '@/storage/useActiveUser';
import {
  getActiveUser,
  getActiveUserGeneration,
  isActiveUserTransitioning,
  parseUserId,
} from '@/storage/userScope';
import { decodeJwtPayload } from '@/utils/token';

const EMPTY: MettaReturnState = {
  eligible: false,
  weeks: [],
  arc: null,
  offer_episode: null,
  offer_dismissed: false,
  released_habits: [],
};
interface ReturnScope {
  generation: number;
  credentials: { userId: number; token: string } | null;
  current: () => boolean;
}
interface MountedReturnScope extends ReturnScope {
  /**
   * Identifies the signed-in owner session, ``null`` while unauthorized. Unlike
   * ``current`` it survives a same-account token renewal, so owner-bound
   * transient UI resets on a genuine lifecycle change, not every rotation.
   */
  session: string | null;
  /**
   * ``current`` without the mount term: the same account, generation and auth
   * session still hold. A decline tapped before the read landed outlives the
   * card that took it (#4049), so it is fenced by this, never by the mount.
   */
  live: () => boolean;
}
type Publish = (_state: MettaReturnState) => void;

function cacheChoice(identity: ReturnOfferIdentity): void {
  void saveReturnOfferDismissed(identity, true).catch(() => {
    // A failed write cannot decline a different episode or account.
  });
}
function offerChanged(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 409;
}
function identityFor(scope: ReturnScope, state: MettaReturnState): ReturnOfferIdentity | null {
  if (scope.credentials === null || state.offer_episode === null) return null;
  return { userId: scope.credentials.userId, episode: state.offer_episode };
}

/** Keep credentials and namespace together, including an A → B → A without a render. */
function useReturnScope(): MountedReturnScope {
  const { token } = useAuth();
  const owner = useActiveUser();
  const generation = useActiveUserGeneration();
  const mounted = useMountedRef();
  const {
    owner: scopeOwner,
    generation: scopeGeneration,
    session: scopeSession,
  } = captureAuthScope();
  // Cleanup moves the generation (and re-renders this hook) while the outgoing
  // token and namespace are still in hand; nothing is authorized until the
  // incoming scope is committed (#3368).
  const authorized =
    !isActiveUserTransitioning() &&
    owner !== null &&
    token !== null &&
    parseUserId(decodeJwtPayload(token)?.sub) === owner;
  const live = useCallback(
    () =>
      authorized &&
      scopeOwner === owner &&
      scopeGeneration === generation &&
      getActiveUser() === scopeOwner &&
      getActiveUserGeneration() === scopeGeneration &&
      getAuthSession() === scopeSession,
    [authorized, owner, generation, scopeOwner, scopeGeneration, scopeSession],
  );
  const current = useCallback(() => mounted.current && live(), [mounted, live]);
  return {
    generation,
    live,
    session: authorized ? `${owner}@${generation}@${scopeSession}` : null,
    current,
    credentials: authorized && owner !== null && token !== null ? { userId: owner, token } : null,
  };
}

async function reload(scope: ReturnScope, publish: Publish): Promise<void> {
  if (!scope.current() || scope.credentials === null) return;
  try {
    await acceptState(scope, await mettaReturn.state(scope.credentials.token), publish);
  } catch {
    // An unconfirmed read leaves the current local choice quiet.
  }
}
async function confirmChoice(
  scope: ReturnScope,
  identity: ReturnOfferIdentity,
  publish: Publish,
): Promise<void> {
  if (!scope.current() || scope.credentials === null) return;
  try {
    const confirmed = await mettaReturn.dismissOffer(
      { expected_offer_episode: identity.episode },
      scope.credentials.token,
    );
    await acceptState(scope, confirmed, publish);
  } catch (error) {
    if (offerChanged(error)) await reload(scope, publish);
    // Uncertain writes retain only this account's observed episode choice.
  }
}
/**
 * Publish a landed state, retrying this device's unconfirmed choice for it.
 * Resolves whether that state's offer is declined (by the server or by this
 * device's pending choice), so a caller knows no further decline is owed.
 */
async function acceptState(
  scope: ReturnScope,
  state: MettaReturnState,
  publish: Publish,
): Promise<boolean> {
  if (!scope.current()) return false;
  const identity = identityFor(scope, state);
  if (identity === null || state.offer_dismissed) {
    publish(state);
    if (identity !== null) cacheChoice(identity);
    return state.offer_dismissed;
  }
  const pending = await loadReturnOfferDismissed(identity);
  if (!scope.current()) return false;
  publish({ ...state, offer_dismissed: pending });
  if (pending) await confirmChoice(scope, identity, publish);
  return pending;
}

/** Whether a landed state still carries an offer a "Not now" may decline. */
function offerLive(state: MettaReturnState): boolean {
  return (
    state.eligible && state.arc === null && !state.offer_dismissed && state.offer_episode !== null
  );
}

/**
 * One in-flight read, and whether a "Not now" was tapped before it landed
 * (#4049). The card is shown before its read lands (#3949) and the tap removes
 * it, so the decline is held here, on the read itself, and sent at most once
 * when that read lands -- fenced by ``live`` (account, generation, session),
 * never by the card's mount.
 */
interface HeldRead {
  generation: number;
  /** True until the read has landed and been accepted, or failed. */
  open: boolean;
  declined: boolean;
  /** The mount-independent scope a held decline is sent under. */
  scope: ReturnScope;
  /** Publishes a decline's result while a consumer is still mounted. */
  publish: Publish;
}

/** Send a held decline for the episode the read observed. */
async function declineHeld(held: HeldRead, state: MettaReturnState): Promise<void> {
  const identity = identityFor(held.scope, state);
  if (!held.scope.current() || identity === null) return;
  held.publish({ ...state, offer_dismissed: true });
  cacheChoice(identity);
  await confirmChoice(held.scope, identity, held.publish);
}

/**
 * The first read for a mount: accept what lands, then honour a "Not now" that
 * was tapped before it did. A decline tapped before the state arrived skips
 * acceptance (it would only publish the offer to be withdrawn); one tapped
 * while acceptance ran is owed only if acceptance found nothing declined.
 */
async function readAndHold(scope: ReturnScope, publish: Publish, held: HeldRead): Promise<void> {
  try {
    if (!scope.current() || scope.credentials === null) return;
    const state = await mettaReturn.state(scope.credentials.token);
    const early = held.declined && offerLive(state);
    const declined = early ? false : await acceptState(scope, state, publish);
    held.open = false;
    if (held.declined && !declined && offerLive(state)) await declineHeld(held, state);
  } catch {
    // An unconfirmed read leaves the current local choice quiet, and a held
    // decline with no observed episode has nothing it may safely send.
  } finally {
    held.open = false;
  }
}

/** Whether to read the state at all, and a key that asks for a fresh read. */
interface ReadOptions {
  enabled?: boolean;
  refreshKey?: number;
}

/** One ordered observation cell: reads lease it; mutations advance it. */
function useObservationCell(scope: ReturnScope) {
  const { generation, current } = scope;
  const [observation, setObservation] = useState({ generation: -1, state: EMPTY });
  const latest = useRef(observation);
  const revision = useRef(0);
  latest.current = observation;
  const publish = useCallback(
    (state: MettaReturnState): void => {
      if (!current()) return;
      revision.current += 1;
      latest.current = { generation, state };
      setObservation(latest.current);
    },
    [current, generation],
  );
  const invalidate = useCallback((): void => {
    if (current()) revision.current += 1;
  }, [current]);
  const update = useCallback(
    (change: (_state: MettaReturnState) => MettaReturnState): void => {
      if (!current()) return;
      revision.current += 1;
      setObservation((old) => {
        const next = { generation, state: change(old.state) };
        latest.current = next;
        return next;
      });
    },
    [current, generation],
  );
  const beginRead = useCallback((): Publish => {
    const lease = revision.current + 1;
    revision.current = lease;
    return (state: MettaReturnState): void => {
      if (!current() || revision.current !== lease) return;
      latest.current = { generation, state };
      setObservation(latest.current);
    };
  }, [current, generation]);
  return { observation, latest, publish, invalidate, update, beginRead };
}

function useObservation(
  scope: MountedReturnScope,
  { enabled = true, refreshKey = 0 }: ReadOptions,
) {
  const { generation, current, live } = scope;
  const credentials = scope.credentials;
  const token = credentials?.token;
  const userId = credentials?.userId;
  const cell = useObservationCell(scope);
  const { observation, latest, publish, invalidate, update, beginRead } = cell;
  const state = current() && observation.generation === generation ? observation.state : EMPTY;
  // The generation whose first read has finished, landed or failed alike, so a
  // surface can wait for the Return instead of flashing what it would replace
  // (#3973). A refresh never moves it back: a re-read keeps what is shown.
  const [settledFor, setSettledFor] = useState<number | null>(null);
  const heldRead = useRef<HeldRead | null>(null);
  // Token renewal starts a fresh read inside the same auth lineage. A
  // monotonic lease orders those reads without rejecting surviving mutations.
  useEffect(() => {
    // A disabled read stays EMPTY: a declined ring costs no request at all.
    if (!enabled) return;
    const publishRead = beginRead();
    // Rebuild the immutable captured scope from primitive dependencies so state
    // updates do not start another read or replace an in-flight observation.
    const captured = userId === undefined || token === undefined ? null : { userId, token };
    const held: HeldRead = {
      generation,
      open: true,
      declined: false,
      scope: { generation, current: live, credentials: captured },
      publish,
    };
    heldRead.current = held;
    void readAndHold({ generation, current, credentials: captured }, publishRead, held).finally(
      () => {
        if (current()) setSettledFor(generation);
      },
    );
  }, [generation, current, live, userId, token, enabled, refreshKey, beginRead, publish]);
  const settled = !enabled || settledFor === generation;
  return { state, settled, latest, heldRead, publish, invalidate, update };
}

function useDeclineEpisode(scope: ReturnScope, observation: ReturnType<typeof useObservation>) {
  const { generation, current } = scope;
  const { state, latest, heldRead, publish } = observation;
  const token = scope.credentials?.token ?? null;
  const userId = scope.credentials?.userId;
  const dismissOffer = useCallback(async (): Promise<void> => {
    if (!current()) return;
    if (latest.current.generation !== generation) {
      // Nothing observed yet: hold the decline on the in-flight read (#4049).
      const held = heldRead.current;
      if (held?.open === true && held.generation === generation) held.declined = true;
      return;
    }
    if (latest.current.state.offer_episode !== state.offer_episode) return;
    const captured = {
      generation,
      current,
      credentials: userId === undefined || token === null ? null : { userId, token },
    };
    const identity = identityFor(captured, state);
    if (identity === null) return;
    publish({ ...state, offer_dismissed: true });
    cacheChoice(identity);
    await confirmChoice(captured, identity, publish);
  }, [current, latest, heldRead, generation, userId, token, state, publish]);
  return dismissOffer;
}

function useStateWriters(scope: ReturnScope, update: ReturnType<typeof useObservation>['update']) {
  const { current } = scope;
  const setArc = useCallback(
    (arc: MettaReturnState['arc']): void => {
      if (current()) update((state) => ({ ...state, arc }));
    },
    [current, update],
  );
  const setReleasedHabits = useCallback(
    (released_habits: MettaReturnState['released_habits']): void => {
      if (current()) update((state) => ({ ...state, released_habits }));
    },
    [current, update],
  );
  /** Take the arc and the habit marks from a triage or settle answer (#3953). */
  const applyHabitState = useCallback(
    (next: MettaReturnState): void => {
      if (current())
        update((state) => ({
          ...state,
          arc: next.arc,
          released_habits: next.released_habits,
          rescore_habit_ids: next.rescore_habit_ids,
        }));
    },
    [current, update],
  );
  return { setArc, setReleasedHabits, applyHabitState };
}

/** Load and decline only an observed server episode, never a guessed coordinate. */
export function useReturnOfferState(options: ReadOptions = {}) {
  const scope = useReturnScope();
  const observation = useObservation(scope, options);
  const dismissOffer = useDeclineEpisode(scope, observation);
  const writers = useStateWriters(scope, observation.update);
  const state = observation.state;
  return {
    ...state,
    loaded: observation.settled,
    dismissed: state.offer_dismissed,
    releasedHabits: state.released_habits,
    rescoreHabitIds: state.rescore_habit_ids ?? [],
    current: scope.current,
    session: scope.session,
    token: scope.credentials?.token ?? null,
    beginMutation: observation.invalidate,
    ...writers,
    dismissOffer,
  };
}
