/**
 * The words of the "Your vault" dashboard (#3776).
 *
 * Every closed vocabulary ``GET /vault/pipeline`` answers with -- a folder's
 * writer or the reason it has none, a document's stages, a pass's outcome and
 * failure code -- is worded here, and a token this app has no words for still
 * reads as a plain sentence. Nothing on the screen is ever the token itself.
 *
 * Quiet by design (NORTH-STAR "Default to quiet"): counts are counts, a finished
 * stage is a tick, and nothing here is a score, a streak or a percentage. An
 * empty folder is not a gap to fill; it says what would fill it, if anything.
 */
import type { SentSummary, VaultArea } from './vaultDashboardModel';

import type { StageRun, UploadReceipt, VaultFolder, VaultDocument } from '@/api';

type FolderReason = NonNullable<VaultFolder['writer_reason']>;
type DocumentStage = VaultDocument['stages'][number]['stage'];
type DocumentOutcome = VaultDocument['stages'][number]['outcome'];

export const VAULT_DASHBOARD_TITLE = 'Your Corpus';
export const VAULT_DASHBOARD_LEAD =
  'What has come in, what has been done with it, and which rooms of your Corpus are still quiet.';

export const VAULT_UPLOADS_HEADING = 'What came in';
export const VAULT_CREEK_HEADING = 'What has been done with your Corpus';
export const VAULT_DOCUMENTS_HEADING = 'Each file, step by step';
export const VAULT_SHAPE_HEADING = 'The shape of your Corpus';

export const VAULT_UPDATE_NEEDED =
  'The software behind your Corpus needs an update to show this. What your Corpus holds, and what has been done with each file, will show here once it has one.';
export const VAULT_DASHBOARD_NOT_CONNECTED =
  'Nothing is connected to keep your Corpus, so there is nothing here to show yet. Where your writing lives is set up in Settings.';
export const VAULT_DASHBOARD_OPEN_SETTINGS = 'Where your writing lives';
export const VAULT_DASHBOARD_NOTHING_YET =
  'Nothing has come in yet. When you bring in writing you already have, each file will show here with where it landed.';
/** Under "What came in" while older files remain: the next page, on request (#3883). */
export const VAULT_UPLOADS_SHOW_EARLIER = 'Show earlier files';
export const VAULT_UPLOADS_EARLIER_FAILED =
  "Earlier files didn't load just now. Try again in a moment.";
export const VAULT_DASHBOARD_NO_PASSES = 'No passes over your Corpus are recorded here yet.';
export const VAULT_DASHBOARD_READ_FAILURE =
  "The page for your Corpus didn't load just now. Your writing is safe; try again in a moment.";
export const VAULT_DASHBOARD_RETRY = 'Try again';

/**
 * A managed Corpus stops when it isn't in use and takes a little while to
 * start again; a read that ran out of time while it booted says so, and the
 * page reads again on its own before it falls back to "not reachable".
 */
export const VAULT_DASHBOARD_WAKING =
  "Your Corpus is waking up. It rests when it isn't in use and takes a moment to start; this page will look again on its own.";

/** Said in place of "not reachable" once a check found the Corpus answering, while the page reads again. */
export const VAULT_DASHBOARD_READING_AGAIN = 'Your Corpus answered. Reading what it holds again…';

/**
 * The outage, in the dashboard's own word for the vault. It says what is the
 * matter, that the writing is kept, and what happens with no one doing
 * anything: whatever needs the Corpus waits for it.
 */
export const VAULT_DASHBOARD_UNREACHABLE =
  "Your Corpus isn't reachable just now. Your entries are saved here, and anything that needs it will wait until it is back.";

/**
 * What "Try again" is for. Once the waking minute is over this page asks
 * nothing on its own, so the button is the way back without leaving the page.
 */
export const VAULT_DASHBOARD_TRY_AGAIN_HINT =
  "This page isn't checking on its own. Try again asks once more and, when your Corpus answers, shows what it holds.";

/** The entry point on Settings → Where your writing lives, and on a finished Seed run. */
export const VAULT_DASHBOARD_OPEN_LABEL = 'See what is in your Corpus';
export const SEED_SEE_WHERE_LABEL = 'See where everything went';

export const WRITERLESS_LINE = "This one doesn't fill on its own";

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVICE_UNAVAILABLE = 503;

/** Digits grouped the way the device's own locale groups them: 1,240. */
const GROUPED = new Intl.NumberFormat();

function grouped(count: number): string {
  return GROUPED.format(count);
}

const NOTHING_YET = 'Nothing here yet — ';

/** What fills an empty folder, by the writer Creek names for it. */
const WRITER_FILLS: Readonly<Record<string, string>> = {
  ingest: 'fills as you bring your writing in',
  'link.eddies': 'fills as your writing gathers around a theme',
  'link.threads': 'fills as a theme carries on through your writing over time',
  'classify.praxis': 'fills as practices surface in your writing',
  'generate.wavelength': 'fills as the phases your writing moves through are mapped',
  save: 'fills when you keep something here',
  compile: 'fills as your writing is gathered by frequency',
  'generate.voice': 'fills as your Corpus learns how you write',
  'generate.lexicon': 'fills as your Corpus learns the words you return to',
  draft: 'fills when you draft in your own voice',
  'generate.decisions': 'fills as decisions surface in your writing',
  'generate.compost': "fills with what's been set aside to break down",
  'generate.paradox': 'fills as tensions in your writing come to light',
  'generate.synchronicity': 'fills as meaningful coincidences surface',
  'generate.unnamed': "fills with what doesn't have a name yet",
  authors: 'fills as you bring in the writing of others',
  'voice-drafts': 'fills as drafts in your voice are kept',
};
const WRITER_FILLS_FALLBACK = 'fills as your writing is worked through';

/** Why a writerless folder stays as it is. */
const WRITERLESS_REASONS: Readonly<Record<FolderReason, string>> = {
  container: 'it holds the folders beneath it',
  owner_curated: "it's yours to fill",
  indexed_at_parent: 'its notes are gathered in the folder above it',
  template_example: 'it is an example that came with your Corpus',
};

/** "01-Fragments" -> "Fragments"; "External-Sources" -> "External Sources". */
function humaniseSegment(segment: string): string {
  const words = segment
    .replace(/^\d+-/u, '')
    .split('-')
    .map((word) => (word.toLowerCase() === 'ai' ? 'AI' : word))
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A folder path in words: ``04-Praxis/Daily`` -> "Praxis · Daily". */
export function folderLabel(path: string): string {
  return path.split('/').filter(Boolean).map(humaniseSegment).join(' · ');
}

/** The shelf every upload lands under, left out of "Landed in …" because it says nothing. */
const FRAGMENTS_SHELF = /^\d+-Fragments\//u;

/** "Landed in Writing · Substack", for a folder Creek reported. */
export function landedInLine(path: string): string {
  return `Landed in ${folderLabel(path.replace(FRAGMENTS_SHELF, ''))}`;
}

/** The quiet line under a folder's name, or null when its count says enough. */
export function folderNote(folder: VaultFolder): string | null {
  if (folder.writer === null) {
    const reason = folder.writer_reason ? WRITERLESS_REASONS[folder.writer_reason] : null;
    return reason ? `${WRITERLESS_LINE} — ${reason}.` : `${WRITERLESS_LINE}.`;
  }
  if (folder.count > 0) return null;
  return `${NOTHING_YET}${fillsWith(folder.writer)}.`;
}

/** A folder named within its area: ``01-Fragments/Writing/Substack`` -> "Writing · Substack". */
export function childLabel(path: string, areaPath: string): string {
  return folderLabel(path.slice(areaPath.length + 1));
}

/** What fills a folder, by its writer, as the rest of a "Nothing here yet — …" line. */
function fillsWith(writer: string | null): string {
  return (writer === null ? undefined : WRITER_FILLS[writer]) ?? WRITER_FILLS_FALLBACK;
}

/**
 * The area's one quiet line when it holds nothing: what fills it, once, or that
 * Creek does not fill it. Null when the area holds something -- its count and
 * summary say enough.
 */
export function areaNote(area: VaultArea): string | null {
  if (area.total > 0) return null;
  return area.hasWriter ? `${NOTHING_YET}${fillsWith(area.writer)}.` : `${WRITERLESS_LINE}.`;
}

/** "Writing · Substack 212, Journal 4": the filled folders of an area, on one line. */
export function areaSummary(area: VaultArea): string | null {
  const filled = area.children
    .filter((child) => child.count > 0)
    .map((child) => `${childLabel(child.path, area.path)} ${String(child.count)}`);
  return filled.length > 0 ? filled.join(', ') : null;
}

/** Folders whose notes are kept at the area's own level, said once for all of them. */
export function indexedLine(count: number): string {
  return count === 1
    ? 'Notes for its one folder are kept together here.'
    : `Notes for all ${String(count)} of its folders are kept together here.`;
}

/**
 * The line under one folder of an open area, only where it adds to the area's:
 * why Creek leaves it to you, or -- when it is filled differently from the
 * rest of its area -- what fills it.
 */
export function childNote(child: VaultFolder, area: VaultArea): string | null {
  if (child.writer === null) return folderNote(child);
  if (child.count > 0 || child.writer === area.writer) return null;
  return `${NOTHING_YET}${fillsWith(child.writer)}.`;
}

/** The area header's spoken name: its label and its count. */
export function areaAccessibilityLabel(label: string, total: number): string {
  return total > 0 ? `${label}, ${String(total)}` : `${label}, nothing yet`;
}

const DOCUMENT_STAGE_LABELS: Readonly<Record<DocumentStage, string>> = {
  ingested: 'Brought in',
  classified: 'Classified',
  praxis_scanned: 'Read for praxis',
  'linked:embeddings': 'Linked by meaning',
  'linked:eddies': 'Eddies',
  'linked:threads': 'Threads',
};

const DOCUMENT_OUTCOME_MARKS: Readonly<Record<DocumentOutcome, string>> = {
  ok: '✓',
  partial: 'partly',
  failed: "didn't finish",
};

export function documentStageLabel(stage: DocumentStage): string {
  return DOCUMENT_STAGE_LABELS[stage];
}

export function documentStageMark(outcome: DocumentOutcome): string {
  return DOCUMENT_OUTCOME_MARKS[outcome];
}

/**
 * Where one stage's newest pass stands, as the screen reads it. ``deferred`` is
 * a stage the server held back rather than send: another pass held the Corpus,
 * or the step it reads from had not finished. ``unrun`` is a stage of the
 * ladder no pass is recorded for yet. ``waitingForAi`` is a classification or
 * voice pass that failed because no model could run it: nothing stands in for
 * the model, and the owner's own key is one that can (the voice pass spends it
 * from ADR 0009's amendment of 2026-12-22). ``cannotYet`` is a linking stage
 * that failed for the same reason (#3813): no key is ever spent on linking, so
 * nothing the owner presses can run it, and the row says so plainly.
 * ``waitingOnLinks`` is eddies or threads held behind such a stage: they read
 * what it makes, so they wait on it rather than on the owner.
 */
export type PassState =
  | 'done'
  | 'partly'
  | 'running'
  | 'unfinished'
  | 'waitingForAi'
  | 'cannotYet'
  | 'unconfirmed'
  | 'deferred'
  | 'waitingOnLinks'
  | 'unrun';

/** One stage's newest pass, worded by :func:`passLine`. */
export interface PassSummary {
  stage: StageRun['stage'];
  state: PassState;
  emitted: number;
  failureCode: string | null;
}

/**
 * The row that follows Classified: what the model read for praxis in that pass
 * (#3814). Not a stage of the ladder -- praxis is read inside classification --
 * so it has no button of its own, and it is a row only when the pass kept a
 * count the model gave.
 */
export const PRAXIS_STAGE = 'praxis';

const PASS_STAGE_LABELS: Readonly<Record<string, string>> = {
  classify: 'Classified',
  [PRAXIS_STAGE]: 'Read for praxis',
  voice: 'Voice',
  embeddings: 'Linked by meaning',
  eddies: 'Eddies',
  threads: 'Threads',
};
const PASS_STAGE_FALLBACK = 'Another pass';

const FAILURE_REASONS: Readonly<Record<string, string>> = {
  request_key_rejected: 'your AI provider turned down your key, so add a new one in Settings',
  busy: 'your Corpus was busy, so it will try again',
  interrupted: 'your Corpus restarted partway through; its next pass picks up where it stopped',
};
const FAILURE_REASON_FALLBACK = 'your Corpus will try again on its next pass';

/** Why a pass didn't finish, by its published code, or the plain fallback. */
function failureReason(failureCode: string | null): string {
  return (failureCode ? FAILURE_REASONS[failureCode] : undefined) ?? FAILURE_REASON_FALLBACK;
}

/**
 * What a stage that is waiting for AI needs, said once under the table and in
 * each such row's spoken name. It never promises a retry: none helps until a
 * model can run the stage.
 */
export const PASS_WAITING_FOR_AI =
  'Waiting for AI: add your own AI key in Settings, or allow it when you upload.';

/**
 * The same ask for the Voice row (#3816). An upload's key sorts that upload
 * and is not kept, so it never reaches a voice pass; the row's own Retry asks
 * for the key and spends it on that press.
 */
export const PASS_VOICE_WAITING_FOR_AI =
  'Waiting for AI: add your own AI key in Settings, or use it when you press Retry.';

const VOICE_STAGE = 'voice';

/** What one stage waiting for AI asks for, in full. */
export function passWaitingForAi(stage: string): string {
  return stage === VOICE_STAGE ? PASS_VOICE_WAITING_FOR_AI : PASS_WAITING_FOR_AI;
}

/** What follows a stage's name in its sentence, for every state whose words never vary. */
const PASS_LINE_TAILS: Readonly<
  Record<Exclude<PassState, 'done' | 'unfinished' | 'waitingForAi'>, string>
> = {
  running: 'running',
  partly: 'partly done; some writing is still to be sorted',
  cannotYet: "your Corpus can't do this yet",
  unconfirmed: "may have finished; your Corpus didn't say",
  deferred: 'waiting on the steps before it to finish',
  waitingOnLinks: `waiting on ${PASS_STAGE_LABELS.embeddings ?? PASS_STAGE_FALLBACK}`,
  unrun: "hasn't run yet",
};

/** "9 marked", "nothing new": what the model marked for praxis, in a few words. */
function praxisMarked(count: number): string {
  return count > 0 ? `${grouped(count)} marked` : 'nothing new';
}

/**
 * What one stage's count counts (#3812), so no two counts read as one share:
 * classification's is the fragments it sorted that pass, Linked by meaning's
 * the links it made, the clusterers' the eddies or threads they found, Voice's
 * the register samples it wrote (#3816). Each has its singular, its plural,
 * and a short form for the table's status column. A stage this app has no
 * words for shows its count bare.
 */
interface PassUnit {
  one: string;
  many: string;
  shortOne: string;
  shortMany: string;
}

const PASS_UNITS: Readonly<Record<string, PassUnit>> = {
  classify: {
    one: 'newly sorted this pass',
    many: 'newly sorted this pass',
    shortOne: 'sorted',
    shortMany: 'sorted',
  },
  // What the voice pass wrote: copies of passages that sound like the owner,
  // one register at a time (#3816).
  voice: {
    one: 'register sample',
    many: 'register samples',
    shortOne: 'sample',
    shortMany: 'samples',
  },
  embeddings: { one: 'link', many: 'links', shortOne: 'link', shortMany: 'links' },
  eddies: { one: 'eddy', many: 'eddies', shortOne: 'eddy', shortMany: 'eddies' },
  threads: { one: 'thread', many: 'threads', shortOne: 'thread', shortMany: 'threads' },
};

/** "12,886 links", "1 eddy", or the grouped count alone for a stage with no unit. */
function countWithUnit(stage: string, count: number, short: boolean): string {
  const unit = PASS_UNITS[stage];
  if (unit === undefined) return grouped(count);
  const [one, many] = short ? [unit.shortOne, unit.shortMany] : [unit.one, unit.many];
  return `${grouped(count)} ${count === 1 ? one : many}`;
}

/**
 * "Eddies ✓ · 9 eddies", "Linked by meaning ✓ · 12,886 links", "Threads —
 * running", "Classified — didn't finish: …".
 */
export function passLine(pass: PassSummary): string {
  const label = PASS_STAGE_LABELS[pass.stage] ?? PASS_STAGE_FALLBACK;
  if (pass.stage === PRAXIS_STAGE) return `${label} ✓ · ${praxisMarked(pass.emitted)}`;
  if (pass.state === 'done') {
    return pass.emitted > 0
      ? `${label} ✓ · ${countWithUnit(pass.stage, pass.emitted, false)}`
      : `${label} ✓`;
  }
  if (pass.state === 'unfinished') {
    return `${label} — didn't finish: ${failureReason(pass.failureCode)}.`;
  }
  if (pass.state === 'waitingForAi') return `${label} — ${passWaitingForAi(pass.stage)}`;
  return `${label} — ${PASS_LINE_TAILS[pass.state]}`;
}

/**
 * The stage table: one row per stage, each on one line at phone width. A row
 * is the stage's name, a status of a word or two, and -- where the stage is
 * short of done -- its own button. The whole sentence (:func:`passLine`) is
 * the status's spoken name, so nothing the short label drops is lost to a
 * screen reader.
 */
export const PASS_TABLE_STEP_HEADING = 'Step';
export const PASS_TABLE_STATUS_HEADING = 'Status';

/** The stage's name, as its row and its button's spoken name say it. */
export function passStageLabel(stage: string): string {
  return PASS_STAGE_LABELS[stage] ?? PASS_STAGE_FALLBACK;
}

const PASS_STATUS_LABELS: Readonly<Record<Exclude<PassState, 'done'>, string>> = {
  running: 'Running',
  partly: 'Partly done',
  unfinished: "Didn't finish",
  // "Waiting for AI" is one character too wide for the column at 360px.
  waitingForAi: 'Awaiting AI',
  cannotYet: "Can't yet",
  unconfirmed: 'Unknown',
  deferred: 'Waiting',
  waitingOnLinks: 'Waiting',
  unrun: 'Not run yet',
};
const PASS_DONE_LABEL = 'Done';

/**
 * "Done · 13,144 links", "Running", "Didn't finish": a row's status, short
 * enough for one line. A finished row has no button, so its count and unit
 * have the button's column too. The praxis row says what it marked: "9
 * marked", "Nothing new".
 */
export function passStatusLabel(
  pass: Pick<PassSummary, 'state' | 'emitted'> & Partial<Pick<PassSummary, 'stage'>>,
): string {
  if (pass.stage === PRAXIS_STAGE) {
    const words = praxisMarked(pass.emitted);
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  if (pass.state !== 'done') return PASS_STATUS_LABELS[pass.state];
  if (pass.emitted <= 0) return PASS_DONE_LABEL;
  return `${PASS_DONE_LABEL} · ${countWithUnit(pass.stage ?? '', pass.emitted, true)}`;
}

/** What a row's button asks for: the stage again after it failed, or its completion. */
export type PassAction = 'retry' | 'complete';

const PASS_ACTIONS: Readonly<Partial<Record<PassState, PassAction>>> = {
  unfinished: 'retry',
  waitingForAi: 'retry',
  partly: 'complete',
  unconfirmed: 'complete',
  deferred: 'complete',
  unrun: 'complete',
};

/** The button a row carries, or null for a stage that is done or already going. */
export function passAction(state: PassState): PassAction | null {
  return PASS_ACTIONS[state] ?? null;
}

const PASS_ACTION_LABELS: Readonly<Record<PassAction, string>> = {
  retry: 'Retry',
  complete: 'Complete',
};

export function passActionLabel(action: PassAction): string {
  return PASS_ACTION_LABELS[action];
}

/** "Retry: Linked by meaning" -- the button's spoken name says which row it is on. */
export function passActionAccessibilityLabel(action: PassAction, stage: string): string {
  return `${PASS_ACTION_LABELS[action]}: ${passStageLabel(stage)}`;
}

/**
 * One row's press that did not start its stage: one short line under the
 * table, by the server's status and closed ``detail``. Each says what
 * happened and, where there is one, what to do next.
 */
export const STAGE_RUN_TOO_SOON = 'Asked a moment ago. Try again in a minute.';
export const STAGE_RUN_ALREADY_GOING = 'Another step is running. Try this one after it.';
export const STAGE_RUN_WAITING = 'This step needs an earlier one to finish first.';
export const STAGE_RUN_SEED_ACTIVE = 'Your documents are still coming in. Try after.';
export const STAGE_RUN_UNREACHABLE = "Your Corpus didn't answer. Try again in a moment.";
export const STAGE_RUN_CANNOT = "Your Corpus can't run steps from here yet.";
export const STAGE_RUN_FAILED = "That didn't go through. Try again in a moment.";

const STAGE_RUN_REFUSALS: Readonly<Record<string, string>> = {
  pipeline_already_running: STAGE_RUN_ALREADY_GOING,
  stage_waiting_on_earlier: STAGE_RUN_WAITING,
  seed_run_active: STAGE_RUN_SEED_ACTIVE,
  vault_not_connected: STAGE_RUN_CANNOT,
  pipeline_unsupported: STAGE_RUN_CANNOT,
};

/** The line for a row's press the server refused, by its status and closed ``detail``. */
export function stageRunRefusalLine(status: number, detail: string): string {
  if (status === HTTP_TOO_MANY_REQUESTS) return STAGE_RUN_TOO_SOON;
  const known = STAGE_RUN_REFUSALS[detail];
  if (known !== undefined) return known;
  return status === HTTP_SERVICE_UNAVAILABLE ? STAGE_RUN_UNREACHABLE : STAGE_RUN_FAILED;
}

/**
 * "Try to fix now" (``POST /vault/pipeline/run``): one more pass over
 * everything, now, offered wherever a pass is partly done, didn't finish,
 * didn't say, or is waiting. One press, one sentence back.
 */
export const FIX_NOW_LABEL = 'Try to fix now';
export const FIX_NOW_LEAD = 'Some of this did not finish. Your Corpus can go over it again now.';
export const FIX_NOW_STARTED =
  'Your Corpus is going over everything again. This page will follow along.';
export const FIX_NOW_ALREADY_GOING =
  'Your Corpus is already working through a pass. This page will follow along.';
export const FIX_NOW_TOO_SOON = 'Your Corpus was asked a moment ago. Try again in a minute.';
export const FIX_NOW_UNREACHABLE =
  "Where your Corpus is kept didn't answer just now. Your writing is safe; try again in a moment.";
export const FIX_NOW_CANNOT = "Your Corpus can't go over its passes from here yet.";
/**
 * Your documents are still going over (#3855). A pass over everything now would
 * compete with them for the same vault, so it waits until they have settled.
 */
export const FIX_NOW_SEED_RUN_ACTIVE =
  'Your documents are still going over. Once they have settled, your Corpus can go over ' +
  'everything again.';
export const FIX_NOW_FAILED =
  "That didn't go through just now. Your writing is safe; try again in a moment.";

const ALREADY_GOING_DETAIL = 'pipeline_already_running';
const SEED_RUN_ACTIVE_DETAIL = 'seed_run_active';
const CANNOT_DETAILS: ReadonlySet<string> = new Set([
  'vault_not_connected',
  'pipeline_unsupported',
]);

/** The sentence for a press the server refused, by its status and closed ``detail``. */
export function fixNowRefusalLine(status: number, detail: string): string {
  if (status === HTTP_TOO_MANY_REQUESTS) return FIX_NOW_TOO_SOON;
  if (detail === ALREADY_GOING_DETAIL) return FIX_NOW_ALREADY_GOING;
  if (detail === SEED_RUN_ACTIVE_DETAIL) return FIX_NOW_SEED_RUN_ACTIVE;
  if (status === HTTP_SERVICE_UNAVAILABLE) return FIX_NOW_UNREACHABLE;
  if (CANNOT_DETAILS.has(detail)) return FIX_NOW_CANNOT;
  return FIX_NOW_FAILED;
}

/**
 * Files whose answer never came back. The server keeps no copy to send again,
 * so the fix is to send them again from Seed -- which is safe: a file sent
 * twice is one file in the Corpus, kept in place.
 */
export function resendUnconfirmedLine(count: number): string {
  const files = count === 1 ? '1 file' : `${grouped(count)} files`;
  const them = count === 1 ? 'it' : 'them';
  return `${files} couldn't be confirmed. Sending ${them} again is safe: a file sent twice is kept once.`;
}

/**
 * The last pass, in the device's own clock: its time alone today, "yesterday"
 * and its time the day before, and its day and time before that, so a stale
 * pass reads as stale (#3812). A pass the clock puts ahead of now reads as
 * today rather than as a day to come.
 *
 * @param time - The pass's wall-clock time, e.g. "8:53 AM".
 * @param daysAgo - Calendar days between the pass and today, in the device's zone.
 * @param day - The pass's own day, e.g. "20 Nov", said when it is older than yesterday.
 */
export function lastPassLine(time: string, daysAgo: number, day: string): string {
  if (daysAgo <= 0) return `Last pass ${time}`;
  if (daysAgo === 1) return `Last pass yesterday, ${time}`;
  return `Last pass ${day}, ${time}`;
}

const RECEIPT_NOT_LANDED: Readonly<Record<string, string>> = {
  degraded: "Couldn't be confirmed",
  vault_unavailable: "Didn't land — where your Corpus is kept wasn't reachable",
  capability_unsupported: "Didn't land — your Corpus can't take files yet",
};
const RECEIPT_NOT_LANDED_FALLBACK = "Didn't land";

/** Whether a receipt is one the vault took. */
export function receiptLanded(receipt: UploadReceipt): boolean {
  return receipt.vault_status === 'accepted';
}

/** One file's line: where it landed, or why it didn't. */
export function receiptLine(receipt: UploadReceipt): string {
  if (receiptLanded(receipt)) {
    return receipt.landed_in ? landedInLine(receipt.landed_in) : 'In your Corpus';
  }
  return RECEIPT_NOT_LANDED[receipt.vault_status] ?? RECEIPT_NOT_LANDED_FALLBACK;
}

/** "A folder · 20 Nov" or "Files you chose · 20 Nov". */
export function batchHeading(kind: 'folder' | 'files', day: string): string {
  return `${kind === 'folder' ? 'A folder' : 'Files you chose'} · ${day}`;
}

/** "212 landed", "3 landed · 1 didn't". */
export function batchCountsLine(landed: number, notLanded: number): string {
  const head = `${String(landed)} landed`;
  return notLanded > 0 ? `${head} · ${String(notLanded)} didn't` : head;
}

/** The documents Creek would not name, counted and never named. */
export function withheldLine(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? '1 more is above the privacy level shared here, so it is not named.'
    : `${String(count)} more are above the privacy level shared here, so they are not named.`;
}

/** The whole-corpus section (#3796): every file sent, and each stage over all of them. */
export const CORPUS_TOTALS_HEADING = 'Everything you sent in';
export const CORPUS_TOTALS_NOTHING_SENT = "You haven't sent anything in to your Corpus yet.";
export const CORPUS_TOTALS_NONE_WORKED = "Your Corpus hasn't worked through any of them yet.";

/**
 * The number of passages a managed vault is built to hold: ADR 0011's
 * 50,000-fragment envelope (owner decision 2026-11-30). A design figure, not a
 * limit anything enforces, so it is always said as "about".
 */
export const CORPUS_DESIGN_CEILING_PASSAGES = 50_000;

/** "12,886 of about 50,000 passages": the whole Corpus beside what it is built for (#3890). */
export function passagesOfCeilingLine(passages: number): string {
  return `${grouped(passages)} of about ${grouped(CORPUS_DESIGN_CEILING_PASSAGES)} passages`;
}

/** "1,180 of 1,240 files": a count beside the count it is out of, and nothing derived from them. */
export function filesOfLine(count: number, outOf: number): string {
  return `${grouped(count)} of ${grouped(outOf)} ${outOf === 1 ? 'file' : 'files'}`;
}

/** "1,240 of 1,243 files landed", over every document the account sent, each counted once. */
export function sentLandedLine(landed: number, total: number): string {
  return `${filesOfLine(landed, total)} landed`;
}

/**
 * The files that did not land, each kind counted in its own words, or null when
 * every file landed. Turned away is a refusal of the file's type, not a
 * failure; unconfirmed is a file that may or may not be held.
 */
export function sentNotLandedLine(
  summary: Pick<SentSummary, 'turnedAway' | 'notLanded' | 'unconfirmed'>,
): string | null {
  const parts: string[] = [];
  if (summary.turnedAway > 0) {
    const whose = summary.turnedAway === 1 ? 'its' : 'their';
    parts.push(`${grouped(summary.turnedAway)} turned away for ${whose} file type`);
  }
  if (summary.notLanded > 0) parts.push(`${grouped(summary.notLanded)} didn't land`);
  if (summary.unconfirmed > 0) parts.push(`${grouped(summary.unconfirmed)} couldn't be confirmed`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** What a stage left behind, in the words a single file's stage uses, or null for nothing. */
export function stageLeftLine(partial: number, failed: number): string | null {
  const parts: string[] = [];
  if (partial > 0) parts.push(`${grouped(partial)} ${DOCUMENT_OUTCOME_MARKS.partial} done`);
  if (failed > 0) parts.push(`${grouped(failed)} ${DOCUMENT_OUTCOME_MARKS.failed}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}
