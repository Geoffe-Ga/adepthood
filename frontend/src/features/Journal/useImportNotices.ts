/**
 * ``useImportNotices`` (#3878) -- the notices finished upload runs left in
 * Prompts, and the one-tap way to set one aside.
 *
 * The server leaves one notice when a run ends, whether or not the app was
 * open, so a writer who closed the app after uploading learns here that their
 * Corpus has worked through what they sent. Read on mount and again whenever
 * ``refreshKey`` moves (Prompts regaining focus), so a notice that arrived in
 * the meantime appears. One tap sets aside every notice shown, and only those. A failed read is silence, never an error: nothing here
 * asks anything of the writer.
 */
import { useCallback, useEffect, useState } from 'react';

import { corpus, type BulkImportNotice } from '@/api';

/** The waiting notices and the way to set them aside. */
export interface ImportNoticesState {
  notices: BulkImportNotice[];
  dismiss: () => void;
}

/**
 * The newest ``finished_at`` among the notices shown: the instant up to which
 * they are set aside, so a notice left after the list was read stays waiting.
 * ISO-8601 instants in UTC compare in time order once parsed.
 */
export function shownThrough(notices: readonly BulkImportNotice[]): string | null {
  let newest: BulkImportNotice | null = null;
  for (const notice of notices) {
    if (newest === null || Date.parse(notice.finished_at) > Date.parse(newest.finished_at)) {
      newest = notice;
    }
  }
  return newest === null ? null : newest.finished_at;
}

/**
 * A dismissal that did not land: the notice is gone from this screen either
 * way, and the next read brings it back, which is the honest outcome.
 */
function keepForTheNextRead(): void {}

/** The waiting import notices, re-read whenever ``refreshKey`` moves. */
export function useImportNotices(refreshKey = 0): ImportNoticesState {
  const [notices, setNotices] = useState<BulkImportNotice[]>([]);

  useEffect(() => {
    let active = true;
    corpus
      .importNotices()
      .then((read) => {
        if (active) setNotices(read);
      })
      .catch(() => {
        // Unreadable notices change nothing on screen; the next focus asks again.
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  const dismiss = useCallback(() => {
    const through = shownThrough(notices);
    setNotices([]);
    if (through !== null) corpus.dismissImportNotices(through).catch(keepForTheNextRead);
  }, [notices]);

  return { notices, dismiss };
}
