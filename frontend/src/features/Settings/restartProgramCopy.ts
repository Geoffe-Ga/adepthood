/**
 * Copy for Settings › Restart the program (#3954).
 *
 * A Restart is a fresh beginning, never a failure: it names where the person
 * begins again (Beige, today), and says plainly what it keeps. Swept by the
 * balance-not-altitude intent rule in ``restartProgramCopy.test.ts``.
 */

/** The Settings row's label. */
export const RESTART_LABEL = 'Restart the program';

/** The Settings row's one line. */
export const RESTART_DESCRIPTION =
  'Begin again at Beige today. Your journal, history and Course access are kept.';

/** The confirm's question. */
export const RESTART_HEADING = 'Restart at Beige?';

/** What restarting does. */
export const RESTART_BODY =
  "This cycle begins again at Beige, today, as a fresh pass, and your practice returns to Beige's. If you keep habits, Energy Scaffolding opens next so you can weigh them afresh.";

/** What restarting never touches. */
export const RESTART_GUARANTEE =
  'Your journal, your habits and their check-ins, your practice sessions and every reading you have opened are kept. Earlier passes stay in your history, and a Return you are in is set down.';

/** The confirm's accept. */
export const RESTART_CONFIRM = 'Restart';

/** The accessibility label for the confirm's accept. */
export const RESTART_CONFIRM_A11Y = 'Restart the program at Beige, today';

/** The confirm's decline. */
export const RESTART_CANCEL = 'Not now';

/** The accessibility label for declining. */
export const RESTART_CANCEL_A11Y = 'Stay where you are, with nothing changed';

/** The accessibility label for the confirm's scrim. */
export const RESTART_SCRIM_A11Y = 'Close without restarting';

/** Shown on the confirm when the restart did not go through. */
export const RESTART_ERROR =
  "The restart didn't go through. Nothing has changed; you can try again.";

/** Every user-facing Restart string, gathered for the intent sweep. */
export const RESTART_COPY_ENTRIES: readonly string[] = [
  RESTART_LABEL,
  RESTART_DESCRIPTION,
  RESTART_HEADING,
  RESTART_BODY,
  RESTART_GUARANTEE,
  RESTART_CONFIRM,
  RESTART_CONFIRM_A11Y,
  RESTART_CANCEL,
  RESTART_CANCEL_A11Y,
  RESTART_SCRIM_A11Y,
  RESTART_ERROR,
];
