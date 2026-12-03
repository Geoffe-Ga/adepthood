/**
 * Every word about support reading a writer's Corpus (#3887).
 *
 * NORTH-STAR's care rules: plain, not alarming, and one tap to decline. The
 * operator's own note is shown verbatim beside these words; the reason is the
 * server's phrase for Creek's closed set.
 */

/** Above the section. */
export const SUPPORT_HEADING = 'Support access';

/** What the section is, in one line. */
export const SUPPORT_WHAT_IT_IS =
  'Nobody at Adepthood reads your Corpus unless you let them, or you are told first. Every read shows in Who has read your Corpus.';

/** The owner's own offer. */
export const SUPPORT_OFFER = 'Let support look at my Corpus';

/** The length choices, by hours. */
export const SUPPORT_HOURS_LABEL = (hours: number): string => `For ${hours} hours`;

/** While a grant the owner gave, or approved, is open. */
export const SUPPORT_OPEN_UNTIL = (until: string): string =>
  `Support can look at your Corpus, read-only, until ${until}.`;

/** The owner's stop. */
export const SUPPORT_STOP = 'Stop now';

/** An operator's pending request, before its note. */
export const SUPPORT_REQUESTED = 'Adepthood support asked to look at your Corpus.';

/** When a pending request opens if the owner does nothing. */
export const SUPPORT_OPENS_AT = (at: string): string =>
  `It opens at ${at} unless you decline. You can also let it open now.`;

/** A security incident: open already, and said plainly. */
export const SUPPORT_INCIDENT_OPEN =
  'Adepthood opened read-only access to your Corpus for a security incident.';

/** The operator's note, introduced. */
export const SUPPORT_NOTE_LABEL = 'Their note:';

/** Approve and decline. */
export const SUPPORT_APPROVE = 'Let it open now';
export const SUPPORT_DECLINE = 'Decline';

/** When a step did not land. */
export const SUPPORT_FAILED = 'Adepthood could not do that just now. Try again in a moment.';

/** The list could not be read. */
export const SUPPORT_UNAVAILABLE = 'Adepthood could not check support access just now.';

/** The notification centre's heading for an open or pending grant. */
export const SUPPORT_NOTICE_HEADING = 'Support access';

/** The notification centre's line for a pending request, and its door. */
export const SUPPORT_NOTICE_PENDING = 'Adepthood support asked to look at your Corpus.';
export const SUPPORT_NOTICE_OPEN = 'Support can look at your Corpus right now.';
export const SUPPORT_NOTICE_OPEN_SETTINGS = 'See and decide';
