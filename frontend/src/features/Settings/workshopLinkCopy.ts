/**
 * Copy for Settings › Workshop account (#4058).
 *
 * Linking changes nothing about signing in to Adepthood yet, and the row says
 * so rather than hint at more. Failures the server names have their words in
 * ``api/errorMessages.ts``.
 */

/** The Settings row's label, linked or not. */
export const WORKSHOP_LINK_LABEL = 'Workshop account';

/** The row's one line before linking. */
export const WORKSHOP_LINK_DESCRIPTION =
  'Link the account you use for the Workshop. You still sign in here the same way.';

/** The row's one line while the Workshop's own page is open. */
export const WORKSHOP_LINKING_DESCRIPTION = 'Linking. Finish signing in to the Workshop.';

/** The row's one line once linked. */
export const WORKSHOP_LINKED_DESCRIPTION = 'Linked. You still sign in here the same way.';

/** Shown under the row when linking did not go through. */
export const WORKSHOP_LINK_FAILED = 'That did not go through, so nothing was linked. Try again.';

/** The confirm's question. */
export const WORKSHOP_UNLINK_HEADING = 'Unlink your Workshop account?';

/** What unlinking does. */
export const WORKSHOP_UNLINK_BODY =
  'Adepthood will no longer know that the two accounts are yours.';

/** What unlinking never touches. */
export const WORKSHOP_UNLINK_GUARANTEE =
  'Both accounts and everything in them are kept, and you can link them again.';

/** The confirm's accept. */
export const WORKSHOP_UNLINK_CONFIRM = 'Unlink';

/** The accessibility label for the confirm's accept. */
export const WORKSHOP_UNLINK_CONFIRM_A11Y = 'Unlink your Workshop account';

/** The confirm's decline. */
export const WORKSHOP_UNLINK_CANCEL = 'Keep it linked';

/** The accessibility label for declining. */
export const WORKSHOP_UNLINK_CANCEL_A11Y = 'Keep your Workshop account linked';

/** The accessibility label for the confirm's scrim. */
export const WORKSHOP_UNLINK_SCRIM_A11Y = 'Close without unlinking';

/** Shown on the confirm when unlinking did not go through. */
export const WORKSHOP_UNLINK_FAILED = 'That did not go through, so it is still linked. Try again.';
