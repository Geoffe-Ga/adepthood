/**
 * Which grant the support-access section and its notice speak about (#3887).
 *
 * At most one grant stands at a time -- the server refuses a second -- so the
 * one to show is the newest that is pending, or open and not past its end.
 */
import type { OperatorGrant } from '@/api';

/** The lengths the owner may choose, in hours. */
export const SUPPORT_HOURS = [2, 8, 24] as const;

/** The grant that still stands at ``now``, if any. */
export function standingGrant(grants: readonly OperatorGrant[], now: number): OperatorGrant | null {
  return (
    grants.find(
      (grant) =>
        grant.state === 'pending' ||
        (grant.state === 'open' && grant.ends_at !== null && Date.parse(grant.ends_at) > now),
    ) ?? null
  );
}

/** A clock time a writer reads, in their own locale. */
export function clockPhrase(iso: string | null): string {
  if (iso === null) return '';
  const at = new Date(iso);
  return at.toLocaleString(undefined, {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}
