/**
 * The praxis pages that go with one journal entry (#4210), read from the
 * writer's Corpus as they stand now.
 *
 * A reflection names a few of them in its answer, without the id that opens
 * them, and that answer is gone when the entry is closed. The server remembers
 * that there were some, so this asks for them when an entry is opened again and
 * after each pass that showed any.
 *
 * A Corpus can take a while to wake, so a read that brings nothing is made
 * again on its own, with a growing wait, a fixed number of times. After the
 * last one ``reach`` is ``stopped`` and the panel says they did not load.
 */
import { useCallback, useEffect, useState } from 'react';

import { vault, type VaultPraxisPage } from '@/api';

/** The waits between reads; when they run out, the pages did not load. */
export const ENTRY_PRAXIS_RETRY_DELAYS_MS: readonly number[] = [
  5_000, 10_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000,
];

/** Whether the pages have come, are still being asked for, or did not come. */
export type EntryPraxisReach = 'ready' | 'loading' | 'stopped';

export interface EntryPraxis {
  pages: VaultPraxisPage[];
  reach: EntryPraxisReach;
}

export const NO_ENTRY_PRAXIS: EntryPraxis = { pages: [], reach: 'ready' };

/** Which entry to read pages for; ``turn`` moves on each ask, so a later pass reads again. */
interface Ask {
  entryId: number;
  turn: number;
}

interface Read extends EntryPraxis {
  entryId: number;
}

/** What to show after a read; pages already on the screen stay while newer ones are asked for. */
function settled(
  entryId: number,
  reach: EntryPraxisReach,
  pages: VaultPraxisPage[] | null,
): (_prev: Read | null) => Read {
  return (prev) => ({
    entryId,
    reach,
    pages: pages ?? (prev?.entryId === entryId ? prev.pages : []),
  });
}

/** A refusal that another read would only repeat, such as an entry that was deleted. */
function isFinal(error: unknown): boolean {
  const status = error instanceof Error && 'status' in error ? Number(error.status) : 0;
  return status >= 400 && status < 500;
}

/** The pages a read brought, or ``null`` when the Corpus could not be read this time. */
async function readOnce(entryId: number): Promise<VaultPraxisPage[] | null> {
  try {
    const answer = await vault.praxis({ entryId });
    return answer.vault_unreachable ? null : answer.pages;
  } catch (error) {
    if (isFinal(error)) return [];
    return null;
  }
}

/** Read until the pages come or the waits run out; the returned call ends it. */
function readUntilTheyCome(
  entryId: number,
  settle: (_reach: EntryPraxisReach, _pages: VaultPraxisPage[] | null) => void,
): () => void {
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (made: number): Promise<void> => {
    const pages = await readOnce(entryId);
    if (ended) return;
    if (pages !== null) {
      settle('ready', pages);
      return;
    }
    const delay = ENTRY_PRAXIS_RETRY_DELAYS_MS[made];
    settle(delay === undefined ? 'stopped' : 'loading', null);
    if (delay !== undefined) timer = setTimeout(() => void attempt(made + 1), delay);
  };
  settle('loading', null);
  void attempt(0);
  return () => {
    ended = true;
    clearTimeout(timer);
  };
}

/** The pages for the entry on the screen, and the call that says it has some to read. */
export function useEntryPraxis(routeEntryId: number | null): {
  entryPraxis: EntryPraxis;
  askForPraxis: (_entryId: number) => void;
} {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [read, setRead] = useState<Read | null>(null);
  const askForPraxis = useCallback((entryId: number) => {
    setAsk((prev) => ({ entryId, turn: (prev?.turn ?? 0) + 1 }));
  }, []);

  const shown = ask !== null && (routeEntryId === null || ask.entryId === routeEntryId);
  const entryId = shown ? ask.entryId : null;
  const turn = ask?.turn ?? 0;
  useEffect(() => {
    if (entryId === null) return undefined;
    return readUntilTheyCome(entryId, (reach, pages) => setRead(settled(entryId, reach, pages)));
  }, [entryId, turn]);

  const current = read !== null && read.entryId === entryId;
  return { entryPraxis: current ? read : NO_ENTRY_PRAXIS, askForPraxis };
}
