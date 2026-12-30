/**
 * ``useDueReview`` — which review, if any, is the shelf's call to write today.
 *
 * Re-read every time the shelf regains focus, so a shelf left open across
 * midnight never offers yesterday's review (issue #2867). Resolves null when
 * nothing is due, when the writer set this scope aside, or on any failure:
 * the shelf then offers the daily page instead, and never sees an error.
 *
 * ``status`` stays ``loading`` until the FIRST answer lands, so the caller can
 * show no card at all rather than flash the daily page and swap it for the
 * review a moment later — a tap in that window would open the wrong page.
 */
import { useFocusEffect } from '@react-navigation/native';
import {
  useCallback,
  useRef,
  useState,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from 'react';

import { resolveStageTitles, type ReviewScope } from './reviewScopes';

import { reflections } from '@/api';
import { useAuth } from '@/context/AuthContext';
import {
  loadReflectionDismissed,
  saveReflectionDismissed,
} from '@/storage/reflectionDismissalStorage';
import { useAccountScope } from '@/storage/useActiveUser';
import { parseUserId } from '@/storage/userScope';
import { decodeJwtPayload } from '@/utils/token';

/** A due review plus the stage title its program name needs (null for non-stage scopes). */
export interface DueReview {
  scope: ReviewScope;
  stageTitle: string | null;
}

/** ``loading`` until the first due lookup settles, one way or the other. */
export type DueReviewStatus = 'loading' | 'settled';

/**
 * The due review for today, or null. Never rejects.
 *
 * ``isCurrent`` is checked after each await, so a lookup whose account was
 * replaced mid-flight reads nothing further in the new account's scope.
 */
async function resolveDueReview(
  isCurrent: () => boolean,
  token: string,
): Promise<{ review: DueReview; dismissed: boolean } | null> {
  try {
    const { due } = await reflections.due(token);
    if (due == null || !isCurrent()) return null;
    const dismissed = await loadReflectionDismissed(due.scope_key);
    if (!isCurrent()) return null;
    const titles = await resolveStageTitles([due]);
    return { review: { scope: due, stageTitle: titles.get(due.scope_key) ?? null }, dismissed };
  } catch {
    return null;
  }
}

interface ReviewAnswer {
  epoch: number;
  review: DueReview | null;
  dismissed: boolean;
}

/**
 * Orders answers against the writer's own choices. ``count`` moves with each
 * choice, and ``scopeKey`` names the review that choice was about: a due lookup
 * that started earlier is stale for that review, but not for another one that
 * came due meanwhile (#3487).
 */
interface ReviewRevision {
  count: number;
  scopeKey: string | null;
}

/**
 * Whether a finished lookup may replace the answer on screen. A choice made
 * while it was in flight outranks what it says about the same review (and an
 * empty answer, which cannot tell "nothing due" from a failed read); a
 * different review is news the choice was never about. Adopting that one moves
 * the revision on, so the older choice's save cannot put its review back.
 */
function admitLookup(
  revision: RefObject<ReviewRevision>,
  startedAt: number,
  review: DueReview | null,
): boolean {
  const scopeKey = review?.scope.scope_key ?? null;
  const { count, scopeKey: chosenKey } = revision.current;
  const isAnotherReview = scopeKey !== null && scopeKey !== chosenKey;
  if (isAnotherReview) {
    revision.current = { count: count + 1, scopeKey };
    return true;
  }
  return startedAt === count;
}

function useReviewChoices(
  current: ReviewAnswer | null,
  epoch: number,
  isCurrent: () => boolean,
  setAnswer: Dispatch<SetStateAction<ReviewAnswer | null>>,
  revision: RefObject<ReviewRevision>,
) {
  const change = useCallback(
    async (dismissed: boolean) => {
      const review = current?.review;
      if (review == null || !isCurrent()) return;
      const startedAt = revision.current.count + 1;
      revision.current = { count: startedAt, scopeKey: review.scope.scope_key };
      // A decline is immediate; a restore is shown only once it is durable.
      if (dismissed) setAnswer({ epoch, review, dismissed: true });
      try {
        await saveReflectionDismissed(review.scope.scope_key, dismissed);
        if (isCurrent() && startedAt === revision.current.count)
          setAnswer({ epoch, review, dismissed });
      } catch {
        if (isCurrent() && startedAt === revision.current.count) setAnswer(current);
      }
    },
    [current, epoch, isCurrent, setAnswer, revision],
  );
  return {
    dismiss: () => {
      void change(true);
    },
    restore: () => change(false),
  };
}

function reviewViews(current: ReviewAnswer | null) {
  return {
    review: current?.dismissed === false ? current.review : null,
    setAsideReview: current?.dismissed === true ? current.review : null,
  };
}

export function useDueReview() {
  const { token } = useAuth();
  const { owner, epoch, isCurrent } = useAccountScope();
  // Auth adopts the namespace before committing its token to React.
  const credentialOwner = token ? parseUserId(decodeJwtPayload(token)?.sub) : null;
  const authenticated = owner !== null && credentialOwner === owner;
  const revision = useRef<ReviewRevision>({ count: 0, scopeKey: null });
  const [answer, setAnswer] = useState<ReviewAnswer | null>(null);
  const current = authenticated && answer?.epoch === epoch ? answer : null;
  const status: DueReviewStatus = current === null ? 'loading' : 'settled';

  useFocusEffect(
    useCallback(() => {
      if (!authenticated || token === null) return;
      let active = true;
      const startedAt = revision.current.count;
      void resolveDueReview(isCurrent, token).then((resolved) => {
        if (!active || !isCurrent()) return;
        if (!admitLookup(revision, startedAt, resolved?.review ?? null)) return;
        setAnswer({
          epoch,
          review: resolved?.review ?? null,
          dismissed: resolved?.dismissed ?? false,
        });
      });
      return () => {
        active = false;
      };
    }, [epoch, isCurrent, token, authenticated]),
  );

  const choices = useReviewChoices(current, epoch, isCurrent, setAnswer, revision);
  return { status, ...reviewViews(current), ...choices };
}
