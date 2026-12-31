/**
 * ``useResonance`` — drives an on-demand resonance pass for a journal entry.
 *
 * On open (entry already has an id) it loads existing marginalia and completion
 * suggestions. A request flushes the draft save first (so we resonate against
 * the *saved* latest body), calls the generate endpoint, and merges the returned
 * notes and suggestions. One request runs at a time so rapid taps can't
 * double-charge; errors (notably 402) are mapped to friendly copy and never
 * crash the page. Accept/dismiss each guard against a double in-flight tap.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';

import { aiAccessRevoked } from './aiAccessRevoked';
import { mergeByIdSorted, useHydrateOnOpen } from './entryList';
import { fundingOutcome } from './fundingOutcome';
import { generationRefusal } from './generationRefusal';
import { optimisticRemove } from './optimisticRemove';
import { useEntryPraxis, type EntryPraxis } from './useEntryPraxis';

import { ApiTimeoutError, completionSuggestions, resonance } from '@/api';
import type {
  CareResponse,
  CheckInResult,
  CompletionSuggestion,
  ContractionReflection,
  Marginalia,
  RelatedEddy,
  RelatedThread,
  RelatedPraxis,
  ResonanceResponse,
  ResonanceRoute,
} from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { readPassProvenance } from '@/api/schemas';
import { habitManager } from '@/features/Habits/services/habitManager';
import { useContractionSignalStore } from '@/store/useContractionSignalStore';
import { useHabitStore } from '@/store/useHabitStore';

/** The margin's answer when there is truly nothing on the page to resonate with. */
export const EMPTY_BODY_MESSAGE = 'Write a little first, then ask for its resonance.';

/**
 * What a pass's flush answers when the page has words but the latest write of
 * them did not land (offline, 5xx, a failed create). Distinct from ``null``
 * (nothing to save) so the writer is never told to "write a little first"
 * after writing, and distinct from an id so no pass reads -- and charges for --
 * the older copy the server still holds (#2980).
 */
export const PAGE_NOT_SAVED = 'unsaved' as const;

/** A pass's flush: the durable entry id, ``null`` for an empty page, or unsaved. */
export type PassFlushResult = number | null | typeof PAGE_NOT_SAVED;

/**
 * The margin's answer when the save did not land. The footer's "Couldn't save"
 * and Retry still own the save itself; this only says why no pass ran, and that
 * nothing was spent on it.
 */
export const UNSAVED_PAGE_MESSAGE =
  "Your latest words haven't saved yet, so resonance would read an older copy. Once they save, ask again — nothing was spent.";

/**
 * The margin's answer when the phone stopped waiting on a pass (#3915, ADR 0012).
 * The server does not stop with it: a pass the phone gave up on still runs, and
 * any notes it saves are what its charge pays for. They are read back at once
 * and on every open of the entry, so the line promises them rather than asking
 * for a second pass that would be charged on its own.
 */
export const LATE_REFLECTION_MESSAGE =
  'This reflection is taking longer than usual. If it finishes, its notes will appear in the margin, here or the next time you open this entry.';

const completionsCheckedAfterResonanceError = (reason: string, retryInvited: boolean): string =>
  retryInvited
    ? `We couldn't create a reflection for this entry. ${reason} We still checked it for completed habits; you can try resonance again whenever you like.`
    : `We couldn't create a reflection for this entry. ${reason} We still checked it for completed habits.`;
const completionsUncheckedAfterResonanceError = (reason: string): string =>
  `We couldn't create a reflection or check this entry for completed habits. ${reason}`;

/**
 * What a failed check-off says, ahead of whatever the failure itself explains.
 *
 * Two parts and no third: the task that did not happen, and the reassurance
 * that the row survived it — the card is still pending server-side, so pressing
 * OK again is a real remedy rather than a hopeful one. The cause is left to
 * ``formatApiError``, which says only what the client can establish. A browser
 * refuses a cross-origin response and a browser that cannot reach the host both
 * reject ``fetch`` identically, so any cause named here would be a
 * guess wearing a diagnosis.
 */
const ACCEPT_FAILED_PREFIX =
  "That check-off didn't go through — the card is still here, so nothing is lost.";

/**
 * The pass, as the author of a complaint. Suggestions sign theirs with their id.
 */
const PASS_SOURCE = 'pass';

/** Who a margin complaint belongs to, so only its author may retire it. */
type ErrorSource = number | typeof PASS_SOURCE;

/** The margin's one complaint, and whose it is. */
interface MarginError {
  message: string;
  source: ErrorSource;
}

/** Report a complaint, or retire one, on behalf of a named author. */
interface MarginErrorApi {
  message: string | null;
  report: (_source: ErrorSource, _message: string) => void;
  /** The pass's own complaint, so ``PASS_SOURCE`` stays the model's business. */
  reportPass: (_message: string) => void;
  retire: (_source: ErrorSource) => void;
  clear: () => void;
}

export interface UseResonanceArgs {
  routeEntryId: number | null;
  /**
   * Persist the latest text and resolve to the entry id -- only when that text
   * is durable on the server. ``null`` means the page is empty; ``PAGE_NOT_SAVED``
   * means the write did not land, so no pass may run over the stored copy (#2980).
   */
  flush: () => Promise<PassFlushResult>;
  /**
   * The auth-hydrated IANA zone, threaded as every ``loadHabits`` caller
   * threads it: an accepted habit's refresh buckets "today" by this, and the
   * device zone would put a late-night check-in on the wrong day.
   */
  userTimezone: string;
}

export interface UseResonanceResult {
  marginalia: Marginalia[];
  suggestions: CompletionSuggestion[];
  /** Check-in (streak) per accepted suggestion id, for the confirmed card. */
  acceptedCheckIns: Record<number, CheckInResult | null>;
  /**
   * Human + professional support surface for the latest pass (NORTH-STAR §10).
   * Always ``null`` (never ``undefined``) until a generate pass returns care; a
   * new pass clears any stale care, and the load-on-open path never sets it.
   */
  care: CareResponse | null;
  /**
   * Warm, declinable "tend your foundation" reflection for the latest pass.
   * Always ``null`` (never ``undefined``) until a generate pass returns one; a
   * new pass clears any stale reflection, and the load-on-open path never sets
   * it.
   */
  contraction: ContractionReflection | null;
  /**
   * Reason copy from a pass that was withheld for an intimate entry.
   * ``null`` until a generate pass returns a ``private_message``; a new pass
   * clears any stale copy, and the privacy gate falls back to its own default
   * copy when this is null.
   */
  privateMessage: string | null;
  /**
   * The server's sentence for a pass that produced no margin notes. ``null``
   * until a generate pass returns one; a new pass clears any stale copy, and
   * the load-on-open path never sets it (it runs no pass). Distinct from
   * ``error``: this is a pass that *worked* and had nothing to hand back, which
   * is not a failure and must not be dressed as one.
   */
  noNotesMessage: string | null;
  /** Current pass only; undefined on load/reset, null for an unrecorded pass. */
  passProvenance: ResonanceResponse['provenance'];
  /** The praxis pages that go with the entry, each with the id that opens it (#4210). */
  entryPraxis: EntryPraxis;
  /** Compiled praxis pages related by the latest completed resonance pass. */
  relatedPraxis: RelatedPraxis[];
  /** Recurring corpus patterns related by the latest completed resonance pass. */
  relatedEddies: RelatedEddy[];
  /** Narrative threads the latest completed resonance pass named (#3778). */
  relatedThreads: RelatedThread[];
  /**
   * How many generate passes have resolved on this screen, excluding any the
   * privacy floor withheld (``private: true``) and any that came back with the
   * crisis-support card (``care``). A signal, not a thing to show:
   * ``CorpusInvitationNote`` asks the server whether a moment has arrived when
   * it moves (#2407). It starts at zero on every mount and never counts the
   * load-on-open read or a rejected pass.
   */
  completedPasses: number;
  loading: boolean;
  error: string | null;
  /** Run the pass; ``_disclosedRoute`` is the payer route the writer was shown (#3385). */
  requestResonance: (
    _apiKey?: string | null,
    _disclosedRoute?: ResonanceRoute,
  ) => Promise<ResonanceRequestOutcome>;
  /**
   * Ask the server for the pass's free exits only (#3389): its privacy answer,
   * care, or the payer refusal. Shares the pass's one-at-a-time latch, and
   * never runs completion detection, since nothing was generated.
   */
  requestFreeExits: () => Promise<ResonanceRequestOutcome>;
  /** Merge an updated note (e.g. one that just gained a cached essay) by id. */
  updateNote: (_note: Marginalia) => void;
  /** Re-read the persisted marginalia (after an edit re-anchors/stales them). */
  refresh: () => Promise<void>;
  /** Accept a suggestion: logs the completion, flips the row to accepted. */
  acceptSuggestion: (_id: number) => Promise<void>;
  /** Dismiss a suggestion: optimistically removes it, reverts on error. */
  dismissSuggestion: (_id: number) => Promise<void>;
  /**
   * Ask whether a page just finished tells of a tracked habit or practice done
   * (#4160). What it finds joins the margin as an offer; nothing is logged until
   * the writer says so. Never rejects, and a check that could not run says
   * nothing: finishing a page asked for no answer, so none is reported missing.
   */
  checkForHabits: (_entryId: number) => Promise<void>;
}

interface SuggestionsApi {
  suggestions: CompletionSuggestion[];
  /** Check-in (streak) per accepted suggestion id, for the confirmed card. */
  acceptedCheckIns: Record<number, CheckInResult | null>;
  mergeFromGenerate: (_incoming: CompletionSuggestion[]) => void;
  acceptSuggestion: (_id: number) => Promise<void>;
  dismissSuggestion: (_id: number) => Promise<void>;
}

/**
 * The margin's one complaint slot, and the rule for who may retire it.
 *
 * A single error line sits above the margin's content, so a second failure
 * necessarily replaces the first. What must not happen is a *success* retiring
 * a complaint it never made: with two cards on screen, accepting one used to
 * wipe the other's still-live failure while that card stayed pending and still
 * needed the reader. Every complaint is therefore signed by its author, and
 * only that author can retire it -- or a whole fresh pass, which re-derives the
 * margin and so speaks for everything standing in it.
 */
function useMarginError(): MarginErrorApi {
  const [error, setError] = useState<MarginError | null>(null);

  const report = useCallback((source: ErrorSource, message: string) => {
    setError({ message, source });
  }, []);
  const retire = useCallback((source: ErrorSource) => {
    setError((prev) => (prev?.source === source ? null : prev));
  }, []);
  const clear = useCallback(() => setError(null), []);
  const reportPass = useCallback((message: string) => report(PASS_SOURCE, message), [report]);

  return useMemo(
    () => ({ message: error?.message ?? null, report, reportPass, retire, clear }),
    [error, report, reportPass, retire, clear],
  );
}

/** Owns suggestion state: load-on-open, merge, and accept/dismiss with guards. */
/**
 * Load the habit store once, if an offer needs it and nothing else filled it.
 *
 * A habit offer names the unit its accept will log in, and that unit lives only
 * on the habit row -- the suggestion carries a `goal_id` and nothing else.
 * Nothing on the entry route hydrates the habit store: the shelf's habits tile
 * is depth-flag-gated and lives on another screen, so after a cold open the
 * card would read "3" where it should read "3 units".
 *
 * Gated on an empty store, not on the offer appearing: a writer arriving from
 * the Habits tab already has one, and refetching per entry open would spend a
 * round trip to learn what is already in memory. Read through `getState` rather
 * than a subscription so the check itself never re-renders the margin.
 */
function useWarmHabitsForOffers(suggestions: CompletionSuggestion[], userTimezone: string): void {
  const warmedRef = useRef(false);
  const needsUnits = suggestions.some((s) => s.target_type === 'habit');
  useEffect(() => {
    if (warmedRef.current || !needsUnits) return;
    warmedRef.current = true;
    if (useHabitStore.getState().habits.length > 0) return;
    void habitManager.loadHabits(userTimezone);
  }, [needsUnits, userTimezone]);
}

function useSuggestions(
  routeEntryId: number | null,
  marginError: MarginErrorApi,
  userTimezone: string,
): SuggestionsApi {
  const [suggestions, setSuggestions] = useState<CompletionSuggestion[]>([]);
  const [acceptedCheckIns, setAcceptedCheckIns] = useState<Record<number, CheckInResult | null>>(
    {},
  );
  const pendingIdsRef = useRef<Set<number>>(new Set());

  useHydrateOnOpen(routeEntryId, completionSuggestions.list, setSuggestions);
  useWarmHabitsForOffers(suggestions, userTimezone);

  const mergeFromGenerate = useCallback((incoming: CompletionSuggestion[]) => {
    setSuggestions((prev) => mergeByIdSorted(prev, incoming));
  }, []);

  const { report, retire } = marginError;

  const acceptSuggestion = useCallback(
    (id: number) =>
      runAccept(id, {
        pendingIdsRef,
        setSuggestions,
        setAcceptedCheckIns,
        report,
        retire,
        userTimezone,
      }),
    [report, retire, userTimezone],
  );

  const dismissSuggestion = useCallback(
    (id: number) =>
      optimisticRemove(id, {
        pendingIds: pendingIdsRef.current,
        current: suggestions,
        setItems: setSuggestions,
        removeRemote: completionSuggestions.dismiss,
        reinsert: (prev, item) => mergeByIdSorted([item], prev),
        // Signed with the row's id like an accept's: a dismiss shares the one
        // error slot, so an unsigned complaint here would be erasable by any
        // other card's success -- and retired by its own row actually leaving.
        onError: (message) => report(id, message),
        onSuccess: () => retire(id),
      }),
    [suggestions, report, retire],
  );

  return {
    suggestions,
    acceptedCheckIns,
    mergeFromGenerate,
    acceptSuggestion,
    dismissSuggestion,
  };
}

interface AcceptDeps {
  pendingIdsRef: MutableRefObject<Set<number>>;
  setSuggestions: Dispatch<SetStateAction<CompletionSuggestion[]>>;
  setAcceptedCheckIns: Dispatch<SetStateAction<Record<number, CheckInResult | null>>>;
  report: MarginErrorApi['report'];
  retire: MarginErrorApi['retire'];
  userTimezone: string;
}

/**
 * Push an accepted habit's check-in through to the habit store.
 *
 * The check-in itself is kept in screen-local state for the card's streak line,
 * which on its own leaves the Habits tab and the shelf's "Today's habits" tile
 * disagreeing with the card the writer just watched settle: both load their
 * habits on mount and both stay mounted underneath this screen, so returning to
 * either re-runs nothing. A practice's card can mark off the habit it is linked
 * to (#4161), and only the server knows which, so it re-reads them too.
 */
function refreshHabitsAfterAccept(userTimezone: string): void {
  void habitManager.loadHabits(userTimezone);
}

/** Accept a suggestion: per-id guarded; logs the completion, flips to accepted. */
async function runAccept(id: number, deps: AcceptDeps): Promise<void> {
  if (deps.pendingIdsRef.current.has(id)) return; // per-id guard — no double-log
  deps.pendingIdsRef.current.add(id);
  try {
    const result = await completionSuggestions.accept(id);
    deps.setSuggestions((prev) => mergeByIdSorted(prev, [result.suggestion]));
    deps.setAcceptedCheckIns((prev) => ({ ...prev, [id]: result.check_in }));
    // A success retires this card's own previous complaint; leaving it pinned
    // beside a card that now reads "✓ Checked off" contradicts the card. Only
    // its own: another card's failure is still live, and that card is still
    // pending and still needs the reader's attention.
    deps.retire(id);
    refreshHabitsAfterAccept(deps.userTimezone);
  } catch (err) {
    // The row stays pending, so the card is still on screen to press again —
    // which only helps if the writer is told, hence the named failure.
    deps.report(id, `${ACCEPT_FAILED_PREFIX} ${formatApiError(err)}`);
  } finally {
    deps.pendingIdsRef.current.delete(id);
  }
}

interface GeneratePass {
  loading: boolean;
  checkForHabits: (_entryId: number) => Promise<void>;
  requestResonance: (
    _apiKey?: string | null,
    _disclosedRoute?: ResonanceRoute,
  ) => Promise<ResonanceRequestOutcome>;
  requestFreeExits: () => Promise<ResonanceRequestOutcome>;
}

/**
 * The gate only needs to distinguish a pass that now needs another payer, and
 * a free-exits request the server would not answer free because a payer could
 * now pay (#3389) -- which needs a price disclosed before anything is asked.
 */
export type ResonanceRequestOutcome =
  'completed' | 'funding_required' | 'key_required' | 'payment_unconfirmed' | 'failed' | 'ignored';

/**
 * The 409 a free-exits request gets when a payer could now pay (#3389), and a
 * pass gets when the route it disclosed is no longer the account's (#3385).
 */
const PAYMENT_UNCONFIRMED_DETAIL = 'resonance_payment_unconfirmed';

/** The 424 a vault-bound pass gets when the writer's provider refused their key. */
const KEY_REJECTED_STATUS = 424;
const KEY_REJECTED_DETAIL = 'reflection_key_rejected';

/** Only a replaced key can clear this refusal, so the margin must not invite a retry. */
function keyRejected(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const response = error as { status?: unknown; detail?: unknown };
  return response.status === KEY_REJECTED_STATUS && response.detail === KEY_REJECTED_DETAIL;
}

function paymentUnconfirmed(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const response = error as { status?: unknown; detail?: unknown };
  return response.status === 409 && response.detail === PAYMENT_UNCONFIRMED_DETAIL;
}

interface LatestPassState {
  care: CareResponse | null;
  contraction: ContractionReflection | null;
  privateMessage: string | null;
  noNotesMessage: string | null;
  /** Current pass only; undefined on load/reset, null for an unrecorded pass. */
  passProvenance: ResonanceResponse['provenance'];
  relatedPraxis: RelatedPraxis[];
  relatedEddies: RelatedEddy[];
  relatedThreads: RelatedThread[];
  /** Resolved passes that may prompt an offer; survives ``clear`` because it counts history. */
  completedPasses: number;
  clear: () => void;
  receive: (_result: ResonanceResponse) => void;
}

/** Care can accompany inference; only an explicit supplied receipt records its identity and payer. */
function receivedPassProvenance(result: ResonanceResponse): ResonanceResponse['provenance'] {
  if (result.private === true || (result.care != null && result.provenance == null))
    return undefined;
  const parsed = readPassProvenance(result.provenance);
  return parsed.success ? parsed.data : null;
}

/** Whether a resolved pass is a moment for a corpus offer: neither private nor in distress. */
const mayPromptOffer = (result: ResonanceResponse): boolean =>
  result.private !== true && !result.care;

/** Own every surface that describes only the latest completed resonance pass. */
function useLatestPassState(): LatestPassState {
  const [care, setCare] = useState<CareResponse | null>(null);
  const [contraction, setContraction] = useState<ContractionReflection | null>(null);
  const [privateMessage, setPrivateMessage] = useState<string | null>(null);
  const [noNotesMessage, setNoNotesMessage] = useState<string | null>(null);
  const [passProvenance, setPassProvenance] = useState<ResonanceResponse['provenance']>(undefined);
  const [relatedPraxis, setRelatedPraxis] = useState<RelatedPraxis[]>([]);
  const [relatedEddies, setRelatedEddies] = useState<RelatedEddy[]>([]);
  const [relatedThreads, setRelatedThreads] = useState<RelatedThread[]>([]);
  const [completedPasses, setCompletedPasses] = useState(0);

  const clear = useCallback((): void => {
    setCare(null);
    setContraction(null);
    setPrivateMessage(null);
    setNoNotesMessage(null);
    setPassProvenance(undefined);
    setRelatedPraxis([]);
    setRelatedEddies([]);
    setRelatedThreads([]);
  }, []);

  const receive = useCallback((result: ResonanceResponse): void => {
    setCare(result.care ?? null);
    setContraction(result.contraction ?? null);
    useContractionSignalStore.getState().observe(result.contraction ?? null);
    setPrivateMessage(result.private_message ?? null);
    setNoNotesMessage(result.no_notes_message ?? null);
    setPassProvenance(receivedPassProvenance(result));
    setRelatedPraxis(result.related_praxis ?? []);
    setRelatedEddies(result.related_eddies ?? []);
    setRelatedThreads(result.related_threads ?? []);
    // The server never counts an intimate pass, and neither does this: a
    // client that did would ask for an offer and render "sent once to the
    // language-model provider" beneath the line saying this entry stays put.
    // A pass that raised the crisis-support card is no moment for an offer
    // either: the server still holds it for a later one.
    if (mayPromptOffer(result)) setCompletedPasses((n) => n + 1);
  }, []);

  return {
    care,
    contraction,
    privateMessage,
    noNotesMessage,
    passProvenance,
    relatedPraxis,
    relatedEddies,
    relatedThreads,
    completedPasses,
    clear,
    receive,
  };
}

/** Where a pass puts its answer, told which entry it was about. */
interface PassSurfaces {
  clear: () => void;
  receive: (_result: ResonanceResponse, _entryId: number) => void;
}

interface GeneratePassDeps {
  flush: () => Promise<PassFlushResult>;
  setMarginalia: Dispatch<SetStateAction<Marginalia[]>>;
  mergeFromGenerate: (_incoming: CompletionSuggestion[]) => void;
  latestPass: PassSurfaces;
  reportPassError: (_message: string) => void;
  clearError: () => void;
}

interface PassFailureContext {
  setMarginalia: Dispatch<SetStateAction<Marginalia[]>>;
  mergeFromGenerate: (_incoming: CompletionSuggestion[]) => void;
  reportPassError: (_message: string) => void;
  isCurrent: () => boolean;
}

interface PassFailureDeps extends PassFailureContext {
  surfaceError: boolean;
  /**
   * Whether the line may invite another pass "whenever you like". False for a
   * generation-guardrail refusal (#623), whose own copy says when asking again
   * can work: once the one in flight finishes, or after midnight UTC. False too
   * for a revoked entitlement (#1938), where asking again cannot succeed, and
   * for a refused writer key, which only replacing the key in Settings clears.
   */
  retryInvited: boolean;
}

function reportIfCurrent(message: string, deps: PassFailureDeps): void {
  if (deps.surfaceError && deps.isCurrent()) deps.reportPassError(message);
}

/**
 * What a refused literary pass still owes the writer.
 *
 * The completion check is independent of the reflection, so a failed pass runs
 * it anyway rather than leaving the entry both unreflected and unchecked, and
 * the message says which of the two actually happened. Every branch here is the
 * pass's own complaint, so each is signed as the pass rather than as any card.
 */
async function reportPassFailure(
  entryId: number | null,
  reason: string,
  deps: PassFailureDeps,
): Promise<void> {
  if (entryId == null) {
    reportIfCurrent(reason, deps);
    return;
  }
  try {
    const detection = await completionSuggestions.detect(entryId);
    deps.mergeFromGenerate(detection.items);
    reportIfCurrent(
      detection.checked
        ? completionsCheckedAfterResonanceError(reason, deps.retryInvited)
        : completionsUncheckedAfterResonanceError(reason),
      deps,
    );
  } catch {
    // Keep this contextual instead of repeating the provider's generic
    // BotMason copy: the writer needs to know both actions were attempted.
    reportIfCurrent(completionsUncheckedAfterResonanceError(reason), deps);
  }
}

function timedOut(error: unknown): boolean {
  // A suite that mocks ``@/api`` wholesale leaves the class undefined, and
  // ``instanceof undefined`` throws, so the name is the fallback check.
  if (ApiTimeoutError && error instanceof ApiTimeoutError) return true;
  return error instanceof Error && error.name === 'ApiTimeoutError';
}

/**
 * Read back what a pass the phone gave up on has saved so far (#3915).
 *
 * The server's own pass checks for completed habits too, so its offers are read
 * back with its notes rather than asked for again. A read that fails leaves the
 * margin as it is: the next open of the entry reads it again.
 */
async function readBackLatePass(entryId: number, deps: PassFailureContext): Promise<void> {
  const [notes, offers] = await Promise.allSettled([
    resonance.list(entryId),
    completionSuggestions.list(entryId),
  ]);
  if (!deps.isCurrent()) return;
  if (notes.status === 'fulfilled') {
    deps.setMarginalia((prev) => mergeByIdSorted(prev, notes.value.items));
  }
  if (offers.status === 'fulfilled') deps.mergeFromGenerate(offers.value.items);
  deps.reportPassError(LATE_REFLECTION_MESSAGE);
}

async function settlePassFailure(
  error: unknown,
  entryId: number | null,
  deps: PassFailureContext,
): Promise<ResonanceRequestOutcome> {
  // Nothing was refused that the writer must hear about: the gate discloses
  // the price that now applies before anything else is asked.
  if (paymentUnconfirmed(error)) return 'payment_unconfirmed';
  // The phone stopped waiting; the server did not. Deliver late (ADR 0012).
  if (timedOut(error) && entryId != null) {
    await readBackLatePass(entryId, deps);
    return 'failed';
  }
  const funding = fundingOutcome(error);
  const failure = reportPassFailure(entryId, formatApiError(error), {
    ...deps,
    // Funding has its own immediate, actionable surface. Detection still runs
    // and merges offers, but must not announce a contradictory retry error.
    surfaceError: funding === null,
    retryInvited:
      generationRefusal(error) === null && !aiAccessRevoked(error) && !keyRejected(error),
  });
  if (funding !== null) {
    // Payment recovery is local and actionable. Do not hold it behind the
    // separate, best-effort completion detector (which may make its own
    // provider round-trip); that work can still finish in the margin.
    void failure;
    return funding;
  }
  await failure;
  return 'failed';
}

function generateForPayer(entryId: number, apiKey?: string | null, route?: ResonanceRoute) {
  if (route !== undefined) return resonance.generate(entryId, undefined, apiKey, route);
  return apiKey === undefined
    ? resonance.generate(entryId)
    : resonance.generate(entryId, undefined, apiKey);
}

/** How one pass reaches the server, and whether a failure still checks for completions. */
interface PassRequest {
  call: (_entryId: number) => Promise<ResonanceResponse>;
  /** False for a free-exits request: it generated nothing, so nothing is detected either. */
  detectOnFailure: boolean;
}

/**
 * The entry id a pass may run over, or ``null`` after saying why it may not.
 *
 * Compared by identity, never truthiness: an unsaved page and an empty one are
 * different complaints, and only a durable id reaches the charged call.
 */
function passEntryId(flushed: PassFlushResult, report: (_message: string) => void): number | null {
  if (flushed === PAGE_NOT_SAVED) {
    report(UNSAVED_PAGE_MESSAGE);
    return null;
  }
  if (flushed === null) {
    report(EMPTY_BODY_MESSAGE);
    return null;
  }
  return flushed;
}

/** One pass at a time: flush, ask the server, merge notes + suggestions + care. */
function usePassRunner(deps: GeneratePassDeps): {
  loading: boolean;
  runPass: (_pass: PassRequest) => Promise<ResonanceRequestOutcome>;
} {
  const { flush, setMarginalia, mergeFromGenerate, latestPass, reportPassError, clearError } = deps;
  const { clear: clearLatestPass, receive: receiveLatestPass } = latestPass;
  const [loading, setLoading] = useState(false);
  const inFlightRef = useRef(false);
  const generationRef = useRef(0);

  const runPass = useCallback(
    async (pass: PassRequest): Promise<ResonanceRequestOutcome> => {
      if (inFlightRef.current) return 'ignored'; // one pass at a time — no double-charge
      inFlightRef.current = true;
      const generation = ++generationRef.current;
      setLoading(true);
      // A fresh pass re-derives the whole margin, so it retires every complaint
      // standing in it -- its own and any card's -- rather than only its own.
      clearError();
      // Latest-pass surfaces never survive into a new request. If it errors, stale
      // care, privacy, no-notes, or Creek context must not describe this attempt.
      clearLatestPass();
      let entryId: number | null = null;
      try {
        entryId = passEntryId(await flush(), reportPassError);
        if (entryId == null) return 'failed';
        const result = await pass.call(entryId);
        setMarginalia((prev) => mergeByIdSorted(prev, result.marginalia));
        mergeFromGenerate(result.suggestions);
        receiveLatestPass(result, entryId);
        return 'completed';
      } catch (err) {
        return settlePassFailure(err, pass.detectOnFailure ? entryId : null, {
          setMarginalia,
          mergeFromGenerate,
          reportPassError,
          isCurrent: () => generationRef.current === generation,
        });
      } finally {
        inFlightRef.current = false;
        setLoading(false);
      }
    },
    [
      flush,
      setMarginalia,
      mergeFromGenerate,
      clearLatestPass,
      receiveLatestPass,
      reportPassError,
      clearError,
    ],
  );
  return { loading, runPass };
}

/** The quiet check a finished page gets: offers what it finds, reports nothing. */
function useHabitCheck(
  mergeFromGenerate: (_incoming: CompletionSuggestion[]) => void,
): (_entryId: number) => Promise<void> {
  return useCallback(
    async (entryId: number): Promise<void> => {
      try {
        mergeFromGenerate((await completionSuggestions.detect(entryId)).items);
      } catch {
        // No key yet, offline, or a busy provider: the page is saved either way.
      }
    },
    [mergeFromGenerate],
  );
}

/** The charged "generate" pass, and the free-exits request sharing its latch (#3389). */
function useGeneratePass(deps: GeneratePassDeps): GeneratePass {
  const { loading, runPass } = usePassRunner(deps);
  const requestResonance = useCallback(
    (apiKey?: string | null, route?: ResonanceRoute): Promise<ResonanceRequestOutcome> =>
      runPass({
        call: (entryId) => generateForPayer(entryId, apiKey, route),
        detectOnFailure: true,
      }),
    [runPass],
  );
  const requestFreeExits = useCallback(
    (): Promise<ResonanceRequestOutcome> =>
      runPass({ call: (entryId) => resonance.freeExits(entryId), detectOnFailure: false }),
    [runPass],
  );

  const checkForHabits = useHabitCheck(deps.mergeFromGenerate);
  return { loading, requestResonance, requestFreeExits, checkForHabits };
}

/** The two moments an entry's praxis pages are asked for: it is opened, or a pass showed some (#4210). */
function usePraxisBesideNotes(
  routeEntryId: number | null,
  { clear, receive }: Pick<LatestPassState, 'clear' | 'receive'>,
): {
  entryPraxis: EntryPraxis;
  openNotes: (_entryId: number) => ReturnType<typeof resonance.list>;
  passSurfaces: PassSurfaces;
} {
  const { entryPraxis, askForPraxis } = useEntryPraxis(routeEntryId);
  const openNotes = useCallback(
    async (entryId: number) => {
      const notes = await resonance.list(entryId);
      if (notes.has_praxis === true) askForPraxis(entryId);
      return notes;
    },
    [askForPraxis],
  );
  const receivePass = useCallback(
    (result: ResonanceResponse, entryId: number) => {
      receive(result);
      if (result.related_praxis?.length) askForPraxis(entryId);
    },
    [receive, askForPraxis],
  );
  return { entryPraxis, openNotes, passSurfaces: { clear, receive: receivePass } };
}

/** Read the entry's notes again, replacing the ones on the page. */
function useRefreshNotes(
  routeEntryId: number | null,
  setMarginalia: Dispatch<SetStateAction<Marginalia[]>>,
): () => Promise<void> {
  return useCallback(async (): Promise<void> => {
    if (routeEntryId == null) return;
    try {
      const res = await resonance.list(routeEntryId);
      setMarginalia(res.items);
    } catch {
      // A failed refresh leaves the current notes in place; nothing to surface.
    }
  }, [routeEntryId, setMarginalia]);
}

export function useResonance({
  routeEntryId,
  flush,
  userTimezone,
}: UseResonanceArgs): UseResonanceResult {
  const [marginalia, setMarginalia] = useState<Marginalia[]>([]);
  const latestPass = useLatestPassState();
  const marginError = useMarginError();

  const { entryPraxis, openNotes, passSurfaces } = usePraxisBesideNotes(routeEntryId, latestPass);

  useHydrateOnOpen(routeEntryId, openNotes, setMarginalia);
  const sug = useSuggestions(routeEntryId, marginError, userTimezone);
  const pass = useGeneratePass({
    flush,
    setMarginalia,
    mergeFromGenerate: sug.mergeFromGenerate,
    latestPass: passSurfaces,
    reportPassError: marginError.reportPass,
    clearError: marginError.clear,
  });

  const updateNote = useCallback((updated: Marginalia) => {
    setMarginalia((prev) => mergeByIdSorted(prev, [updated]));
  }, []);

  const refresh = useRefreshNotes(routeEntryId, setMarginalia);

  return {
    marginalia,
    suggestions: sug.suggestions,
    acceptedCheckIns: sug.acceptedCheckIns,
    care: latestPass.care,
    contraction: latestPass.contraction,
    privateMessage: latestPass.privateMessage,
    noNotesMessage: latestPass.noNotesMessage,
    passProvenance: latestPass.passProvenance,
    relatedPraxis: latestPass.relatedPraxis,
    entryPraxis,
    relatedEddies: latestPass.relatedEddies,
    relatedThreads: latestPass.relatedThreads,
    completedPasses: latestPass.completedPasses,
    ...pass,
    error: marginError.message,
    updateNote,
    refresh,
    acceptSuggestion: sug.acceptSuggestion,
    dismissSuggestion: sug.dismissSuggestion,
  };
}
