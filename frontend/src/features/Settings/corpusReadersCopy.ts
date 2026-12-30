/**
 * Every word "Who has read your Corpus" puts in front of a writer (#3886).
 *
 * Who read each row is the server's word (``services/vault_access_copy.py``);
 * the words around the list live here. The changed-history notice states what
 * happened and how to report it -- it does not accuse anyone, because a device
 * can only see that the record no longer matches, never who changed it.
 */

/** Above the list. */
export const READERS_HEADING = 'Who has read your Corpus';

/** The one line under that heading. */
export const READERS_WHAT_IT_IS =
  'Every request that could return your writing: when, by whom, and what for. Never what it read.';

/**
 * Who can read managed storage at all, said where the reads are listed: the
 * core sentence, each published safeguard, and the limit (#3890).
 */
export { MANAGED_STORAGE_ACCESS as READERS_OPERATOR_ACCESS } from './managedVaultAccessCopy';

/** Nothing read yet. */
export const READERS_EMPTY = 'Nothing yet. When anything reads your Corpus, it shows here.';

/** The account has no Corpus vault, or the list could not be fetched. */
export const READERS_UNAVAILABLE = 'Adepthood could not show who has read your Corpus just now.';

/** The small marker beside a request the Corpus turned down. */
export const READERS_REFUSED = 'Refused';

/** The marker beside a row naming a session this writer never had. */
export const READERS_NOT_YOU = 'Not started by you';

/** Pages back through older reads. */
export const READERS_SHOW_OLDER = 'Show older';

/** The fixed notice when history this device was already shown has changed. */
export const READERS_CHANGED_TITLE =
  'The record of who read your Corpus has changed since you last looked.';

/** What the writer can do about it. */
export const READERS_CHANGED_BODY =
  'Entries you have already seen no longer match. Copy the details below and send them to support, so we can look into it with you.';

/** The button that copies the support details. */
export const READERS_COPY_DETAILS = 'Copy details';

/** Shown after the details were copied. */
export const READERS_DETAILS_COPIED = 'Copied.';

/** Shown when the vault's own log stopped continuing the app's copy. */
export const READERS_VAULT_RECORD_CHANGED =
  "Your Corpus's own record stopped matching the copy Adepthood keeps. The entries below are the copy; new reads will show again once the two match.";
