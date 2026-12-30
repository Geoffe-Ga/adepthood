/**
 * What each seeding outcome says out loud.
 *
 * Every line names what happened and the one thing the person can do next, and
 * no two outcomes share a sentence — a vault that cannot take files yet reads
 * as exactly that, not as an error, because the remedy is different and so is
 * the feeling. Nothing here congratulates or nudges: the corpus is theirs, and
 * adding to it is an invitation they already accepted.
 *
 * **Each line names the place the document actually reached.** A document goes
 * to the account's vault, or — since #3016, for an account the server finds no
 * vault for — nowhere at all, and the server decides which. The corpus lines
 * below the vault's are the server's other vocabulary; telling somebody "in
 * your vault" about writing that is not there would be the one sentence on this
 * screen nobody could check.
 */
import { MANAGED_SEED_DOCUMENT_LABEL, MAX_SEED_DOCUMENT_LABEL } from './readSeedDocument';
import type { SeedItemStatus, SeedRunTally, SeedSkipStatus, SeedStatusCounts } from './seedRun';

import type { CorpusDestination } from '@/features/Journal/corpusDestination';
import { VAULT_ROW_LABEL } from '@/features/Settings/vaultCopy';
import { CORPUS_DESIGN_CEILING_PASSAGES } from '@/features/Settings/vaultDashboardCopy';

/** The line shown beneath each document's name, keyed by where it got to. */
export const SEED_STATUS_LINES: Record<SeedItemStatus, string> = {
  queued: 'Waiting its turn.',
  // Paced to keep a big folder from being turned away, or waiting out the
  // pause the server asked for (#3556). Nothing is wrong, and it goes next.
  waiting: 'Pausing a moment so everything goes over at a steady pace. This one is next.',
  // The vault answered that it was busy -- a pass of its own holding it for a
  // while (#3770). Not a failure and not this document's doing: the run waits
  // as long as the vault asked, then sends it again.
  vault_waiting:
    "Waiting for your Corpus… It's busy settling what it already holds, and this one goes " +
    "over as soon as it's free.",
  // The vault has been slow to answer (#3852, #3853): the run is giving it room,
  // either backing off before sending this one again or paused until a quick
  // check finds it answering. Nothing has failed, and nothing is asked of anyone.
  vault_catching_up:
    'Your Corpus is catching up, so this one is giving it a little room. It goes over ' +
    'by itself once your Corpus is answering again.',
  // The run is paused for its connection (#3868): the device is offline, or
  // nothing answered the last few documents. Not this document's doing, and it
  // goes by itself once the connection is back.
  connection_waiting:
    "Waiting for your connection. This one goes over by itself as soon as it's back.",
  // The session ended mid-run (#3868). Nothing of this one was kept, and it
  // goes again once the person has signed back in.
  session_waiting: 'Waiting for you to sign in again. This one goes over by itself once you have.',
  uploading: 'Going over now…',
  ingested: 'In your Corpus. It will show up in reflections from here on.',
  vault_unavailable:
    "Where your Corpus is kept didn't answer. Check that it's running, then send this again.",
  // One status, three causes: a vault without uploads, a vault whose version
  // this app cannot negotiate with, and a document marked Intimate, which has no
  // spelling on the vault wire at all. Nothing here can tell which, and the
  // backend answers a single status for all three — so the tier goes first,
  // because it is the only one of the three with a remedy the person holding the
  // file controls. Naming only the vault would send someone to update software
  // that may already be current, or leave someone re-sending a tier that can
  // never go.
  capability_unsupported:
    'Marked Intimate? That stays on this device — pick a different privacy level if you want ' +
    "this in your Corpus. Otherwise Adepthood can't send to where your Corpus is kept just yet; keep this one " +
    'and try again later.',
  // Answered after the document went over, so it cannot promise the vault is
  // unchanged: the vault may have kept it and lost only its reply (#3052).
  // Sending again is safe — the same file updates in place.
  degraded:
    "We couldn't confirm this reached your Corpus. Send it again — the same file updates in " +
    'place rather than making a second copy.',
  // The vault stayed busy through every wait the run would take (#3770). It
  // refused before anything was written, so "nothing was stored" is a fact,
  // and the cause was the vault's moment, so it can go again.
  vault_busy:
    'Your Corpus stayed busy the whole time, so this one is still with you and nothing was ' +
    'stored. Send it again once your Corpus has settled.',
  // The vault refused the file's type with a 415 (#3771) before writing
  // anything. Counted with the skipped files, and offered no resend: the same
  // file is refused the same way.
  unsupported_source:
    "Skipped · your Corpus doesn't take this kind of file as a document, so nothing was " +
    'stored. It is still with you.',
  // The vault never answered through every back-off the run would take, or the
  // run stopped for now while it caught up (#3852). Nobody can say whether it
  // arrived, so this says neither "stored" nor "not stored"; and sending again
  // is safe, because the same file updates in place.
  vault_unresponsive:
    "Your Corpus was too slow to answer, so we couldn't tell whether this one arrived. " +
    "Send it again once it's settled — the same file updates in place.",
  // The vault declined to replace a different document with this name (#3869),
  // so nothing was stored and the first is untouched. The server's own words
  // (`UPLOAD_MESSAGES[NAME_CONFLICT]`, held to them by a drift test), above the
  // row's two answers (#3992).
  name_conflict:
    'A different document with this name is already in your Corpus. Nothing was changed. ' +
    'Choose whether to replace it or keep both.',
  // A busy vault kept it to file once it is free (#4006). Pending, not landed,
  // so it does not say "in your Corpus"; and it asks for no resend, because the
  // vault already holds it and files it in order.
  staged:
    'Your Corpus was busy, so it kept this one to file as soon as it is free. ' +
    "There's nothing more to do — it shows in your list once it lands.",
  in_corpus: 'Kept with the rest of your writing. It will show up in reflections from here on.',
  // The ordinary first answer rather than an error state: the corpus is off
  // until somebody turns it on. It names the setting rather than the endpoint,
  // and the screen offers the way there beneath the list.
  consent_required:
    'Nothing was added. Documents only join your writing once you turn that on, and ' +
    "you haven't yet.",
  // The asymmetry, said plainly and without blaming the file. Placing writing
  // among the frequencies means showing it to a language model, which is
  // exactly what the Intimate tier exists to refuse.
  tier_refused:
    'Marked Intimate, so it stayed on this device and nothing was stored. Placing a document ' +
    'among the frequencies means an AI reads it, and Intimate writing never goes to one. ' +
    'Choose a different privacy level if you want this kept with your writing.',
  format_unreadable:
    "Adepthood can't open this kind of file on its own, so nothing was stored. It reads " +
    'Markdown and plain text — most apps, including Claude and ChatGPT, can export as ' +
    'Markdown. Storage connected to keep your Corpus reads richer formats for you.',
  not_text:
    "This file is named as text but can't be read as text. Save a plain-text copy from the " +
    'app it came from and send that instead.',
  empty_document: "There's no writing in this document, so there was nothing to store.",
  document_too_long:
    'Too long to keep as one piece, so nothing was stored. Split it into shorter ' +
    'pieces and send those.',
  // Not a failure of the document and not phrased as one. Writing that sits at
  // no position on the ontology could only ever be retrieved by recency, which
  // is the thing the corpus replaced.
  unclassified:
    "Adepthood couldn't place this among the frequencies, so it wasn't added — a piece of " +
    'writing has to sit somewhere on the map to be found again. Nothing changed, and you can ' +
    'try again.',
  // The one answer the server gives an account it finds no vault for (#3016).
  // Worded to stay true for each such account: one that never set a vault up,
  // one whose vault is still being prepared, one whose vault could not be
  // reached at the address on record. So it offers "set it up or check on it",
  // never "set one up" alone, and says "for this account" rather than "you
  // have none". It names the Settings row rather than a vault, because the
  // corpus lines are held to never naming one.
  vault_required:
    'Nothing was stored. Documents you bring in are kept with the rest of your writing, and ' +
    `that place isn't ready yet. Open ${VAULT_ROW_LABEL} in Settings to set it up ` +
    'or check on it, then send this again.',
  // The skipped files (#3771): decided on device from a file's name, place and
  // size, before anything was sent. Each opens with "Skipped ·" so a row reads
  // as the count it belongs to, then says why in a phrase and that nothing left.
  //
  // Outside everything the vault reads, or a type it refuses outright.
  unsupported_format: "Skipped · your Corpus doesn't read this type, so it was never sent.",
  // A type the vault reads, left behind because the folder's attachments were
  // not switched on. Offered, never pressed: it is the person's choice.
  attachments_off:
    'Skipped · attachments are off, so this was never sent. Bring the folder in again with ' +
    'them on if you want it too.',
  // The app's own ceiling for one file, said as that and nothing wider: where
  // the Corpus is kept may take less (`managed_too_large` below), and a line
  // claiming this was "as much as one document can carry" contradicted it.
  too_large:
    `Skipped · larger than ${MAX_SEED_DOCUMENT_LABEL}, the largest single file this app sends, ` +
    'so it was never sent.',
  app_settings: "Skipped · an app's own settings rather than your writing, so it was never sent.",
  hidden_file: 'Skipped · a hidden file, so it was never sent.',
  unsafe_name:
    "Skipped · its name or folder can't be sent as it is, so it never was. Renamed, it can " +
    'come in.',
  name_collision:
    'Skipped · another file here has the same path spelled another way, and either would ' +
    'overwrite the other, so neither was sent. Rename one and both can come in.',
  // A Substack export's stat CSVs and subscriber roster (#3798): other people's
  // addresses rather than the person's writing, so the device keeps them.
  subscriber_data:
    'Skipped · a list of who received or opened a post, so it stays on this device and ' +
    'was never sent.',
  // The managed vault's request ceiling (#3051), checked on the server before a
  // byte of the document left it, or on the device from its size before it was
  // read at all (#3872), so "nothing was stored" is a fact either way. The same
  // file can never fit, so this offers a smaller file rather than another go.
  managed_too_large:
    'Too large for where your Corpus is kept, so nothing was stored. It takes single files up ' +
    `to about ${MANAGED_SEED_DOCUMENT_LABEL}; a smaller file, or this one split in parts, will go over.`,
  unreadable: "This file wouldn't open on this device.",
  // Decided on device from the platform's own connectivity signal, before any
  // request was made, so "wasn't sent" is a fact rather than a guess.
  offline: "This device was offline, so this wasn't sent. Send it again once you're connected.",
  // Only a 4xx answer to the one attempt there was: the server turned the
  // document away, so nothing was kept (#3239).
  failed: "This didn't get through, and nothing was stored. You can send it again.",
  // The server kept asking for a pause after the run had waited it out more
  // than once (#3556). Not a judgement of the document: nothing was stored, and
  // it can go again in a minute or two.
  rate_limited:
    'Too many went over at once, so nothing was stored for this one yet. Give it a minute, ' +
    'then send it again.',
  // The request left the device and its answer was lost on the way back: a
  // timeout, a dropped connection, a server error, or a reply this app could
  // not read. The server may already have kept it, so this says only what is
  // known, and names no destination because which one answered is what was
  // lost. Sending again is safe, as for `degraded` (#3238).
  unconfirmed:
    "No clear answer came back, so we couldn't confirm this arrived. Send it again — the same " +
    'file updates in place rather than making a second copy.',
  // Not a refusal by anything. The run was stopped while this one was still
  // waiting its turn, so it was never sent and nothing anywhere changed.
  cancelled:
    'The run stopped while this one was still waiting, so it was never sent and nothing about ' +
    'it changed. Choose it again whenever you like.',
};

/** ADR 0011's design envelope, grouped the way the dashboard says it (#3890). */
const CEILING = `${new Intl.NumberFormat().format(CORPUS_DESIGN_CEILING_PASSAGES)} passages`;

/**
 * The invitation on the empty screen, before anything has been chosen. It says
 * what a managed vault is built for and that a very large import takes time to
 * sort, so neither surprises a writer later (#3890).
 */
export const SEED_EMPTY_INVITATION =
  'Whatever you have already written elsewhere can live here too — notes, exports, ' +
  'documents, a folder of markdown. Bring as much or as little as you like. Managed ' +
  `storage is built for up to about ${CEILING}, and a very large import may take ` +
  'more than one night to sort.';

/**
 * Said while a large conversation export is being opened on the device, before
 * any of it is sent. Reading a big archive takes a moment, and a screen that
 * says nothing looks like a pick that did not take.
 */
export function seedExportOpeningNotice(name: string): string {
  return `Opening ${name} on this device…`;
}

/**
 * Said once a large export has been turned into parts: why there are several
 * rows where one file was chosen, and what was left behind.
 */
export function seedExportPartsNotice(name: string, parts: number): string {
  const how =
    parts === 1
      ? 'so its conversations are going over on their own, as one smaller file'
      : `so its conversations are going over in ${parts} parts`;
  return (
    `${name} is too large to send in one piece, ${how}. Anything else in it — pictures, ` +
    'attachments, activity logs — stays on this device.'
  );
}

/** What the picker button offers. */
export const SEED_CHOOSE_LABEL = 'Choose files';

/** Said when the person closes the picker without choosing anything. */
export const SEED_CANCELLED_NOTICE = 'Nothing chosen — the picker is there whenever you want it.';

/** Said when a pick returns nothing this device can open. */
export const SEED_FAILED_PICK_NOTICE = "Nothing came back from the picker. It's fine to try again.";

/** Said beneath the list when a document is waiting on a permission. */
export const SEED_CONSENT_PROMPT =
  'Adepthood only keeps documents with your writing once you turn that on. Nothing was ' +
  'stored, and the documents are still on your device — turn on "Documents you bring in", ' +
  'then send them again.';

/** What the way there is called. */
export const SEED_CONSENT_LINK_LABEL = 'Open that setting';

/** Between two counts in a line: the same middle dot the batch headers use. */
const COUNT_SEPARATOR = ' · ';

/**
 * How the skipped count is named. Just the word: a file is skipped for its
 * type, its size, its place or its name, and each row says which. Naming one
 * cause here told somebody whose export was too large that its type was wrong.
 */
const SKIPPED_LABEL = 'skipped';

/**
 * How many documents a busy vault kept to file once it is free (#4006, #4073).
 *
 * DRAFT copy (#4073), pending the owner's wording. It says only what the vault
 * answered -- it holds them and files them when free -- and nothing it did not:
 * not that they landed, not when. A count of its own in the run's line, never
 * folded into landed or into the failed nobody could confirm.
 */
export function seedStagedCountLine(count: number): string {
  return `${count} kept by your Corpus, filed once it is free`;
}

/**
 * The run's four counts, always in this order and always all four (#3771):
 * `12 landed · 3 failed · 40 remaining · 18 skipped`. A
 * fifth, `stopped`, follows only when the person stopped something, and the
 * documents a busy vault kept to file later only when it kept some (#4073). Null
 * before the first pick, when there is nothing honest to count.
 *
 * Plain counts, no praise and no pressure: the same line reads the same
 * whether everything landed or nothing did. Deliberately says "landed" rather
 * than naming a destination -- which one answered is the server's word per
 * request, and the per-document row is where the place is named. The staged
 * count is the one exception, because only a vault ever answers it.
 */
export function seedSummaryLine(tally: SeedRunTally): string | null {
  if (tally.total === 0) {
    return null;
  }
  const counts = [
    `${tally.landed} landed`,
    `${tally.failed} failed`,
    `${tally.remaining} remaining`,
    `${tally.skipped} ${SKIPPED_LABEL}`,
  ];
  if (tally.stopped > 0) counts.push(`${tally.stopped} stopped`);
  if (tally.awaitingAnswer > 0) counts.push(`${tally.awaitingAnswer} waiting on your answer`);
  if (tally.staged > 0) counts.push(seedStagedCountLine(tally.staged));
  return counts.join(COUNT_SEPARATOR);
}

// ---------------------------------------------------------------------------
// A name already taken by a different document (#3992)
// ---------------------------------------------------------------------------
//
// A loose file carries a name and bytes and nothing else, so the device cannot
// tell an edited re-send from a different file that shares a name. The server
// says the bytes differ; the writer says which case it is. "Keep both" comes
// first because it loses nothing, and nothing is replaced until they choose.

/** The answer that keeps the new document beside the one already there. */
export const SEED_KEEP_BOTH_LABEL = 'Keep both';

/** The answer that replaces the document already there with this one. */
export const SEED_REPLACE_LABEL = 'Replace it';

/** "Keep both", as a screen reader says it: naming the file it answers for. */
export function seedKeepBothAccessibilityLabel(name: string): string {
  return `Keep both: add ${name} beside the document of that name already in your Corpus`;
}

/** "Replace it", as a screen reader says it: naming the file it answers for. */
export function seedReplaceAccessibilityLabel(name: string): string {
  return `Replace it: ${name} replaces the document of that name already in your Corpus`;
}

/** Where a kept-both document landed, from the server's `stored_as`. */
export function seedKeptAsLine(storedAs: string): string {
  return `Kept as ${storedAs}`;
}

/** Said above the one answer for every conflict, when there is more than one. */
export function seedConflictsLine(count: number): string {
  return (
    `${count} documents share a name with a different document already in your Corpus. ` +
    'Nothing was changed. Answer each one, or all of them at once.'
  );
}

/** "Keep both" for every conflict in the run, counting them. */
export function seedKeepAllLabel(count: number): string {
  return `Keep both for all ${count}`;
}

/** "Replace it" for every conflict in the run, counting them. */
export function seedReplaceAllLabel(count: number): string {
  return `Replace all ${count}`;
}

/**
 * The sub-line beneath the counts when some of the failed may have landed
 * after all (#3239): their reply was lost, so nobody can say. Null when none.
 * A sub-line of Failed rather than a fifth count, because "failed" is true of
 * them as far as anyone can see, and this says what is not known.
 */
export function seedUnconfirmedLine(tally: SeedRunTally): string | null {
  if (tally.unconfirmed === 0) return null;
  const which =
    tally.unconfirmed === 1
      ? "1 of those couldn't be confirmed — it may have arrived"
      : `${tally.unconfirmed} of those couldn't be confirmed — they may have arrived`;
  return `${which}. Sending again updates in place rather than making a second copy.`;
}

/**
 * The progress line for a run that is holding its next document, or null when
 * it is not. The whole run's holds come first (#3868), then the vault's, then
 * the pace's.
 */
function heldProgressLine(
  paused: boolean,
  waitingOnVault: boolean,
  catchingUp: boolean,
  waitingOn: SeedRunHold | null,
): string | null {
  if (waitingOn !== null) {
    return waitingOn === 'session' ? SEED_SESSION_PROGRESS_LINE : SEED_CONNECTION_PROGRESS_LINE;
  }
  if (catchingUp) {
    return SEED_CATCHING_UP_PROGRESS_LINE;
  }
  if (waitingOnVault) {
    return SEED_VAULT_BUSY_PROGRESS_LINE;
  }
  return paused ? SEED_PAUSED_PROGRESS_LINE : null;
}

/**
 * How far along a run is while documents are still going over. Null once
 * nothing is waiting, because a finished run has {@link seedSummaryLine} to
 * say what became of it.
 *
 * The position counts the whole run rather than the latest pick: a second pick
 * appends to the same list, and a number that restarted while the list did not
 * would be a count of something nobody can see. Says "sending" and names no
 * destination — which of the two answered is the server's word per request.
 */
export function seedProgressLine(
  tally: SeedRunTally,
  paused = false,
  waitingOnVault = false,
  catchingUp = false,
  waitingOn: SeedRunHold | null = null,
): string | null {
  if (tally.remaining === 0) {
    return null;
  }
  const held = heldProgressLine(paused, waitingOnVault, catchingUp, waitingOn);
  if (held !== null) {
    return held;
  }
  // Skipped files were never going to be sent, so the position counts only
  // what is sent or was meant to be (#3771).
  const sendable = tally.total - tally.skipped;
  const settled = sendable - tally.remaining;
  return `Sending ${settled + 1} of ${sendable}…`;
}

/** What the whole run is held for, beyond the vault and the pace (#3868). */
export type SeedRunHold = 'connection' | 'session';

/**
 * The progress line while the run waits for its connection (#3868): the device
 * is offline or the relay stopped answering. Nothing failed, and the run
 * carries on by itself.
 */
export const SEED_CONNECTION_PROGRESS_LINE =
  "Waiting for your connection. The rest go over by themselves once it's back…";

/** The progress line while the run waits for the person to sign back in (#3868). */
export const SEED_SESSION_PROGRESS_LINE =
  'Waiting for you to sign in again. The rest go over by themselves once you have…';

/**
 * The progress line while the next document is held for a moment (#3556), so
 * a run waiting out its pace does not claim to be sending.
 */
export const SEED_PAUSED_PROGRESS_LINE =
  'Pausing a moment between documents so they all go over at a steady pace…';

/**
 * The progress line while the next document waits out a busy vault (#3770):
 * the vault's own pass is holding things, not the pace and not the document.
 */
export const SEED_VAULT_BUSY_PROGRESS_LINE =
  "Waiting for your Corpus to finish what it's doing. The rest go over once it's free…";

/**
 * The progress line while the run gives a slow vault room (#3853): backing off,
 * or paused until a quick check finds it answering. Calm on purpose. Nothing
 * failed, nothing is asked of the person, and the run carries on by itself.
 */
export const SEED_CATCHING_UP_PROGRESS_LINE =
  "Your Corpus is catching up, so we've slowed down to give it room. We'll carry on " +
  'by ourselves as soon as it is answering again…';

/**
 * The offer to send again the documents that did not go over (#3556), counting
 * exactly what it will send. Only those: anything that landed stays as it is.
 */
export function seedRetryLabel(count: number): string {
  return count === 1 ? 'Try that one again' : `Try those ${count} again`;
}

// ---------------------------------------------------------------------------
// A queue that carries on while the person moves around the app (#3772)
// ---------------------------------------------------------------------------
//
// The run lives in the app-level upload queue, so leaving this screen carries
// on. It does not outlive the app itself: a picked file cannot be reopened
// after a reload, so closing the tab or the app stops it, and the copy says so
// plainly rather than implying a background service there is not.

/**
 * Shown on the seeding screen while documents are going over: what moving
 * around the app does, and what closing it does.
 */
export const SEED_BACKGROUND_NOTE =
  'These carry on while you use the rest of the app, and you can add more ' +
  'whenever you like. Closing this tab or the app stops them; anything not yet ' +
  'sent stays on your device.';

/**
 * The warning a browser shows before a tab with documents still going over is
 * closed or reloaded -- the one exit that does stop the queue.
 *
 * Browsers have shown their own wording since 2016 and ignore this text; it is
 * set because the API is what arms the prompt, and kept truthful because
 * nothing is served by a string that lies where it does happen to show.
 */
export const SEED_LEAVE_BROWSER_WARNING =
  'Documents are still going over. Closing this tab stops them, and everything still waiting ' +
  'is never sent.';

// ---------------------------------------------------------------------------
// A phone browser, where leaving the tab pauses the queue (#3811)
// ---------------------------------------------------------------------------
//
// A phone browser shows no prompt before a tab goes, and switching apps
// suspends the page outright, so the warning above never appears there. These
// lines say instead, before and while it runs, what keeps an upload going --
// and, afterwards, what became of one the browser cut short.

/**
 * Before a run and while it runs, on a touch-first browser: the upload only
 * goes while this tab is open and in front.
 */
export const SEED_KEEP_TAB_OPEN_LINE =
  'Keep this tab open until it finishes. Switching apps pauses it.';

/** Said once, in the indicator, when the page comes back to the front mid-run. */
export const SEED_RESUMED_AFTER_AWAY_LINE = 'Paused while you were away. Continuing…';

/**
 * On the next open of the seeding screen after the browser discarded a page
 * mid-run: the picked files went with it, so the rest has to be chosen again.
 * What landed stays landed, and the server still finishes it (#3810).
 */
export function seedStoppedRunLine(landed: number): string {
  if (landed === 0) {
    return 'Your last upload stopped before anything landed. Choose those documents again to send them.';
  }
  return `Your last upload stopped partway, after ${landed} landed. Choose the rest again to send them.`;
}

/** Stops the whole queue; what is with the server already finishes. */
export const SEED_STOP_ALL_LABEL = 'Stop sending the rest';

/** Stops one batch, leaving the others queued. */
export const SEED_STOP_BATCH_LABEL = 'Stop this batch';

/** "1 file", "40 files". */
function fileCount(count: number): string {
  return count === 1 ? '1 file' : `${count} files`;
}

/**
 * The app-wide indicator's line: how much of the queue is still to go, and,
 * once any has, how much failed (#3771) -- the one count worth a glance from
 * elsewhere in the app. The full four are on the seeding screen it opens.
 */
export function uploadQueueIndicatorLine(remaining: number, failed = 0): string {
  const line = `Uploading${COUNT_SEPARATOR}${remaining} remaining`;
  return failed > 0 ? `${line}${COUNT_SEPARATOR}${failed} failed` : line;
}

// ---------------------------------------------------------------------------
// After the queue drains: the one vault pass over what landed (#3773)
// ---------------------------------------------------------------------------
//
// Quiet lines, said from the same place the queue's own line was, once nothing
// is left to send. The pass runs on the server whether or not this app stays
// open, so none of them asks anything of the person.

/**
 * While the vault weaves in what the run landed (#3878). Shown once the queue
 * has drained, never while documents are still going over: closing the app
 * then still stops them, and {@link SEED_BACKGROUND_NOTE} says so. The wait is
 * "usually until tomorrow" because nothing measures a tighter one yet, and the
 * pass is the server's, so the app may be closed; the server leaves one notice
 * in Prompts when the run ends.
 */
export const SETTLING_LINE =
  'Your Corpus is working through what you sent. A large import usually takes until ' +
  "tomorrow. You can close the app; you'll find a note in Prompts when it's done.";

/** Once the pass has gone through the whole ladder. */
export const SETTLED_LINE = "What you've sent has settled into your Corpus.";

/**
 * When the pass ended without every stage finishing -- a stage the vault
 * refused, or classification still waiting on an AI model to read with (#3867).
 * Nothing is asked of the person here; the Corpus dashboard is where a stage
 * that did not finish is shown and can be tried again.
 */
export const SETTLE_UNFINISHED_LINE =
  'What you sent is saved, but not all of it has settled into your Corpus yet.';

/** When the vault could not be reached for the pass; what landed stays landed. */
export const SETTLE_DEFERRED_LINE =
  'Where your Corpus is kept was out of reach just now. What you sent is saved, and will settle on a later pass.';

/** How a finished upload run's notice reads (#3878), as the server says it. */
export type ImportNoticeOutcome = 'done' | 'stopped';

/** The notice's one action: the Corpus dashboard, where each stage is shown. */
export const IMPORT_NOTICE_OPEN_LABEL = 'Open Your Corpus';

/** The caption over each notice; Prompts heads the section "Your Corpus". */
export const IMPORT_NOTICE_HEADING = 'What you sent';

/** "1 document", "40 documents". */
function documentCount(count: number): string {
  return count === 1 ? '1 document' : `${count} documents`;
}

/** The calendar day a run was sent, in words ("November 30"), in the device's locale. */
export function importNoticeDateLabel(sentAt: string): string {
  return new Date(sentAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
}

/**
 * The notice a finished run leaves (#3878): what was done with how many, and
 * the day they were sent. Counts and dates only; a run that stopped short says
 * where to look, and nothing more.
 */
export function importNoticeLine(
  outcome: ImportNoticeOutcome,
  landed: number,
  sentOn: string,
): string {
  const what = `the ${documentCount(landed)} you sent on ${sentOn}`;
  return outcome === 'done'
    ? `Your Corpus has worked through ${what}.`
    : `Your Corpus stopped before it finished working through ${what}. ` +
        `${IMPORT_NOTICE_OPEN_LABEL} to see where.`;
}

/** What a batch header needs to say where the batch stands. */
export interface SeedBatchHeader {
  /** The folder's import name; null for files picked one by one. */
  name: string | null;
  state: 'queued' | 'sending' | 'settled';
  total: number;
  remaining: number;
}

/**
 * The header row above one batch in the run list: its folder's name when it
 * has one, then queued, going over, or done.
 */
export function seedBatchHeaderLine(batch: SeedBatchHeader): string {
  const where =
    batch.state === 'queued'
      ? `Queued · ${fileCount(batch.total)}`
      : batch.state === 'sending'
        ? uploadQueueIndicatorLine(batch.remaining)
        : `Done · ${fileCount(batch.total)}`;
  return batch.name === null ? where : `${batch.name} · ${where}`;
}

// ---------------------------------------------------------------------------
// The way in, when there is nowhere to keep a document yet (#3017)
// ---------------------------------------------------------------------------
//
// A corpus lives in a vault (#3015), so "Bring in your writing" is offered to
// an account with nowhere to keep a document as an invitation to give its
// corpus a place first -- never hidden, never disabled, and never a task. These
// lines are shown only when the server has said nothing is attached; an
// account whose vault state is unknown gets the picker and the ordinary lines.

/** The Settings row that opens the seeding screen, named as it always was. */
export const SEED_ROW_LABEL = 'Bring in your writing';

/** What that row says when there is a place to keep what comes in, or nobody knows. */
export const SEED_ROW_DESCRIPTION =
  'Add notes, exports, and documents you have already written elsewhere.';

/** What that row says to an account with nowhere to keep a document yet. */
export const SEED_ROW_VAULT_FIRST_DESCRIPTION =
  `Documents you bring in are kept with the rest of your writing. Set that up under ` +
  `${VAULT_ROW_LABEL}, then bring them in.`;

/** The Journal band's open action for an account with nowhere to keep a document yet. */
export const VAULT_FIRST_CTA = 'Give your writing a place to live';

/**
 * The words that open each corpus destination, keyed by the destination.
 *
 * One record rather than a label chosen beside a route, so the words a person
 * taps cannot come to name somewhere other than where the tap goes.
 */
export const CORPUS_CTA_BY_DESTINATION: Readonly<Record<CorpusDestination, string>> = {
  CorpusConsent: 'Look at the decision',
  SeedCorpus: SEED_ROW_LABEL,
  VaultSettings: VAULT_FIRST_CTA,
};

/** What the seeding screen says in place of the picker when there is nowhere to keep a document. */
export const SEED_VAULT_INVITATION =
  "Documents you bring in are kept with the rest of your writing, and there isn't a place for " +
  'them yet. Set one up, and they can come in from there. Your journal works the same ' +
  'either way.';

/** The way there from the seeding screen. */
export const SEED_VAULT_INVITATION_LINK_LABEL = `Open ${VAULT_ROW_LABEL}`;

/** Every line above, for the copy sweep. */
export const VAULT_GATE_COPY: readonly string[] = [
  SEED_ROW_LABEL,
  SEED_ROW_DESCRIPTION,
  SEED_ROW_VAULT_FIRST_DESCRIPTION,
  VAULT_FIRST_CTA,
  SEED_VAULT_INVITATION,
  SEED_VAULT_INVITATION_LINK_LABEL,
  ...Object.values(CORPUS_CTA_BY_DESTINATION),
];

/**
 * Each reason a folder file stayed on the device, as a phrase after its count
 * (#3882), in the order {@link SeedSkipStatus} lists them.
 */
const SKIP_FOLD_PHRASES: Readonly<Record<SeedSkipStatus, string>> = {
  unsupported_format: "of a type your Corpus doesn't read",
  attachments_off: 'left out with attachments off',
  too_large: `larger than ${MAX_SEED_DOCUMENT_LABEL}`,
  app_settings: 'app settings',
  hidden_file: 'hidden',
  unsafe_name: "with a name that can't be sent",
  name_collision: 'spelled two ways that would overwrite each other',
  subscriber_data: 'listing who received or opened a post',
};

/** How many of a batch's documents stayed on the device, for each reason that has any. */
function skipParts(counts: SeedStatusCounts): { total: number; parts: string[] } {
  let total = 0;
  const parts: string[] = [];
  for (const [reason, phrase] of Object.entries(SKIP_FOLD_PHRASES) as [SeedSkipStatus, string][]) {
    const count = counts[reason] ?? 0;
    if (count === 0) continue;
    total += count;
    parts.push(`${count} ${phrase}`);
  }
  return { total, parts };
}

/**
 * The line a batch's skipped files fold into (#3882): how many stayed on the
 * device, by reason -- `3 skipped before sending: 1 app settings, 2 hidden.`
 * Null when the batch skipped none. A folder can hold thousands of files nobody
 * would send, and a row each made the run a list of what was left behind.
 */
export function seedSkippedFoldLine(counts: SeedStatusCounts): string | null {
  const { total, parts } = skipParts(counts);
  if (total === 0) return null;
  return `${total} ${SKIPPED_LABEL} before sending: ${parts.join(', ')}.`;
}

/** The way to see each folded file, counting them. */
export function seedShowSkippedLabel(count: number): string {
  return count === 1 ? 'Show the skipped file' : `Show the ${count} skipped files`;
}

/** The way to fold them again. */
export const SEED_HIDE_SKIPPED_LABEL = 'Hide the skipped files';
