/** Paged prompt history, bound to the account and the visit that requested it. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import type { prompts, PromptDetail, PromptListResponse } from '@/api';
import { formatApiError } from '@/api/errorMessages';
import { useAuth } from '@/context/AuthContext';
import { useAccountScope } from '@/storage/useActiveUser';
import { parseUserId } from '@/storage/userScope';
import { decodeJwtPayload } from '@/utils/token';

/** Rows per request; the route caps limit at 200. */
export const PROMPT_HISTORY_PAGE_SIZE = 20;

export interface PromptHistoryState {
  items: PromptDetail[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
}

type HistoryPage = Omit<PromptHistoryState, 'loadMore'> & { epoch: number };

function emptyPage(epoch: number): HistoryPage {
  return { epoch, items: [], loading: false, error: null, hasMore: false };
}

/** Namespace adoption precedes Auth's token commit: wait for the matching credential. */
function useHistoryAccount() {
  const { token } = useAuth();
  const scope = useAccountScope();
  const credentialOwner = token ? parseUserId(decodeJwtPayload(token)?.sub) : null;
  return useMemo(
    () => ({
      ...scope,
      token,
      authenticated: scope.owner !== null && credentialOwner === scope.owner,
    }),
    [scope, token, credentialOwner],
  );
}

type HistoryAccount = ReturnType<typeof useHistoryAccount>;
type SetPage = Dispatch<SetStateAction<HistoryPage>>;

/** ``rows`` and then every ``earlier`` card older than all of them (one card a week, newest first). */
function withEarlier(rows: PromptDetail[], earlier: PromptDetail[]): PromptDetail[] {
  const oldest = rows.at(-1)?.week_number ?? Number.POSITIVE_INFINITY;
  return [...rows, ...earlier.filter((item) => item.week_number < oldest)];
}

function requestHistory(
  fetchHistory: typeof prompts.history,
  account: HistoryAccount,
  limit: number,
  offset: number,
): Promise<PromptListResponse> {
  return fetchHistory({ limit, offset, include_unanswered: true }, account.token ?? undefined);
}

async function readHistoryPage(
  offset: number,
  fetchHistory: typeof prompts.history,
  account: HistoryAccount,
  isCurrent: () => boolean,
  setPage: SetPage,
): Promise<void> {
  if (!account.authenticated || !isCurrent()) return;
  setPage((prev) => ({ ...prev, loading: true, error: null }));
  try {
    const page = await requestHistory(fetchHistory, account, PROMPT_HISTORY_PAGE_SIZE, offset);
    if (!isCurrent()) return;
    setPage((prev) => ({
      ...prev,
      epoch: account.epoch,
      items: offset === 0 ? page.items : withEarlier(prev.items, page.items),
      hasMore: page.has_more,
    }));
  } catch (err: unknown) {
    if (isCurrent())
      setPage((prev) => ({
        ...prev,
        error: formatApiError(err, { fallback: 'Could not load your past prompts.' }),
      }));
  } finally {
    if (isCurrent()) setPage((prev) => ({ ...prev, loading: false }));
  }
}

/** The re-read rows over the ones on screen; never fewer pages than the writer had open. */
function refreshedPage(prev: HistoryPage, page: PromptListResponse): HistoryPage {
  // The whole history came back, so what it leaves out is gone.
  if (!page.has_more) return { ...prev, items: page.items, hasMore: false, error: null };
  const items = withEarlier(page.items, prev.items);
  // A week that passed meanwhile pushes the oldest card out of the re-read
  // range. It stays, and whether anything lies beyond it is unchanged.
  const keptEarlier = items.length > page.items.length;
  return { ...prev, items, hasMore: keptEarlier ? prev.hasMore : true, error: null };
}

/**
 * Re-read every row already loaded, in place (#3489). Quiet by design: the
 * writer is back at the card they left, so the rows stay put while it runs,
 * and a failure keeps them as they were until the next return. One request
 * always covers them: the course has 36 weeks and the route serves up to 200.
 */
async function refreshHistoryPages(
  loaded: number,
  fetchHistory: typeof prompts.history,
  account: HistoryAccount,
  isCurrent: () => boolean,
  setPage: SetPage,
): Promise<void> {
  const limit = Math.max(PROMPT_HISTORY_PAGE_SIZE, loaded);
  try {
    const page = await requestHistory(fetchHistory, account, limit, 0);
    if (isCurrent()) setPage((prev) => refreshedPage(prev, page));
  } catch {
    // The rows on screen are still the writer's own; there is nothing to correct.
  }
}

/** Calls ``refresh`` each time ``refreshKey`` moves, and not for its first value. */
function useRefreshOnKey(refreshKey: number, refresh: () => void): void {
  const seen = useRef(refreshKey);
  useEffect(() => {
    if (seen.current === refreshKey) return;
    seen.current = refreshKey;
    refresh();
  }, [refreshKey, refresh]);
}

/** The history reader for one account: pages forward, and re-reads what is open. */
function useHistoryReader(
  fetchHistory: typeof prompts.history,
  account: HistoryAccount,
  setPage: SetPage,
) {
  // A boolean cannot distinguish a late answer from a previous visit once the
  // same surface has reopened. Each focus/credential lifecycle gets a revision.
  const visit = useRef(0);
  const latestRefresh = useRef(0);
  return useMemo(() => {
    const visitGuard = () => {
      const revision = visit.current;
      return () => visit.current === revision && account.isCurrent();
    };
    return {
      /** Drop every answer still on its way. */
      supersede: () => {
        visit.current += 1;
      },
      loadPage: (offset: number) =>
        readHistoryPage(offset, fetchHistory, account, visitGuard(), setPage),
      refresh: (loaded: number) => {
        const inVisit = visitGuard();
        const run = ++latestRefresh.current;
        const isCurrent = () => latestRefresh.current === run && inVisit();
        return refreshHistoryPages(loaded, fetchHistory, account, isCurrent, setPage);
      },
    };
  }, [fetchHistory, account, setPage]);
}

/**
 * ``refreshKey`` moves when the writer comes back to a history that stayed
 * mounted: what they had loaded is re-read where it stands (#3489).
 */
export function usePromptHistory(
  visible: boolean,
  fetchHistory: typeof prompts.history,
  refreshKey = 0,
): PromptHistoryState {
  const account = useHistoryAccount();
  const [page, setPage] = useState(() => emptyPage(account.epoch));
  const reader = useHistoryReader(fetchHistory, account, setPage);
  const readable = visible && account.authenticated;

  useEffect(() => {
    if (!readable) return;
    reader.supersede();
    setPage(emptyPage(account.epoch));
    void reader.loadPage(0);
    return reader.supersede;
  }, [readable, account, reader]);

  const current = account.authenticated && page.epoch === account.epoch;
  const loaded = current ? page.items.length : 0;
  const refresh = useCallback(() => {
    if (!readable) return;
    if (loaded > 0) {
      void reader.refresh(loaded);
      return;
    }
    // Nothing to keep: start over, dropping a first read still in flight.
    reader.supersede();
    void reader.loadPage(0);
  }, [readable, loaded, reader]);
  useRefreshOnKey(refreshKey, refresh);

  const loadMore = useCallback(() => {
    if (!page.loading) void reader.loadPage(page.items.length);
  }, [page.loading, page.items.length, reader]);
  return { ...(current ? page : emptyPage(account.epoch)), loadMore };
}
