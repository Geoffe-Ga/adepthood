/**
 * The read behind "Who has read your Corpus" (#3886): fetch a page, and check
 * the chain against the head this device remembers.
 *
 * Kept apart from the component so the whole decision -- which head to send,
 * when to start from the beginning, what to remember, when to warn -- is one
 * function a test can feed a rewritten history to.
 */
import { checkChain, GENESIS_HASH, type ChainCheck, type ChainHead } from './accessChain';

import { vault, type AccessLog, type AccessLogRow } from '@/api';
import {
  loadAccessLogHead,
  saveAccessLogHead,
  type StoredAccessLogHead,
} from '@/storage/accessLogHeadStorage';

/** How many reads one page of the list shows. */
export const READERS_PAGE_SIZE = 20;

const GENESIS: ChainHead = { seq: 0, hash: GENESIS_HASH };

/** What one view of the list found. */
export type ReadersView =
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'loaded';
      readonly rows: readonly AccessLogRow[];
      readonly nextBefore: number | null;
      readonly vaultRecordChanged: boolean;
      /** Present when history this device was already shown has changed. */
      readonly changedDetails: string | null;
    };

/** The content-free block a writer copies for support when history changed. */
export function changedDetails(
  remembered: ChainHead,
  check: ChainCheck,
  reason: string,
  checkedAt: Date,
): string {
  const first = check.tail[0];
  return [
    'Who has read your Corpus: record changed',
    `reason: ${reason}`,
    `remembered: seq ${remembered.seq} hash ${remembered.hash}`,
    `answered for: seq ${check.since}`,
    `head row: ${check.link === null ? 'missing' : `seq ${check.link.seq} prev ${check.link.prev}`}`,
    `first new row: ${first === undefined ? 'none' : `seq ${first.seq} prev ${first.prev}`}`,
    `checked: ${checkedAt.toISOString()}`,
  ].join('\n');
}

/** The answer's check, asked again from the beginning when it was asked from another vault's head. */
async function checkFor(answer: AccessLog, askedFrom: number): Promise<ChainCheck | null> {
  if (askedFrom === 0) return answer.check;
  const fresh = await vault.accessLog({ limit: 1, since: 0 });
  return fresh.check;
}

/**
 * Read the first page and check the chain; remember the new head only when it checks.
 *
 * A changed history keeps the old head, so the notice stays until support has
 * looked, rather than quietly adopting the new history on the next view.
 */
export async function readCorpusReaders(now: () => Date = () => new Date()): Promise<ReadersView> {
  const stored = await loadAccessLogHead();
  const answer = await vault.accessLog({ limit: READERS_PAGE_SIZE, since: stored?.seq ?? 0 });
  if (answer.status !== 'ok' || answer.vault === null) return { kind: 'unavailable' };
  return {
    kind: 'loaded',
    rows: answer.rows,
    nextBefore: answer.next_before,
    vaultRecordChanged: answer.chain_broken_at !== null,
    changedDetails: await verify(answer, answer.vault, stored, now),
  };
}

/** Check the chain from the remembered head; remember the new head, or describe the change. */
async function verify(
  answer: AccessLog,
  vaultId: string,
  stored: StoredAccessLogHead | null,
  now: () => Date,
): Promise<string | null> {
  const sameVault = stored !== null && stored.vault === vaultId;
  const remembered = sameVault ? { seq: stored.seq, hash: stored.hash } : GENESIS;
  const check = sameVault ? answer.check : await checkFor(answer, stored?.seq ?? 0);
  if (check === null) return null;
  const verdict = checkChain(remembered, check);
  if (verdict.kind === 'changed') return changedDetails(remembered, check, verdict.reason, now());
  await saveAccessLogHead(vaultId, verdict.head);
  return null;
}

/** One older page of the list. */
export async function readOlderCorpusReaders(
  before: number,
): Promise<{ rows: readonly AccessLogRow[]; nextBefore: number | null }> {
  const answer = await vault.accessLog({ limit: READERS_PAGE_SIZE, before });
  return { rows: answer.rows, nextBefore: answer.next_before };
}
