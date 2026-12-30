/**
 * Holds loose files back, when the person asks for it, so each can be given a
 * privacy level of its own before anything is sent.
 *
 * Off by default: files chosen one by one still go over as soon as they are
 * chosen, all at the level picked on the screen. A chosen folder is always
 * reviewed, so its files carry the same choice in that review instead.
 *
 * Only handles are held, in this hook's component state, exactly as a folder
 * under review is. Leaving the screen drops them, and nothing was sent.
 */
import { useCallback, useState } from 'react';

import type { PickedDocument } from './pickSeedDocuments';

import type { JournalClassification } from '@/api';

/** What the screen reads and drives for files waiting on a level. */
export interface SeedFileReviewController {
  /** Whether chosen files wait for a level of their own. */
  perFile: boolean;
  setPerFile: (_perFile: boolean) => void;
  /** The files waiting, in the order they were chosen, or null when none are. */
  waiting: readonly PickedDocument[] | null;
  /** Mark one waiting file, by its place in the list, with its own level. */
  setLevel: (_index: number, _level: JournalClassification) => void;
  /** Send the waiting files, each at its own level or the one for everything. */
  start: () => Promise<void>;
  /** Forget the waiting files; nothing is sent. */
  dismiss: () => void;
}

/** The controller, and the way chosen files enter it. */
interface SeedFileReview {
  controller: SeedFileReviewController;
  /** Take chosen files: hold them while `perFile` is on, else send them now. */
  take: (_documents: readonly PickedDocument[]) => Promise<void>;
}

/** The waiting files with one of them marked at `tier`. */
function withLevel(
  waiting: readonly PickedDocument[] | null,
  index: number,
  tier: JournalClassification,
): readonly PickedDocument[] | null {
  if (waiting === null) return null;
  return waiting.map((document, at) => (at === index ? { ...document, tier } : document));
}

/** The loose-file review, sending through `send`. */
export function useSeedFileReview(
  send: (_documents: readonly PickedDocument[]) => Promise<void>,
): SeedFileReview {
  const [perFile, setPerFile] = useState(false);
  const [waiting, setWaiting] = useState<readonly PickedDocument[] | null>(null);

  const take = useCallback(
    async (documents: readonly PickedDocument[]) => {
      if (perFile) setWaiting(documents);
      else await send(documents);
    },
    [perFile, send],
  );

  const setLevel = useCallback((index: number, tier: JournalClassification) => {
    setWaiting((current) => withLevel(current, index, tier));
  }, []);

  const start = useCallback(async () => {
    if (waiting === null) return;
    setWaiting(null);
    await send(waiting);
  }, [waiting, send]);

  const dismiss = useCallback(() => setWaiting(null), []);

  return { controller: { perFile, setPerFile, waiting, setLevel, start, dismiss }, take };
}
