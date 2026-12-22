/**
 * The pure state machine behind a multi-document seeding run.
 *
 * A run holds every document the person picked, in the order they picked it,
 * and moves them through one upload at a time. Sequential is structural here
 * rather than incidental: {@link selectNextQueued} offers nothing while a
 * document is in flight, so a forty-file seed can never open forty requests.
 *
 * Every terminal state is its own status, including each one the two
 * destinations can answer with. A vault that cannot take files yet is not a
 * failure and does not share a status with one; a corpus waiting on a consent
 * nobody has given is not a failure either; a document past the size cap never
 * reaches the network at all. Nothing collapses into a generic "error", because
 * each of these sends the person somewhere different.
 *
 * PRIVACY: an item carries an id, a name, and a status — never the document's
 * bytes. The bytes live in the driver's local scope for exactly as long as
 * their request, so they cannot reach this state, a log, or a testID.
 */

/**
 * The six outcomes the vault itself answers with, in this run's words.
 *
 * `vault_busy` is settled only once the run has waited out a busy vault as many
 * times as it will (#3770): nothing was kept, and the cause was the vault's
 * moment rather than the document, so it can go again.
 *
 * `unsupported_source` is the vault refusing the file's type with a 415
 * (#3771): nothing was kept, and the same file is refused the same way.
 *
 * `vault_unresponsive` is settled only once the run has backed off from a
 * vault that never answered as many times as it will (#3852), or has stopped
 * for now because the vault did not catch up. Nobody can say whether it
 * arrived, and it can go again: the same file updates in place.
 *
 * `name_conflict` is the vault declining to replace a different document that
 * holds the same name (#3869): nothing was stored. Every loose file is sent
 * asking (#3992), so this is a question for the writer rather than a failure:
 * the row waits on "Keep both" or "Replace it", and the `answer` action sends
 * it again with their choice. Never retried, and counted on its own.
 *
 * `staged` is a busy vault keeping the document to file once it is free
 * (#4006). Nobody can say it landed yet and nothing went wrong, so it is
 * counted on its own (#4073), never as landed, failed or unconfirmed; and it is
 * never sent again, because the vault already holds it and files it in order.
 * Once the server's recovery loop writes the receipt its job earned, the
 * `follow_staged` action settles the row at that outcome.
 */
export type VaultSeedStatus =
  | 'ingested'
  | 'vault_unavailable'
  | 'capability_unsupported'
  | 'degraded'
  | 'vault_busy'
  | 'unsupported_source'
  | 'vault_unresponsive'
  | 'name_conflict'
  | 'staged';

/**
 * The outcomes answered when no vault took the document.
 *
 * Since #3016 the server answers only `vault_required`: a corpus lives in a
 * vault (#3015), so an account the server finds no vault for has its document
 * stored nowhere. The other eight described the retired local corpus import —
 * consent, a language model placing the writing, the intimate refusal — and
 * stay because the server keeps them on the wire. A separate vocabulary from
 * the vault's rather than a translation into it, because these are things a
 * vault never says.
 */
export type CorpusSeedStatus =
  | 'in_corpus'
  | 'consent_required'
  | 'tier_refused'
  | 'format_unreadable'
  | 'not_text'
  | 'empty_document'
  | 'document_too_long'
  | 'unclassified'
  | 'vault_required';

/**
 * The outcomes decided on device, before or instead of a server answer.
 *
 * `cancelled` is the one of these that is nobody's refusal: the run was stopped
 * while the document was still waiting its turn, so it never reached the
 * network at all. It is a settled status rather than a return to `queued`
 * because the run that would have sent it is over.
 *
 * `offline`, `failed` and `unconfirmed` split what used to be one status by
 * what the device can actually know (#3239). `offline` was never sent, because
 * the platform said the device was offline before the request was made.
 * `failed` was turned away by the server with a 4xx, the answer to the only
 * attempt there was, so nothing was kept. `unconfirmed` left the device and
 * its answer was lost -- a timeout, a dropped connection, a server error, or a
 * reply the app could not read -- so it may already be stored.
 *
 * `rate_limited` is the server asking for a pause (a 429) more times than the
 * run waits one out, or for a longer wait than it will sit through (#3556).
 * Nothing was kept, and it is not the document's fault, so it is neither
 * `failed` nor a refusal of the file.
 *
 * The {@link SeedSkipStatus} members are files a chosen folder held that were
 * never going to be sent (#3771), each with the reason it stayed behind.
 */
export type LocalSeedStatus =
  | SeedSkipStatus
  | 'managed_too_large'
  | 'unreadable'
  | 'offline'
  | 'failed'
  | 'rate_limited'
  | 'unconfirmed'
  | 'cancelled';

/**
 * Why a file was skipped before anything was sent (#3771): decided on the
 * device from its name, place and size alone, so not a byte of it left.
 *
 *  - `unsupported_format` — a type the vault has no ingestor for, or refuses.
 *  - `attachments_off`    — a type the vault reads, left out because the
 *                           folder's attachments were not switched on.
 *  - `too_large`          — past the one-document size cap.
 *  - `app_settings`       — inside an app's settings folder (`.obsidian`, `.git`).
 *  - `hidden_file`        — hidden, or inside a hidden folder.
 *  - `unsafe_name`        — a name or path the server would refuse.
 *  - `name_collision`     — one of two spellings of the same path.
 *  - `subscriber_data`    — a Substack export's list of who received or opened
 *                           a post, or of its subscribers (#3798).
 */
export type SeedSkipStatus =
  | 'unsupported_format'
  | 'attachments_off'
  | 'too_large'
  | 'app_settings'
  | 'hidden_file'
  | 'unsafe_name'
  | 'name_collision'
  | 'subscriber_data';

/**
 * A settled document's outcome: what its destination said, or what the device
 * found before there was a request to make.
 *
 * Two server vocabularies rather than one, because a document reaches exactly
 * one of two destinations and the server says which. Collapsing them would
 * require this app to decide what a corpus answer "means in vault terms",
 * which is a second answer to a question already answered.
 */
export type SettledSeedStatus = VaultSeedStatus | CorpusSeedStatus | LocalSeedStatus;

/**
 * One document's lifecycle within a run.
 *
 * `waiting` is a document held for a moment before it goes (#3556): paced to
 * stay under the upload limit, or waiting out the pause a 429 asked for. Nothing
 * of it is in flight, but it holds the run, because it is the one going next.
 *
 * `vault_waiting` is the same hold for a different reason (#3770): the vault
 * answered that it was busy, so the document waits out the time it named and
 * goes again. Its own status, because "pausing for the pace" and "waiting for
 * your vault" are different things to be told.
 *
 * `vault_catching_up` is the third hold (#3852, #3853): the vault has been
 * slow to answer, so the run is backing off. It is either waiting out a
 * lengthening pause before sending the same document again, or the whole run
 * has paused until a cheap check finds the vault answering again. Nothing of
 * it is in flight, and nothing about it has failed.
 *
 * `connection_waiting` and `session_waiting` hold the whole run (#3868): the
 * device is offline or the relay stopped answering, or the session ended and
 * the person has not signed back in. The document goes, by itself, once that
 * clears, and every document behind it stays `queued`.
 */
export type SeedItemStatus =
  | 'queued'
  | 'waiting'
  | 'vault_waiting'
  | 'vault_catching_up'
  | 'connection_waiting'
  | 'session_waiting'
  | 'uploading'
  | SettledSeedStatus;

/**
 * What a held document is waiting on: the upload pace, a busy vault (#3770), a
 * vault that is catching up (#3852), its connection, or a session (#3868).
 */
export type SeedWaitCause = 'pace' | 'vault' | 'catching_up' | 'connection' | 'session';

/** The per-document working record. */
export interface SeedItem {
  id: string;
  name: string;
  status: SeedItemStatus;
  /**
   * The sibling name a "Keep both" answer landed under (`notes (2).md`, #3992),
   * set only while the outcome that named it stands.
   */
  storedAs?: string;
}

/**
 * How many documents stand at each status, with no status kept at zero.
 *
 * Kept by the reducer as it goes (#3882): an event moves one document from one
 * status to another, so the counts move by one each way. A run of ten
 * thousand files is the designed case, and recounting it on every event is
 * what made the screen and the app-wide indicator crawl.
 */
export type SeedStatusCounts = Readonly<Partial<Record<SeedItemStatus, number>>>;

/** The whole run: pick order, the keyed items, and their counts. */
export interface SeedRunState {
  order: string[];
  items: Record<string, SeedItem>;
  /** The whole run's {@link SeedStatusCounts}. */
  counts: SeedStatusCounts;
  /** The same counts for each group (a batch) documents were added under. */
  groups: Readonly<Record<string, SeedStatusCounts>>;
  /** The group each document was added under, if any. */
  groupOf: Readonly<Record<string, string>>;
}

/** A document entering the run, already settled when the device refused it. */
export interface SeedEntry {
  id: string;
  name: string;
  status: 'queued' | SettledSeedStatus;
}

/**
 * How many of each kind of outcome a run currently holds (#3771).
 *
 * `landed + failed + remaining + skipped + stopped + awaitingAnswer + staged
 * === total`;
 * `unconfirmed` is the part of `failed` nobody could confirm either way, never
 * a bucket of its own.
 */
export interface SeedRunTally {
  total: number;
  /** Durably kept, wherever this account's writing lives. */
  landed: number;
  /** Settled without landing, or without anyone able to say it landed. */
  failed: number;
  /** Still to go: queued, held for a moment, or in flight. */
  remaining: number;
  /** Never sent: a type nobody here reads, attachments off, and the like. */
  skipped: number;
  /** Never sent because the person stopped the run before its turn. */
  stopped: number;
  /**
   * Waiting on the writer: a name already taken by a different document, kept
   * apart from failed and skipped because nothing went wrong (#3992).
   */
  awaitingAnswer: number;
  /**
   * Kept by a busy vault to file once it is free (#4006, #4073): not landed
   * yet, and nothing went wrong, so it is neither landed, failed nor
   * unconfirmed. Moves to the outcome its job came to once that is known.
   */
  staged: number;
  /** Of `failed`, those that may have been kept: nobody could confirm (#3239). */
  unconfirmed: number;
}

/**
 * The two ways a document is durably kept: the vault's `accepted`, and the
 * corpus's `stored`. Counted together because the tally answers "how much of
 * what I chose is in", which is one question whichever destination answered
 * it — the per-document line is where the destination is named.
 */
const LANDED_STATUSES: readonly SeedItemStatus[] = ['ingested', 'in_corpus'];

/**
 * The two ways a document may have been kept without anyone being able to say
 * so: the vault's `degraded`, answered after the document went over, and a
 * request whose own answer was lost. Counted apart from the refusals because
 * "didn't go over" would be a claim about these that nothing can check.
 */
const UNCONFIRMED_STATUSES: readonly SeedItemStatus[] = [
  'degraded',
  'unconfirmed',
  'vault_unresponsive',
];

/**
 * Every outcome counted as skipped rather than failed (#3771): the files a
 * folder held that were never sent, and the one the vault turned away for its
 * type alone (`unsupported_source`, a 415). Nothing about any of them is the
 * moment's fault, so none is offered again.
 */
const SKIPPED_STATUSES: readonly SeedItemStatus[] = [
  'unsupported_format',
  'attachments_off',
  'too_large',
  'app_settings',
  'hidden_file',
  'unsafe_name',
  'name_collision',
  'subscriber_data',
  'unsupported_source',
];

/** Every {@link SeedSkipStatus}: decided on the device before anything was sent. */
const DEVICE_SKIP_STATUSES: readonly SeedItemStatus[] = SKIPPED_STATUSES.filter(
  (status) => status !== 'unsupported_source',
);

/**
 * Whether a file was left behind on the device before anything was sent: one
 * of a folder's {@link SeedSkipStatus} files (#3882). Unlike
 * {@link isSkippedSeedStatus}, not the file the vault turned away for its type,
 * which was sent and answered.
 */
export function isSeedSkipStatus(status: SeedItemStatus): status is SeedSkipStatus {
  return DEVICE_SKIP_STATUSES.includes(status);
}

/** Whether a document was skipped rather than sent and refused (#3771). */
export function isSkippedSeedStatus(status: SeedItemStatus): boolean {
  return SKIPPED_STATUSES.includes(status);
}

/**
 * The outcomes worth sending the same document again for (#3556): nothing was
 * kept, or nobody can say it was, and the cause was the moment rather than the
 * document. A retry sends it under the same identity, which updates in place
 * rather than copying. A refusal of the document itself (too large, a tier, a
 * format) is not here, because sending it again would be answered the same way;
 * nor is `cancelled`, which the person chose.
 */
const RETRYABLE_STATUSES: readonly SeedItemStatus[] = [
  'failed',
  'rate_limited',
  'vault_busy',
  'offline',
  'unconfirmed',
  'degraded',
  'vault_unavailable',
  'vault_unresponsive',
];

/** Whether a document that settled this way may be sent again by a retry. */
export function isRetryableSeedStatus(status: SeedItemStatus): boolean {
  return RETRYABLE_STATUSES.includes(status);
}

/** A run with nothing in it — the state before the first pick. */
export const EMPTY_SEED_RUN: SeedRunState = {
  order: [],
  items: {},
  counts: {},
  groups: {},
  groupOf: {},
};

/**
 * The transitions a run accepts:
 *
 *  - `add`    — append a pick's documents, each with its starting status, and,
 *               with `group`, count them under that batch as well (#3882).
 *  - `start`  — mark a `queued` document in flight; with `ids`, every
 *               document of one bundle at once (#3993).
 *  - `settle` — record a document's terminal outcome.
 *  - `settle_many` — record each document of one bundle at its own outcome,
 *               in one step (#3993).
 *  - `defer`  — put documents still in flight back in line: a bundle's member
 *               the vault did not reach, or one that goes again on its own
 *               (#3993). Nothing of it was kept, and it is not a failure.
 *  - `wait`   — hold a queued or in-flight document for a moment (#3556), for
 *               the pace or, with `cause: 'vault'`, for a busy vault (#3770),
 *               or with `cause: 'catching_up'`, for a slow one (#3852); with
 *               `ids`, every document of one bundle at once (#3993).
 *  - `cancel` — stop the run: everything still queued or waiting settles as never
 *               sent; with `ids`, only those documents (one batch, #3772).
 *  - `requeue` — queue settled documents again, only those a retry may send.
 *  - `answer` — queue again the documents waiting on an answer to a taken
 *               name (#3992), once the writer has given one.
 *  - `follow_staged` — settle documents still `staged` at the outcome their
 *               vault job came to, as its receipt says (#4073); a document
 *               no longer staged is left as it is.
 *  - `clear`  — empty the run (the person starting over).
 */
export type SeedRunAction =
  | { type: 'add'; entries: readonly SeedEntry[]; group?: string }
  | { type: 'start'; id: string; ids?: readonly string[] }
  | { type: 'wait'; id: string; cause?: SeedWaitCause; ids?: readonly string[] }
  | { type: 'requeue'; ids: readonly string[] }
  | { type: 'answer'; ids: readonly string[] }
  | { type: 'settle'; id: string; status: SettledSeedStatus; storedAs?: string }
  | { type: 'settle_many'; outcomes: readonly SeedOutcome[] }
  | { type: 'defer'; ids: readonly string[] }
  | { type: 'cancel'; ids?: readonly string[] }
  | { type: 'follow_staged'; outcomes: readonly SeedOutcome[] }
  | { type: 'clear' };

/** One document's settled outcome, as a bundle's answer names it (#3993). */
export interface SeedOutcome {
  id: string;
  status: SettledSeedStatus;
}

/** The statuses of a document the run still holds: not yet settled. */
const UNSETTLED_STATUSES: readonly SeedItemStatus[] = [
  'queued',
  'waiting',
  'vault_waiting',
  'vault_catching_up',
  'connection_waiting',
  'session_waiting',
  'uploading',
];

/** The holds a document can sit in between attempts. */
const HELD_STATUSES: readonly SeedItemStatus[] = [
  'waiting',
  'vault_waiting',
  'vault_catching_up',
  'connection_waiting',
  'session_waiting',
];

/** Whether a document is held between attempts: on the pace, a busy vault, or one catching up. */
function isHeld(status: SeedItemStatus | undefined): boolean {
  return status !== undefined && HELD_STATUSES.includes(status);
}

/** The status each wait cause holds a document in. */
const HELD_STATUS_BY_CAUSE: Readonly<Record<SeedWaitCause, SeedItemStatus>> = {
  pace: 'waiting',
  vault: 'vault_waiting',
  catching_up: 'vault_catching_up',
  connection: 'connection_waiting',
  session: 'session_waiting',
};

/** Whether a status is terminal — nothing further will happen to the document. */
function isSettled(status: SeedItemStatus): boolean {
  return !UNSETTLED_STATUSES.includes(status);
}

/** Whether a document is done with: nothing further will happen to it (#3772). */
export function isSettledSeedStatus(status: SeedItemStatus): boolean {
  return isSettled(status);
}

/** Whether a document is durably kept, wherever this account's writing lives (#3772). */
export function isLandedSeedStatus(status: SeedItemStatus): boolean {
  return LANDED_STATUSES.includes(status);
}

/** Counts being changed by one event, copied once rather than per document. */
type MutableCounts = Partial<Record<SeedItemStatus, number>>;

/** Move one document's count from `from` (when it had a status) to `to`. */
function shiftCount(counts: MutableCounts, from: SeedItemStatus | undefined, to: SeedItemStatus) {
  if (from !== undefined) {
    const left = (counts[from] ?? 0) - 1;
    if (left > 0) counts[from] = left;
    else delete counts[from];
  }
  counts[to] = (counts[to] ?? 0) + 1;
}

/**
 * One event's changes, made on copies taken once: the items, the run's counts
 * and, copied the first time a document of it moves, each group's counts.
 */
interface RunDraft {
  items: Record<string, SeedItem>;
  counts: MutableCounts;
  groups: Record<string, MutableCounts>;
  groupOf: Record<string, string>;
  copiedGroups: Set<string>;
  changed: boolean;
}

/** A draft of `state` for one event to change. */
function draftOf(state: SeedRunState): RunDraft {
  return {
    items: { ...state.items },
    counts: { ...state.counts },
    groups: { ...state.groups },
    groupOf: state.groupOf,
    copiedGroups: new Set(),
    changed: false,
  };
}

/** A group's counts in the draft, copied before the first change to them. */
function draftGroup(draft: RunDraft, group: string): MutableCounts {
  if (!draft.copiedGroups.has(group)) {
    draft.groups[group] = { ...draft.groups[group] };
    draft.copiedGroups.add(group);
  }
  return draft.groups[group] ?? {};
}

/** Put `item` in the draft at `status`, moving its counts in the run and its group. */
function setStatus(draft: RunDraft, item: SeedItem, status: SeedItemStatus): void {
  const before = draft.items[item.id]?.status;
  draft.items[item.id] = { ...item, status };
  shiftCount(draft.counts, before, status);
  const group = draft.groupOf[item.id];
  if (group !== undefined) shiftCount(draftGroup(draft, group), before, status);
  draft.changed = true;
}

/** The state a draft came to; `state` itself when nothing changed. */
function commit(state: SeedRunState, draft: RunDraft, order = state.order): SeedRunState {
  if (!draft.changed) return state;
  return {
    order,
    items: draft.items,
    counts: draft.counts,
    groups: draft.groups,
    groupOf: draft.groupOf,
  };
}

/** Return a new state with one item at a new status (order untouched). */
function withStatus(state: SeedRunState, item: SeedItem, status: SeedItemStatus): SeedRunState {
  const draft = draftOf(state);
  setStatus(draft, item, status);
  return commit(state, draft);
}

/** `add`: append each entry in pick order, keeping any already-settled reason. */
function applyAdd(
  state: SeedRunState,
  entries: readonly SeedEntry[],
  group: string | undefined,
): SeedRunState {
  const draft = draftOf(state);
  const order = [...state.order];
  if (group !== undefined) draft.groupOf = { ...state.groupOf };
  for (const entry of entries) {
    if (group !== undefined) draft.groupOf[entry.id] = group;
    setStatus(draft, { id: entry.id, name: entry.name, status: entry.status }, entry.status);
    order.push(entry.id);
  }
  return commit(state, draft, order);
}

/** Whether a document may go in flight: it is `queued`, or held between attempts. */
function canStart(item: SeedItem | undefined): item is SeedItem {
  return item !== undefined && (item.status === 'queued' || isHeld(item.status));
}

/** `start`: only a `queued` or held document may go in flight; each of `ids` when named. */
function applyStart(state: SeedRunState, ids: readonly string[]): SeedRunState {
  const draft = draftOf(state);
  for (const id of ids) {
    const item = draft.items[id];
    if (canStart(item)) setStatus(draft, item, 'uploading');
  }
  return commit(state, draft);
}

/** `wait`: a document not yet settled is held for a moment, for the pace or the vault. */
function applyWait(
  state: SeedRunState,
  ids: readonly string[],
  cause: SeedWaitCause | undefined,
): SeedRunState {
  const draft = draftOf(state);
  const held = HELD_STATUS_BY_CAUSE[cause ?? 'pace'];
  for (const id of ids) {
    const item = draft.items[id];
    if (item && !isSettled(item.status)) setStatus(draft, item, held);
  }
  return commit(state, draft);
}

/** `requeue`: settled documents a retry may send go back in line; nothing else moves. */
function applyRequeue(state: SeedRunState, ids: readonly string[]): SeedRunState {
  const draft = draftOf(state);
  for (const id of ids) {
    const item = draft.items[id];
    if (item && isRetryableSeedStatus(item.status)) setStatus(draft, item, 'queued');
  }
  return commit(state, draft);
}

/** The status a document waits on the writer at (#3992). */
const AWAITING_ANSWER: SeedItemStatus = 'name_conflict';

/** Whether a document waits on the writer's answer to a taken name (#3992). */
export function isAwaitingAnswerSeedStatus(status: SeedItemStatus): boolean {
  return status === AWAITING_ANSWER;
}

/** `answer`: documents waiting on the writer go back in line; nothing else moves. */
function applyAnswer(state: SeedRunState, ids: readonly string[]): SeedRunState {
  const draft = draftOf(state);
  for (const id of ids) {
    const item = draft.items[id];
    if (item && isAwaitingAnswerSeedStatus(item.status)) setStatus(draft, item, 'queued');
  }
  return commit(state, draft);
}

/**
 * `settle`: record the terminal outcome of a document the run still holds, and
 * the name it was kept under when the outcome named one; an earlier name goes.
 */
function applySettle(
  state: SeedRunState,
  id: string,
  status: SettledSeedStatus,
  storedAs: string | undefined,
): SeedRunState {
  const item = state.items[id];
  if (!item) return state;
  const settled: SeedItem = { id: item.id, name: item.name, status: item.status };
  if (storedAs !== undefined) settled.storedAs = storedAs;
  return withStatus(state, settled, status);
}

/** `settle_many`: each named document the run holds settles at its own outcome (#3993). */
function applySettleMany(state: SeedRunState, outcomes: readonly SeedOutcome[]): SeedRunState {
  const draft = draftOf(state);
  for (const { id, status } of outcomes) {
    const item = draft.items[id];
    if (item) setStatus(draft, { id: item.id, name: item.name, status: item.status }, status);
  }
  return commit(state, draft);
}

/** The status a busy vault keeps a document at until its job settles (#4006). */
const STAGED: SeedItemStatus = 'staged';

/** Whether a busy vault kept a document to file once it is free (#4006, #4073). */
export function isStagedSeedStatus(status: SeedItemStatus): boolean {
  return status === STAGED;
}

/**
 * `follow_staged`: each named document still staged settles at the outcome its
 * job came to (#4073); one that has moved on since, or is not held, stays.
 */
function applyFollowStaged(state: SeedRunState, outcomes: readonly SeedOutcome[]): SeedRunState {
  const draft = draftOf(state);
  for (const { id, status } of outcomes) {
    const item = draft.items[id];
    if (item && isStagedSeedStatus(item.status) && !isStagedSeedStatus(status)) {
      setStatus(draft, item, status);
    }
  }
  return commit(state, draft);
}

/** `defer`: documents still in flight or held go back in line; settled ones stay (#3993). */
function applyDefer(state: SeedRunState, ids: readonly string[]): SeedRunState {
  const draft = draftOf(state);
  for (const id of ids) {
    const item = draft.items[id];
    if (item && (item.status === 'uploading' || isHeld(item.status))) {
      setStatus(draft, item, 'queued');
    }
  }
  return commit(state, draft);
}

/**
 * `cancel`: settle every document still queued or waiting as one that never
 * went. A waiting document has nothing in flight: it is between attempts, and
 * the attempt a 429 or a busy vault answered kept nothing.
 *
 * A document already in flight is left `uploading` on purpose. Its request is
 * with the server, and the server will answer it; calling it cancelled here
 * would be this screen saying one thing while the corpus holds another, which
 * is the divergence the whole cancel path exists to close.
 */
function applyCancel(state: SeedRunState, ids: readonly string[]): SeedRunState {
  const draft = draftOf(state);
  for (const id of ids) {
    const item = draft.items[id];
    if (item && (item.status === 'queued' || isHeld(item.status))) {
      setStatus(draft, item, 'cancelled');
    }
  }
  return commit(state, draft);
}

/** Each action's transition, keyed by its type. */
type SeedRunHandlers = {
  [K in SeedRunAction['type']]: (
    _state: SeedRunState,
    _action: Extract<SeedRunAction, { type: K }>,
  ) => SeedRunState;
};

const HANDLERS: SeedRunHandlers = {
  add: (state, action) => applyAdd(state, action.entries, action.group),
  start: (state, action) => applyStart(state, action.ids ?? [action.id]),
  wait: (state, action) => applyWait(state, action.ids ?? [action.id], action.cause),
  requeue: (state, action) => applyRequeue(state, action.ids),
  answer: (state, action) => applyAnswer(state, action.ids),
  settle: (state, action) => applySettle(state, action.id, action.status, action.storedAs),
  settle_many: (state, action) => applySettleMany(state, action.outcomes),
  defer: (state, action) => applyDefer(state, action.ids),
  cancel: (state, action) => applyCancel(state, action.ids ?? state.order),
  follow_staged: (state, action) => applyFollowStaged(state, action.outcomes),
  clear: () => EMPTY_SEED_RUN,
};

/** Advance a run by one action. */
export function seedRunReducer(state: SeedRunState, action: SeedRunAction): SeedRunState {
  const handle = HANDLERS[action.type] as
    ((_state: SeedRunState, _action: SeedRunAction) => SeedRunState) | undefined;
  return handle === undefined ? state : handle(state, action);
}

/** Whether any document is in flight or about to be — the sequential gate. */
function hasInFlight(state: SeedRunState): boolean {
  return state.order.some((id) => {
    const status = state.items[id]?.status;
    return status === 'uploading' || isHeld(status);
  });
}

/**
 * The document to upload next: the first still `queued`, and only while nothing
 * is in flight. Returns null when the run is waiting on a request or has none
 * left to send.
 */
export function selectNextQueued(state: SeedRunState): SeedItem | null {
  if (hasInFlight(state)) return null;
  for (const id of state.order) {
    const item = state.items[id];
    if (item && item.status === 'queued') return item;
  }
  return null;
}

/** The bucket one status is counted in; `unconfirmed` is counted again apart. */
type TallyBucket =
  'landed' | 'failed' | 'remaining' | 'skipped' | 'stopped' | 'awaitingAnswer' | 'staged';

/**
 * Which of the counts a status belongs to. A cancelled document is
 * `stopped` rather than failed or skipped: nobody refused it, and it was not
 * its type -- the person stopped the run before its turn. A staged one is
 * `staged`: the vault holds it and files it once free (#4073).
 */
function bucketOf(status: SeedItemStatus): TallyBucket {
  if (LANDED_STATUSES.includes(status)) return 'landed';
  if (SKIPPED_STATUSES.includes(status)) return 'skipped';
  if (status === 'cancelled') return 'stopped';
  if (isAwaitingAnswerSeedStatus(status)) return 'awaitingAnswer';
  if (isStagedSeedStatus(status)) return 'staged';
  return isSettled(status) ? 'failed' : 'remaining';
}

/** A tally of nothing. */
function emptyTally(): SeedRunTally {
  return {
    total: 0,
    landed: 0,
    failed: 0,
    remaining: 0,
    skipped: 0,
    stopped: 0,
    awaitingAnswer: 0,
    staged: 0,
    unconfirmed: 0,
  };
}

/**
 * Count a run's (or a batch's) {@link SeedStatusCounts} into its counts:
 * one step per status present, however many documents there are (#3882).
 */
export function tallyOfCounts(counts: SeedStatusCounts): SeedRunTally {
  const tally = emptyTally();
  for (const [status, count] of Object.entries(counts) as [SeedItemStatus, number][]) {
    tally.total += count;
    tally[bucketOf(status)] += count;
    if (UNCONFIRMED_STATUSES.includes(status)) tally.unconfirmed += count;
  }
  return tally;
}

/** The counts of one group (a batch) the run was given; none for a group it was not. */
export function seedGroupCounts(state: SeedRunState, group: string): SeedStatusCounts {
  return state.groups[group] ?? {};
}

/** Count a set of documents into landed, failed, remaining, skipped and stopped (#3771). */
export function tallySeedItems(items: readonly Pick<SeedItem, 'status'>[]): SeedRunTally {
  const tally = emptyTally();
  for (const { status } of items) {
    tally.total += 1;
    tally[bucketOf(status)] += 1;
    if (UNCONFIRMED_STATUSES.includes(status)) tally.unconfirmed += 1;
  }
  return tally;
}

/**
 * What the whole run currently holds, counted as {@link tallySeedItems} counts,
 * read off the counts the reducer keeps rather than by walking the run (#3882).
 */
export function seedRunTally(state: SeedRunState): SeedRunTally {
  return tallyOfCounts(state.counts);
}
