/**
 * Which habit a finished writing session checks off (#2861).
 *
 * The SERVER owns the link — ``writing_session_habit_id`` on ``/ui-flags`` —
 * so a fresh device honours a choice made on another one. This store is only
 * the in-memory mirror, hydrated from ``GET /ui-flags`` on mount the way
 * ``useWelcomeStore`` is, and written through ``PATCH /ui-flags``.
 *
 * Two rules keep it honest:
 *
 * - **A failed read is not an answer.** ``hydrated`` turns true only when the
 *   server replied, so one flaky request cannot switch the check-off off for the
 *   rest of the session: the next mount asks again. Until then ``habitId`` is
 *   ``null``, which means "check nothing off" — the quiet default.
 * - **The server's echo is the truth.** ``setLink`` adopts the id the PATCH
 *   returned, never the one it sent, and a refused PATCH changes nothing.
 * - **An answer belongs to the account that asked.** Every ``reset`` (logout)
 *   bumps a generation; a read started before it is dropped when it lands, so
 *   one account's link can never surface under the next. The same holds for
 *   a write: a ``setLink`` whose PATCH lands after a ``reset`` is dropped, so
 *   it can neither repopulate a signed-out store nor overwrite the incoming
 *   account's link or readiness (#3378).
 */
import { create } from 'zustand';

import { uiFlags } from '../api';

import { registerStoreReset } from './registry';

import { reportDiagnostic } from '@/observability/diagnostics';

export interface WritingHabitLinkState {
  /** The linked habit's id, or ``null`` when none is linked (or not yet known). */
  habitId: number | null;
  /** Whether ``habitId`` came from the server, rather than being the default. */
  hydrated: boolean;
  /** Read the link from the server once; a no-op when already hydrated. */
  hydrate: (_token?: string) => Promise<void>;
  /** Link a habit (or clear with ``null``); resolves whether the server agreed. */
  setLink: (_habitId: number | null, _token?: string) => Promise<boolean>;
  /**
   * The linked habit was deleted on this device: forget it locally. The server
   * has already cleared its own copy (``delete_habit`` unlinks it).
   */
  forgetHabit: (_habitId: number) => void;
  /** Forget the link (logout). */
  reset: () => void;
}

/**
 * The server has answered, and its answer is "no habit is linked" (#3006).
 * An unhydrated store is NOT this: ``habitId`` is ``null`` there by default,
 * and a failed read is not an answer.
 */
export const selectKnownUnlinked = (state: WritingHabitLinkState): boolean =>
  state.hydrated && state.habitId === null;

const INITIAL_STATE = { habitId: null as number | null, hydrated: false };

/** The hydrate already on the wire, so concurrent mounts share one request. */
let inFlight: Promise<void> | null = null;

/** Whether a hydrate is on the wire now, which a late caller may wait on. */
export const isWritingHabitLinkReadInFlight = (): boolean => inFlight !== null;

/** Link changes and resets invalidate work started under an earlier link. */
let generation = 0;

export const getWritingHabitLinkGeneration = (): number => generation;

/**
 * Bumped only by ``reset`` (logout, or a wipe on an account switch), so a
 * ``setLink`` can tell "the account changed under me" apart from "another link
 * change of the same account landed first". Folding the two into
 * ``generation`` would make two quick picks by one account drop the later
 * answer, which is the server's latest truth.
 */
let accountEpoch = 0;

/** Picks the writer has made, in order, and the latest one the server took. */
let picksMade = 0;
let latestPickTaken = 0;

/** A mark in the order of picks, to hold against {@link wasLinkPickedAfter}. */
export const markWritingHabitLinkPicks = (): number => picksMade;

/**
 * Whether the link now held was picked after ``mark``. A session that ended
 * before the link was known must not take the habit picked once it was over:
 * that pick is for the next one.
 */
export const wasLinkPickedAfter = (mark: number): boolean => latestPickTaken > mark;

export const useWritingHabitLinkStore = create<WritingHabitLinkState>((set, get) => ({
  ...INITIAL_STATE,

  hydrate: (token) => {
    if (get().hydrated) return Promise.resolve();
    if (inFlight) return inFlight;
    // Started inside a ``then`` so even a synchronous throw from the client
    // lands in the ``catch`` below: a hydrate must never break the page that
    // asked for it.
    const startedIn = generation;
    const request = Promise.resolve()
      .then(() => uiFlags.get(token))
      .then((flags) => {
        if (startedIn !== generation) return;
        set({ habitId: flags.writing_session_habit_id, hydrated: true });
      })
      .catch(() => {
        reportDiagnostic('linked_habit_failed');
      })
      .finally(() => {
        if (inFlight === request) inFlight = null;
      });
    inFlight = request;
    return request;
  },

  setLink: async (habitId, token) => {
    const startedIn = accountEpoch;
    picksMade += 1;
    const pick = picksMade;
    try {
      const flags = await uiFlags.update({ writing_session_habit_id: habitId }, token);
      // The account that asked has gone; its answer is not this store's.
      if (startedIn !== accountEpoch) return false;
      latestPickTaken = Math.max(latestPickTaken, pick);
      set({ habitId: flags.writing_session_habit_id, hydrated: true });
      return true;
    } catch {
      reportDiagnostic('linked_habit_failed');
      return false;
    }
  },

  forgetHabit: (habitId) => {
    if (get().habitId === habitId) set({ habitId: null });
  },

  reset: () => {
    generation += 1;
    accountEpoch += 1;
    inFlight = null;
    set({ ...INITIAL_STATE });
  },
}));

useWritingHabitLinkStore.subscribe((state, previous) => {
  if (state.habitId !== previous.habitId) generation += 1;
});

registerStoreReset(() => {
  useWritingHabitLinkStore.getState().reset();
});
