/**
 * The words of Your Corpus's Praxis pages (#3908).
 *
 * Every closed vocabulary ``GET /vault/praxis`` answers with -- a page's
 * cadence, type and lifecycle -- is worded here, and a page a keyword table
 * made says so in the same words wherever it appears. Copy follows epic
 * #3802's rule: it says "your Corpus".
 */
import type { VaultPraxisPage } from '@/api';

type Cadence = VaultPraxisPage['cadence'];
type Kind = VaultPraxisPage['praxis_type'];
type Lifecycle = VaultPraxisPage['status'];

export const VAULT_PRAXIS_HEADING = 'Praxis in your Corpus';

/** What a page made by keyword matching is labelled, on the list and when opened. */
export const PRAXIS_KEYWORD_LABEL = 'Found by keyword matching, not by the model';

export const PRAXIS_NONE_YET =
  'No praxis pages yet. They fill as practices surface in your writing.';

/** Under the heading until the list comes; the page keeps asking for it. */
export const PRAXIS_STILL_LOADING = 'Still loading your praxis pages.';

/** Where the pages that go with an entry never came; opening the entry again asks again. */
export const PRAXIS_DID_NOT_LOAD = "Your praxis pages didn't load this time.";

/** The heading over a page's sources. */
export const PRAXIS_DRAWN_FROM = 'Drawn from';

/** A page the Corpus would not serve here: not available, which is not the same as gone. */
export const PRAXIS_NOT_AVAILABLE =
  "This page isn't available to open here. Your Corpus keeps what it shares here within what you've allowed.";

/** A page read that failed for any other reason. */
export const PRAXIS_READ_FAILURE = "This page didn't load just now. Try again in a moment.";

export const PRAXIS_PAGE_EYEBROW = 'Praxis';

const KIND_LABELS: Record<Kind, string> = {
  commitment: 'Commitment',
  framework: 'Framework',
  habit: 'Habit',
  insight: 'Insight',
  practice: 'Practice',
};

/** A page starts as ``proposed``, which tells a reader nothing, so it is not said (#4210). */
const LIFECYCLE_LABELS: Record<Lifecycle, string | null> = {
  active: 'Active',
  integrated: 'Integrated',
  proposed: null,
  released: 'Set down',
};

const CADENCE_LABELS: Record<Cadence, string> = {
  Daily: 'Daily',
  Seasonal: 'Seasonal',
  Situational: 'Situational',
};

export function praxisKindLabel(kind: Kind): string {
  return KIND_LABELS[kind];
}

export function praxisCadenceLabel(cadence: Cadence): string {
  return CADENCE_LABELS[cadence];
}

/** "Insight · Active": what kind of practice a page is, and where it sits once it has moved. */
export function praxisMetaLine(page: Pick<VaultPraxisPage, 'praxis_type' | 'status'>): string {
  const lifecycle = LIFECYCLE_LABELS[page.status];
  const kind = KIND_LABELS[page.praxis_type];
  return lifecycle === null ? kind : `${kind} · ${lifecycle}`;
}

function pagesWord(count: number): string {
  return `${String(count)} ${count === 1 ? 'page' : 'pages'}`;
}

/**
 * The list's one summary line: how many pages, and how many a keyword table
 * made. Nothing keyword-made is counted as the model's.
 */
export function praxisSummaryLine(total: number, keywordMade: number): string {
  if (total === 0) return PRAXIS_NONE_YET;
  if (keywordMade === 0) return pagesWord(total);
  const which = keywordMade === total ? 'all' : String(keywordMade);
  return `${pagesWord(total)} · ${which} found by keyword matching, not by the model`;
}
