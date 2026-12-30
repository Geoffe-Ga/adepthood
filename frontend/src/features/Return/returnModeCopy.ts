/**
 * Copy for choosing the Return on purpose (#3950): the Settings "Return mode"
 * switch, the Map's Return entry, and the confirm that names what leaving ends.
 *
 * The Return is a depth a person picks, never one the app waits to notice, so
 * none of this argues for beginning or staying: it says what each choice is,
 * and every cancel costs nothing (NORTH-STAR "you choose your depth").
 */

/** The Settings switch's label. */
export const RETURN_MODE_LABEL = 'Return mode';

/** The switch's caption while a Return can begin: what it is, and that it can stop. */
export const RETURN_MODE_OPEN_CAPTION =
  'Five weeks of loving-kindness, one focus each week. Pause or leave anytime.';

/** Why the switch is shut: the Return opens once the person has passed through Blue. */
export const RETURN_MODE_CLOSED_CAPTION =
  'The Return opens once you have passed through Blue. Until then this stays off.';

/** Marks a running arc that is resting. */
export const RETURN_MODE_PAUSED = 'paused';

/** The running arc's place, e.g. "Week 2 · Someone who has held you". */
export function returnModeWeekLine(week: number, title: string | null, paused: boolean): string {
  const place = title === null ? `Week ${String(week)}` : `Week ${String(week)} · ${title}`;
  return paused ? `${place} · ${RETURN_MODE_PAUSED}` : place;
}

/** The Map entry's heading, open or running. */
export const RETURN_MAP_HEADING = 'The Return';

/** The Map entry's body while a Return can begin. */
export const RETURN_MAP_OPEN_BODY =
  'Step back from the climb for five weeks of loving-kindness, whenever you choose.';

/** The Map entry's begin action and its spoken label. */
export const RETURN_MAP_BEGIN = 'Begin a Return';
export const RETURN_MAP_BEGIN_A11Y = 'Begin a Return: read what it is before anything starts';

/** The leave confirm's heading — a question, never a warning. */
export const RETURN_LEAVE_HEADING = 'Leave the Return?';

/** What leaving ends, named plainly: the arc's weeks so far close, and a new one starts at week 1. */
export const RETURN_LEAVE_BODY =
  'Leaving ends this Return, and the weeks you have sat in it close with it. If you turn Return mode on again, a fresh Return begins at week 1.';

/** What leaving never touches. */
export const RETURN_LEAVE_GUARANTEE =
  'Your stage stays where it is. Any habits resting from this Return keep resting until you take them up.';

/** The confirm and cancel, with their spoken labels. */
export const RETURN_LEAVE_CONFIRM = 'Leave the Return';
export const RETURN_LEAVE_CONFIRM_A11Y = 'Leave the Return now; your stage stays where it is';
export const RETURN_LEAVE_CANCEL = 'Stay in it';
export const RETURN_LEAVE_CANCEL_A11Y = 'Close this and keep the Return going';
export const RETURN_LEAVE_SCRIM_A11Y = 'Close this and keep the Return going';

/** A leave that did not go through — nothing changed. */
export const RETURN_LEAVE_ERROR =
  'The Return could not be left just now. Nothing has changed, and you can try again whenever you like.';

/** Every user-facing string here, for the balance-not-altitude sweep. */
export const RETURN_MODE_COPY_ENTRIES: readonly string[] = [
  RETURN_MODE_LABEL,
  RETURN_MODE_OPEN_CAPTION,
  RETURN_MODE_CLOSED_CAPTION,
  RETURN_MODE_PAUSED,
  RETURN_MAP_HEADING,
  RETURN_MAP_OPEN_BODY,
  RETURN_MAP_BEGIN,
  RETURN_MAP_BEGIN_A11Y,
  RETURN_LEAVE_HEADING,
  RETURN_LEAVE_BODY,
  RETURN_LEAVE_GUARANTEE,
  RETURN_LEAVE_CONFIRM,
  RETURN_LEAVE_CONFIRM_A11Y,
  RETURN_LEAVE_CANCEL,
  RETURN_LEAVE_CANCEL_A11Y,
  RETURN_LEAVE_SCRIM_A11Y,
  RETURN_LEAVE_ERROR,
];
