import { useEffect } from 'react';
import { create } from 'zustand';

import { depthPreferences } from '../api';
import type { DepthPreferences, DepthPreferencesUpdate } from '../api';

import { registerStoreReset } from './registry';

import {
  loadCachedDepthPreferences,
  saveCachedDepthPreferences,
} from '@/storage/depthPreferencesStorage';
import { useActiveUserGeneration } from '@/storage/useActiveUser';
import { getActiveUser, getActiveUserGeneration } from '@/storage/userScope';

/**
 * Depth-preferences store — the client-side mirror of the "you choose your
 * depth" ring toggles. Every ring is on by default, matching the product
 * principle that nothing is gated: a user opts *out* of a depth, never in.
 *
 * ``update`` waits for confirmation before publishing the submitted flags.
 * The backend changes each submitted ring independently; per-field request
 * ordering keeps an old full response from undoing another confirmed choice.
 * A failed call leaves the current flags untouched.
 *
 * Every confirmed server answer is also remembered on the device, per account
 * (``depthPreferencesStorage``). A cold start publishes that copy first
 * (``hydrateFromCache``), so the shell opens on the screens the person kept
 * rather than flashing the Journal home until the server answers; the server's
 * answer then reconciles it through the usual fences.
 */
export interface DepthPreferencesStoreState {
  enable_habits: boolean;
  enable_practices: boolean;
  enable_course: boolean;
  enable_sangha: boolean;
  /** Screen flags (#4017): Journal, Prompts and Map, which have no ring of their own. */
  enable_journal: boolean;
  enable_prompts: boolean;
  enable_map: boolean;
  /** The device's copy for this account has been read (published or absent). */
  cacheReady: boolean;
  /** The server has answered a read or write for this account since the last reset. */
  serverConfirmed: boolean;

  /** Fetch the current ring toggles and replace local state with the result. */
  load: (_token?: string) => Promise<void>;
  /** Flip one or more rings; stores confirmed submitted flags on resolve. */
  update: (_partial: DepthPreferencesUpdate, _token?: string) => Promise<void>;
  /** Wipe every field back to the all-on defaults on logout. */
  reset: () => void;
}

const INITIAL_FLAGS: DepthPreferences = {
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};

const INITIAL_STATE = { ...INITIAL_FLAGS, cacheReady: false, serverConfirmed: false };

type Field = keyof DepthPreferences;
type Revisions = Partial<Record<Field, number>>;
const FIELDS = Object.keys(INITIAL_FLAGS) as Field[];
/** Ordering invariants (all counters are process-local, never server versions):
 * - generation plus the account epoch invalidates every response after reset or
 *   account replacement, including A -> B -> A. requestSequence orders starts.
 * - written records the latest issued PATCH for each field; pendingWrites counts
 *   unsettled PATCHes. GET publishes only if no write was pending at its start
 *   or completion, no write was issued meanwhile, and no newer GET confirmed it.
 * - confirmedWrites orders successful PATCHes per field, so a late older echo
 *   cannot undo a newer confirmation. Each echo owns only its submitted fields,
 *   plus never-read/never-written fields recovered from an initial GET failure.
 * - confirmedReads prevents backwards GET publication and records recovered
 *   unknown fields. A failed write publishes nothing and only releases its
 *   pending count; its issued revision still fences pre-write GET snapshots.
 * Every field in INITIAL_FLAGS -- rings and screen flags alike -- gets its own
 * fences, so a new flag is ordered the moment it is added there.
 * Reset clears the four maps and advances generation, never reusing old fences.
 */
let generation = 0;
let requestSequence = 0;
let written: Revisions = {};
let confirmedWrites: Revisions = {};
let pendingWrites: Revisions = {};
let confirmedReads: Revisions = {};

function sessionGuard(): () => boolean {
  const owner = getActiveUser();
  const epoch = generation;
  const ownerEpoch = getActiveUserGeneration();
  return () =>
    getActiveUser() === owner && getActiveUserGeneration() === ownerEpoch && generation === epoch;
}

/**
 * A cached copy fills only fields the server has neither answered nor been
 * asked to change this session: it is a guess, so any server word outranks it.
 */
function cachedFields(cached: DepthPreferences): DepthPreferencesUpdate {
  const result: DepthPreferencesUpdate = {};
  for (const field of FIELDS) {
    if (written[field] === undefined && confirmedReads[field] === undefined) {
      result[field] = cached[field];
    }
  }
  return result;
}

/** The flags the store currently holds, as the device copy records them. */
function currentFlags(state: DepthPreferencesStoreState): DepthPreferences {
  const flags = { ...INITIAL_FLAGS };
  for (const field of FIELDS) flags[field] = state[field];
  return flags;
}

/** A read cannot know a field while its write is unsettled, or undo a later write. */
function readResponse(): (_prefs: DepthPreferences) => DepthPreferencesUpdate {
  const current = sessionGuard();
  const sequence = ++requestSequence;
  const revisions = { ...written };
  const unsettled = { ...pendingWrites };
  return (prefs) => {
    if (!current()) return {};
    const result: DepthPreferencesUpdate = {};
    for (const field of FIELDS) {
      const unchanged = revisions[field] === written[field];
      const idle = !unsettled[field] && !pendingWrites[field];
      if (!unchanged || !idle || sequence < (confirmedReads[field] ?? 0)) continue;
      confirmedReads[field] = sequence;
      result[field] = prefs[field];
    }
    return result;
  };
}

/** The backend changes submitted fields independently; compare write confirmations per field. */
function writeResponse(partial: DepthPreferencesUpdate) {
  const current = sessionGuard();
  const sequence = ++requestSequence;
  const fields = Object.keys(partial) as Field[];
  for (const field of fields) {
    written[field] = sequence;
    pendingWrites[field] = (pendingWrites[field] ?? 0) + 1;
  }
  return {
    apply: (prefs: DepthPreferences): DepthPreferencesUpdate => {
      if (!current()) return {};
      const result: DepthPreferencesUpdate = {};
      // A PATCH is also the first authoritative snapshot when initial GETs
      // failed. Recover only fields never read or written; independent writes
      // and previously confirmed snapshots retain their existing fences.
      for (const field of FIELDS) {
        if (written[field] === undefined && confirmedReads[field] === undefined) {
          confirmedReads[field] = sequence;
          result[field] = prefs[field];
        }
      }
      for (const field of fields) {
        if (sequence < (confirmedWrites[field] ?? 0)) continue;
        confirmedWrites[field] = sequence;
        result[field] = prefs[field];
      }
      return result;
    },
    settle: () => {
      if (!current()) return;
      for (const field of fields) pendingWrites[field] = (pendingWrites[field] ?? 1) - 1;
    },
  };
}

export const useDepthPreferencesStore = create<DepthPreferencesStoreState>((set) => ({
  ...INITIAL_STATE,

  load: async (token) => {
    const current = sessionGuard();
    const confirmedFields = readResponse();
    try {
      const prefs = await depthPreferences.get(token);
      set(confirmedFields(prefs));
      if (current()) rememberConfirmed();
    } catch {
      // Leave the existing flags intact — a failed read must not flip a ring.
    }
  },

  update: async (partial, token) => {
    const current = sessionGuard();
    const response = writeResponse(partial);
    try {
      const prefs = await depthPreferences.update(partial, token);
      // Only this request's submitted fields are authoritative in its full echo.
      set(response.apply(prefs));
      if (current()) rememberConfirmed();
    } catch {
      // Leave the existing flags intact — a failed update must not flip a ring.
    } finally {
      response.settle();
    }
  },

  reset: () => {
    generation += 1;
    written = {};
    confirmedWrites = {};
    pendingWrites = {};
    confirmedReads = {};
    set({ ...INITIAL_STATE });
  },
}));

/** Mark the server as heard from and keep what the store now holds on the device. */
function rememberConfirmed(): void {
  useDepthPreferencesStore.setState({ serverConfirmed: true });
  void saveCachedDepthPreferences(currentFlags(useDepthPreferencesStore.getState()));
}

/**
 * Publish the device's copy of this account's last-known choices, then mark
 * the cache ready, so the shell can open on the screens the person kept. A copy
 * read for an account that has since left, or before a reset, is dropped and
 * readiness left unset: the next account's session reads its own copy.
 */
export async function hydrateFromCache(): Promise<void> {
  const current = sessionGuard();
  const cached = await loadCachedDepthPreferences();
  if (!current()) return;
  useDepthPreferencesStore.setState({
    ...(cached ? cachedFields(cached) : {}),
    cacheReady: true,
  });
}

// Publish our reset to the shared registry so a single ``resetAllStores()``
// call in AuthContext.logout clears every store, including this one.
registerStoreReset(() => {
  useDepthPreferencesStore.getState().reset();
});

/**
 * Whether the device copy of this account's choices has been read, reading it
 * when not. The shell waits on this so it opens on the screens the person kept
 * (#4047 follow-up). Re-runs when the account changes, because a read captured
 * for the previous account is dropped and leaves readiness unset.
 */
export function useCachedDepthPreferencesReady(): boolean {
  const ready = useDepthPreferencesStore(selectCacheReady);
  const accountGeneration = useActiveUserGeneration();
  useEffect(() => {
    if (!ready) void hydrateFromCache();
  }, [ready, accountGeneration]);
  return ready;
}

// ---------------------------------------------------------------------------
// Stable action exports — module-level bound references to the store actions so
// a consumer can call them without subscribing (they never change identity,
// making them safe dependency-free deps in a mount-only effect).
// ---------------------------------------------------------------------------

/** Fetch the current ring toggles and replace local state with the result. */
export const load = (token?: string): Promise<void> =>
  useDepthPreferencesStore.getState().load(token);

/** Flip one or more rings; stores confirmed submitted flags on resolve. */
export const update = (partial: DepthPreferencesUpdate, token?: string): Promise<void> =>
  useDepthPreferencesStore.getState().update(partial, token);

// ---------------------------------------------------------------------------
// Selectors — narrow state subscriptions. Zustand compares the returned value
// with ``Object.is``, so components re-render only when their slice changes.
// ---------------------------------------------------------------------------

export const selectEnableHabits = (state: DepthPreferencesStoreState): boolean =>
  state.enable_habits;
export const selectEnablePractices = (state: DepthPreferencesStoreState): boolean =>
  state.enable_practices;
export const selectEnableCourse = (state: DepthPreferencesStoreState): boolean =>
  state.enable_course;
export const selectEnableSangha = (state: DepthPreferencesStoreState): boolean =>
  state.enable_sangha;
export const selectEnableJournal = (state: DepthPreferencesStoreState): boolean =>
  state.enable_journal;
export const selectEnablePrompts = (state: DepthPreferencesStoreState): boolean =>
  state.enable_prompts;
export const selectEnableMap = (state: DepthPreferencesStoreState): boolean => state.enable_map;
export const selectCacheReady = (state: DepthPreferencesStoreState): boolean => state.cacheReady;
export const selectServerConfirmed = (state: DepthPreferencesStoreState): boolean =>
  state.serverConfirmed;
