/**
 * The pure half of the "Your vault" dashboard (#3776): grouping receipts into
 * the imports they came in, picking the pass of each stage worth showing,
 * deciding whether the screen should keep re-reading, and naming the folder a
 * Seed row may honestly say it landed in.
 */
import type { PassState, PassSummary } from './vaultDashboardCopy';
import { PRAXIS_STAGE, receiptLanded } from './vaultDashboardCopy';

import type {
  StageRun,
  UploadReceipt,
  VaultFolder,
  VaultPipeline,
  VaultPipelineStage,
} from '@/api';
import { dayKeyInTZ } from '@/utils/dateUtils';

type VaultJob = NonNullable<VaultPipeline['vault']>['jobs'][number];

/** One import as the dashboard lists it: a folder's batch, or a day's single files. */
export interface ReceiptGroup {
  key: string;
  kind: 'folder' | 'files';
  /** "20 Nov", in the device's own time zone. */
  day: string;
  receipts: UploadReceipt[];
  landed: number;
  notLanded: number;
}

/** "20 Nov" for an instant, in ``timeZone``. */
export function shortDay(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }).format(
    new Date(instant),
  );
}

/** One calendar day, in milliseconds: the step between two UTC midnights. */
const DAY_MS = 86_400_000;

/** A ``YYYY-MM-DD`` day key as the UTC midnight that begins it. */
function dayStart(dayKey: string): number {
  return Date.parse(`${dayKey}T00:00:00Z`);
}

/**
 * How many calendar days before ``now`` a pass ran, both read in
 * ``timeZone``: 0 today, 1 yesterday, though fewer than 24 hours may have
 * passed. Negative when the clock puts the pass ahead of now.
 */
export function passDaysAgo(instant: string, now: Date, timeZone: string): number {
  return Math.round(
    (dayStart(dayKeyInTZ(now, timeZone)) - dayStart(dayKeyInTZ(instant, timeZone))) / DAY_MS,
  );
}

/**
 * Receipts grouped the way they came in, newest group first: every document of
 * one folder import together (its opaque ``batch``), and single files gathered
 * by the day they arrived. The receipts keep the server's newest-first order.
 */
export function groupReceipts(
  receipts: readonly UploadReceipt[],
  timeZone: string,
): ReceiptGroup[] {
  const groups = new Map<string, ReceiptGroup>();
  for (const receipt of receipts) {
    const kind = receipt.batch === null ? 'files' : 'folder';
    const key =
      receipt.batch === null
        ? `files:${dayKeyInTZ(receipt.landed_at, timeZone)}`
        : `folder:${receipt.batch}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        key,
        kind,
        day: shortDay(receipt.landed_at, timeZone),
        receipts: [],
        landed: 0,
        notLanded: 0,
      };
      groups.set(key, group);
    }
    group.receipts.push(receipt);
    if (receiptLanded(receipt)) group.landed += 1;
    else group.notLanded += 1;
  }
  return [...groups.values()];
}

/** The order Creek runs its stages in; a stage this app does not know goes last. */
const STAGE_ORDER: readonly string[] = ['classify', 'voice', 'embeddings', 'eddies', 'threads'];

/**
 * The voice pass (#3816) runs only on a vault offering Creek's model-judged
 * one, and Creek's pipeline status lists no voice job. Its row is shown only
 * once a voice pass is recorded, so a vault without it has no Voice line, and
 * a vault that has stopped offering it has its recorded line hidden
 * (:func:`stageRunsShown`).
 */
const VOICE_STAGE = 'voice';

/**
 * The stage runs the dashboard shows: all of them, less any voice pass while
 * the vault, as this read heard it, does not offer voice (``voice_offered``
 * false). A vault that could not be heard (null) keeps what was recorded.
 */
export function stageRunsShown(
  answer: Pick<VaultPipeline, 'stage_runs' | 'voice_offered'>,
): StageRun[] {
  if (answer.voice_offered !== false) return [...answer.stage_runs];
  return answer.stage_runs.filter((run) => run.stage !== VOICE_STAGE);
}

/**
 * A stage older servers recorded that is no longer one: it scored pairs by
 * rule and wrote nothing. A row for it is never shown.
 */
const RETIRED_STAGES: ReadonlySet<string> = new Set(['temporal']);
/** Job methods that are not a model's judgment. A job for one is never shown. */
const RETIRED_JOB_METHODS: ReadonlySet<string> = new Set(['rules', 'temporal']);
/** The published reason a pass failed because no model could run it. */
const NO_MODEL_CODE = 'inference_unavailable';
/**
 * The stages that spend no key of the owner's: the three that link by meaning
 * (#3813). One no model could run is something the Corpus cannot do yet, not a
 * wait for AI. The voice pass is not one of them: it spends the owner's key as
 * classification does (#3816; ADR 0009, amendment 2026-12-22), so one no model
 * could run waits for that key.
 */
const KEYLESS_STAGES: ReadonlySet<string> = new Set(['embeddings', 'eddies', 'threads']);
/** The clustering stages, which read what Linked by meaning makes. */
const EMBEDDING_READERS: ReadonlySet<string> = new Set(['eddies', 'threads']);
/** A clustering row's states that stand as they are whatever Linked by meaning says. */
const HELD_ON_THEIR_OWN: ReadonlySet<PassState> = new Set<PassState>([
  'done',
  'running',
  'cannotYet',
]);

const RUN_STATES: Readonly<Record<string, PassState>> = {
  completed: 'done',
  incomplete: 'partly',
  queued: 'running',
  attempted: 'running',
  failed: 'unfinished',
  deferred: 'deferred',
};

/** The pass states "Try to fix now" is offered for: anything short of done or going. */
const NEEDS_FIXING: ReadonlySet<PassState> = new Set<PassState>([
  'partly',
  'unfinished',
  'waitingForAi',
  'unconfirmed',
  'deferred',
]);

const RUNNING_OUTCOMES: ReadonlySet<string> = new Set(['queued', 'attempted']);
const RUNNING_JOB_STATES: ReadonlySet<VaultJob['state']> = new Set(['queued', 'running']);

/** The pass stage a vault job is doing: classification, or the linker it names. */
function jobStage(job: VaultJob): string {
  return job.kind === 'classification' ? 'classify' : job.method;
}

/** Where a recorded pass stands: a failure for want of a model is its own state. */
function runState(run: StageRun): PassState {
  if (run.outcome === 'failed' && run.failure_code === NO_MODEL_CODE) {
    return KEYLESS_STAGES.has(run.stage) ? 'cannotYet' : 'waitingForAi';
  }
  return RUN_STATES[run.outcome] ?? 'unconfirmed';
}

/**
 * The rows with eddies and threads held behind a Linked by meaning the Corpus
 * cannot do yet (#3813): short of done, they wait on it, not on the owner, and
 * say so rather than "may have finished" or "didn't finish".
 */
function heldBehindLinks(rows: PassSummary[]): PassSummary[] {
  const links = rows.find((row) => row.stage === 'embeddings');
  if (links?.state !== 'cannotYet') return rows;
  return rows.map((row) =>
    EMBEDDING_READERS.has(row.stage) && !HELD_ON_THEIR_OWN.has(row.state)
      ? { ...row, state: 'waitingOnLinks' }
      : row,
  );
}

function stageRank(stage: string): number {
  const at = STAGE_ORDER.indexOf(stage);
  return at === -1 ? STAGE_ORDER.length : at;
}

/**
 * The newest pass of each stage, in the order Creek runs them. ``runs`` arrive
 * newest first, so the first of each stage is the one shown. A stage the vault
 * itself reports a job going for reads as running whatever its last pass said.
 */
export function passSummary(runs: readonly StageRun[], jobs: readonly VaultJob[]): PassSummary[] {
  const passes = new Map<string, PassSummary>();
  for (const run of runs) {
    if (passes.has(run.stage) || RETIRED_STAGES.has(run.stage)) continue;
    passes.set(run.stage, {
      stage: run.stage,
      state: runState(run),
      emitted: run.emitted,
      failureCode: run.failure_code,
    });
  }
  for (const job of jobs) {
    if (!RUNNING_JOB_STATES.has(job.state) || RETIRED_JOB_METHODS.has(job.method)) continue;
    const stage = jobStage(job);
    const known = passes.get(stage);
    passes.set(stage, {
      stage,
      state: 'running',
      emitted: known?.emitted ?? 0,
      failureCode: null,
    });
  }
  return [...passes.values()].sort((a, b) => stageRank(a.stage) - stageRank(b.stage));
}

/** The ladder's own stages, in order: the rows the stage table always has once a pass ran. */
const LADDER_STAGES: readonly VaultPipelineStage[] = [
  'classify',
  'voice',
  'embeddings',
  'eddies',
  'threads',
];

/** Whether ``stage`` is a rung of the ladder, and so one a row's button may launch. */
export function isLadderStage(stage: string): stage is VaultPipelineStage {
  return (LADDER_STAGES as readonly string[]).includes(stage);
}

/**
 * What the newest classification read for praxis (#3814), as the row that
 * follows Classified -- or null when that pass kept no count. ``runs`` arrive
 * newest first. A pass keeps a count only when the model gave it; one still
 * going, or one whose count may have come from keywords, keeps none, and an
 * older pass's count is never shown in its place.
 */
export function praxisPass(runs: readonly StageRun[]): PassSummary | null {
  const newest = runs.find((run) => run.stage === 'classify');
  if (newest === undefined || newest.praxis_marked === null) return null;
  return { stage: PRAXIS_STAGE, state: 'done', emitted: newest.praxis_marked, failureCode: null };
}

/**
 * The stage table's rows: every stage of the ladder in order, a stage no pass
 * is recorded for standing as ``unrun``, then any stage this app has no name
 * for. ``praxis``, when there is one, follows Classified. Voice is the one rung
 * with no ``unrun`` row: it is a row only once a voice pass is recorded
 * (#3816). Empty while no pass is recorded at all -- the screen says that in a
 * sentence rather than as rows of nothing.
 */
export function passTableRows(
  passes: readonly PassSummary[],
  praxis: PassSummary | null = null,
): PassSummary[] {
  if (passes.length === 0) return [];
  const recorded = new Map(passes.map((pass) => [pass.stage, pass]));
  const ladder = LADDER_STAGES.flatMap((stage): PassSummary[] => {
    if (stage === VOICE_STAGE && !recorded.has(stage)) return [];
    const row = recorded.get(stage) ?? { stage, state: 'unrun', emitted: 0, failureCode: null };
    return stage === 'classify' && praxis !== null ? [row, praxis] : [row];
  });
  return heldBehindLinks([...ladder, ...passes.filter((pass) => !isLadderStage(pass.stage))]);
}

/**
 * Whether anything is still going: a pass adepthood started that has not
 * answered, or a job the vault reports queued or running. The dashboard
 * re-reads while this holds, and once more after it stops.
 */
export function isPipelineBusy(answer: VaultPipeline | null): boolean {
  if (answer === null) return false;
  if (answer.stage_runs.some((run) => RUNNING_OUTCOMES.has(run.outcome))) return true;
  return (answer.vault?.jobs ?? []).some((job) => RUNNING_JOB_STATES.has(job.state));
}

type StageTotals = NonNullable<NonNullable<VaultPipeline['vault']>['stage_totals']>;

/** Whether any stage's newest pass is partly done, unfinished, unconfirmed or waiting. */
export function passesNeedFixing(passes: readonly PassSummary[]): boolean {
  return passes.some((pass) => NEEDS_FIXING.has(pass.state));
}

/** Whether Creek's whole-corpus counts leave any file partly done or not finished. */
export function stageTotalsNeedFixing(totals: StageTotals | null | undefined): boolean {
  return (totals?.stages ?? []).some((row) => row.partial > 0 || row.failed > 0);
}

/**
 * Whether to offer "Try to fix now": something is short of done -- a pass, or
 * a stage over the whole corpus -- nothing is going (the page is already
 * following that one), and a vault is connected to go over it.
 */
export function canTryToFix(answer: VaultPipeline): boolean {
  if (answer.vault_status === 'not_connected' || isPipelineBusy(answer)) return false;
  const passes = passTableRows(passSummary(stageRunsShown(answer), answer.vault?.jobs ?? []));
  return passesNeedFixing(passes) || stageTotalsNeedFixing(answer.vault?.stage_totals);
}

/**
 * The name a receipt keeps for a Seed row: the file's own, never the folder
 * path the row is named by within a folder import.
 */
export function receiptFilenameOf(rowName: string): string {
  return rowName.slice(rowName.lastIndexOf('/') + 1);
}

/**
 * The folder a Seed row's file landed in, or null when it cannot honestly be said.
 *
 * A row is named by its file, or by its path within a folder import; a receipt
 * keeps only the file's own name (never the folder's), so the last part of the
 * row's name is what matches. Only a receipt the vault took, and whose folder
 * Creek reported, counts -- and if two such receipts of one name sit in
 * different folders, the row could be either, so it claims neither.
 */
export function landedFolderFor(
  receipts: readonly UploadReceipt[],
  rowName: string,
): string | null {
  const filename = receiptFilenameOf(rowName);
  const folders = new Set<string>();
  for (const receipt of receipts) {
    if (receipt.filename !== filename || !receiptLanded(receipt)) continue;
    if (receipt.landed_in !== null) folders.add(receipt.landed_in);
  }
  return folders.size === 1 ? ([...folders][0] ?? null) : null;
}

/**
 * One top-level area of the vault (Fragments, Threads, Praxis, …), as "Your
 * vault's shape" shows it: a header that is the area's own folder, and the
 * folders inside it.
 */
export interface VaultArea {
  /** The top-level folder's path, e.g. ``04-Praxis``. */
  path: string;
  /** The area's own folder, when Creek lists it. A container is only ever this. */
  header: VaultFolder | null;
  /** The folders inside, in Creek's order -- never one indexed at the area itself. */
  children: VaultFolder[];
  /** How many folders inside keep their notes at the area's level instead. */
  indexedCount: number;
  /** The area's notes: its own folder's and every folder inside it. */
  total: number;
  /** What fills the area: its own writer, or the one writer its folders share. */
  writer: string | null;
  /** Whether anything in the area has a writer at all. */
  hasWriter: boolean;
}

const INDEXED_AT_PARENT = 'indexed_at_parent';

function topLevel(path: string): string {
  return path.split('/')[0] ?? path;
}

/** The one writer ``folders`` share, or null when they have none or several. */
function sharedWriter(folders: readonly VaultFolder[]): string | null {
  const writers = new Set(folders.map((folder) => folder.writer).filter((w) => w !== null));
  return writers.size === 1 ? ([...writers][0] ?? null) : null;
}

/** Fold one folder into the area it belongs to. */
function addToArea(area: VaultArea, folder: VaultFolder): void {
  area.total += folder.count;
  if (folder.writer !== null) area.hasWriter = true;
  if (folder.path === area.path) area.header = folder;
  else if (folder.writer_reason === INDEXED_AT_PARENT) area.indexedCount += 1;
  else area.children.push(folder);
}

/**
 * Creek's folder listing grouped into its top-level areas, in Creek's order.
 * The answer to "which parts of my vault are still empty, and why" is per
 * area, so the dashboard leads with these and keeps each area's folders folded.
 */
export function groupFolderAreas(folders: readonly VaultFolder[]): VaultArea[] {
  const areas = new Map<string, VaultArea>();
  for (const folder of folders) {
    const path = topLevel(folder.path);
    let area = areas.get(path);
    if (area === undefined) {
      area = {
        path,
        header: null,
        children: [],
        indexedCount: 0,
        total: 0,
        writer: null,
        hasWriter: false,
      };
      areas.set(path, area);
    }
    addToArea(area, folder);
  }
  for (const area of areas.values()) {
    area.writer = area.header?.writer ?? sharedWriter(area.children);
  }
  return [...areas.values()];
}

/** Every file the account sent, over all its receipts, by how it settled (#3796). */
export interface SentSummary {
  /** Every receipt there is: one per file sent, landed or not. */
  total: number;
  /** Files the Corpus took. */
  landed: number;
  /** Files refused for their type before anything was written; not a failure. */
  turnedAway: number;
  /** Files that were not sent on, or settled in a way this app has no name for. */
  notLanded: number;
  /** Files sent whose answer never came back, so they may or may not be held. */
  unconfirmed: number;
}

const SENT_LANDED = 'accepted';
const SENT_TURNED_AWAY = 'unsupported_source';
const SENT_UNCONFIRMED = 'degraded';

/**
 * ``totals.sent`` sorted into what the dashboard says about it. The server maps
 * each receipt outcome to a count; an outcome this app does not know still
 * counts toward the total, as a file that did not land, so the sum is always
 * every file sent.
 */
export function sentSummary(sent: Readonly<Record<string, number>>): SentSummary {
  const total = Object.values(sent).reduce((sum, count) => sum + count, 0);
  const landed = sent[SENT_LANDED] ?? 0;
  const turnedAway = sent[SENT_TURNED_AWAY] ?? 0;
  const unconfirmed = sent[SENT_UNCONFIRMED] ?? 0;
  return {
    total,
    landed,
    turnedAway,
    notLanded: total - landed - turnedAway - unconfirmed,
    unconfirmed,
  };
}

/** Whether a stage has covered every file there is; a corpus of none finishes nothing. */
export function stageFinished(covered: number, documents: number): boolean {
  return documents > 0 && covered === documents;
}

/** The fragments shelf and everything under it, whatever number the vault gives it. */
const FRAGMENTS_SHELF = /^\d+-Fragments(?:\/|$)/u;

/**
 * How many passages the whole Corpus holds (#3890). Creek counts each note
 * once, toward the deepest scaffolded folder that holds it, so the counts of
 * the fragments shelf and its folders add up to every passage, every tier
 * included.
 */
export function corpusPassageCount(folders: readonly VaultFolder[]): number {
  return folders
    .filter((entry) => FRAGMENTS_SHELF.test(entry.path))
    .reduce((total, entry) => total + entry.count, 0);
}
