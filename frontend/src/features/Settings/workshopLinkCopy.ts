/**
 * Copy for Settings › Workshop account (#4058) and the Habit Goblin switch
 * under it (#4186).
 *
 * A linked account is a second way to sign in, beside whichever one somebody
 * already uses, and the row says so before and after. Failures the server names
 * have their words in ``api/errorMessages.ts``.
 */

/** The Settings row's label, linked or not. */
export const WORKSHOP_LINK_LABEL = 'Workshop account';

/** The row's one line before linking. */
export const WORKSHOP_LINK_DESCRIPTION =
  'Link the account you use for the Workshop, and you can sign in here with it too.';

/** The row's one line while the Workshop's own page is open. */
export const WORKSHOP_LINKING_DESCRIPTION = 'Linking. Finish signing in to the Workshop.';

/** The row's one line once linked. */
export const WORKSHOP_LINKED_DESCRIPTION = 'Linked. You can sign in here with it too.';

/** Shown under the row when linking did not go through. */
export const WORKSHOP_LINK_FAILED = 'That did not go through, so nothing was linked. Try again.';

/** The confirm's question. */
export const WORKSHOP_UNLINK_HEADING = 'Unlink your Workshop account?';

/** What unlinking does. */
export const WORKSHOP_UNLINK_BODY = 'You will no longer be able to sign in to Adepthood with it.';

/** What unlinking does while Habit Goblin is on. */
export const WORKSHOP_UNLINK_BODY_HABITS = `${WORKSHOP_UNLINK_BODY} Habit Goblin stops too, and stays off until you turn it on again.`;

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

/** The Habit Goblin switch's label. */
export const HABIT_GOBLIN_LABEL = 'Habit Goblin';

/** What turning it on allows, and who else sees it. */
export const HABIT_GOBLIN_DESCRIPTION =
  'Let Habit Goblin show your habits and check them off. The assistant you use it with sees them too.';

/** The row's third line while it is on. */
export const HABIT_GOBLIN_ON_STATUS =
  'On. Turn it off and it stops right away. Your habits stay here.';

/** Shown under the row when turning it on did not go through. */
export const HABIT_GOBLIN_STILL_OFF = 'That did not go through, so it is still off. Try again.';

/** Shown under the row when turning it off did not go through. */
export const HABIT_GOBLIN_STILL_ON = 'That did not go through, so it is still on. Try again.';
