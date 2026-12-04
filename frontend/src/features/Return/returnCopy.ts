/**
 * Microcopy for the Return — the declinable five-week Metta arc offered as a
 * soft landing (NORTH-STAR "you choose your depth").
 *
 * Every line reads like a wise friend offering rest, never a verdict. Contraction
 * follows expansion; a Return is a skillful pause, not a failure — so nothing
 * here ranks, shames, or pressures. ``RETURN_COPY_ENTRIES`` enumerates every
 * user-facing string for the balance-not-altitude sweep.
 */

/** The offer card heading — an invitation, softly phrased. */
export const RETURN_OFFER_HEADING = 'A gentle Return, if you would like one';

/** The offer card body — what the arc is, framed as a return to steady ground. */
export const RETURN_OFFER_BODY =
  'Contraction follows expansion. If it feels right, there is a five-week Metta arc here — a return to steadier, more secure ground you can begin, pause, or set down whenever you choose. It only adds to what you have already grown.';

/** The accept affordance label. */
export const RETURN_OFFER_ACCEPT = 'Begin the Return';

/** The accessibility label for accepting the offer. */
export const RETURN_OFFER_ACCEPT_A11Y = 'Begin the five-week Return';

/** The decline affordance label. */
export const RETURN_OFFER_DISMISS = 'Not now';

/** The accessibility label for declining the offer. */
export const RETURN_OFFER_DISMISS_A11Y = 'Set the Return offer aside for now';

/** The pause affordance label on the active arc. */
export const RETURN_ARC_PAUSE = 'Pause';

/** The accessibility label for pausing the arc. */
export const RETURN_ARC_PAUSE_A11Y = 'Pause the Return, resting where you are';

/** The resume affordance label on a paused arc. */
export const RETURN_ARC_RESUME = 'Resume';

/** The accessibility label for resuming the arc. */
export const RETURN_ARC_RESUME_A11Y = 'Resume the Return where you left off';

/** The leave affordance label on the active arc. */
export const RETURN_ARC_LEAVE = 'Set it down';

/** The accessibility label for leaving the arc. */
export const RETURN_ARC_LEAVE_A11Y = 'Set the Return down; nothing about your progress changes';

/** The completion-card heading — a quiet, reflective close, not a reward. */
export const RETURN_COMPLETE_HEADING = 'The circle has come full round';

/** The completion-card body — all five foci met, self through all beings; a soft close. */
export const RETURN_COMPLETE_BODY =
  'Five weeks of loving-kindness, from yourself outward to all beings — every focus met, gently and in your own time. There is nothing more to reach for here; you might simply rest in the warmth you have grown. When it feels finished, you can begin again at Beige, or set the arc down and carry on where you are.';

/** The completion card's way back into the course (#3952). */
export const RETURN_RELAUNCH = 'Begin again at Beige';

/** The accessibility label for beginning again at Beige. */
export const RETURN_RELAUNCH_A11Y = 'Begin this cycle again at Beige, starting today';

/** The relaunch confirm's question. */
export const RETURN_RELAUNCH_HEADING = 'Begin again at Beige?';

/** What beginning again does: same cycle, stage one, from today; the arc is set down. */
export const RETURN_RELAUNCH_BODY =
  'Your course starts this same cycle again at Beige, today, and the Return is set down. The stages open on their schedule from here.';

/** What beginning again never touches. */
export const RETURN_RELAUNCH_GUARANTEE =
  'Every reading you have opened stays open. Your habits, journal and practice are kept as they are, and how far you reached before stays in your history.';

/** The relaunch confirm's accept label. */
export const RETURN_RELAUNCH_CONFIRM = 'Begin again';

/** The accessibility label for the relaunch confirm's accept. */
export const RETURN_RELAUNCH_CONFIRM_A11Y = 'Begin again at Beige, today';

/** The relaunch confirm's decline label. */
export const RETURN_RELAUNCH_CANCEL = 'Not yet';

/** The accessibility label for declining the relaunch. */
export const RETURN_RELAUNCH_CANCEL_A11Y = 'Keep the finished Return open for now';

/** The accessibility label for the relaunch confirm's scrim. */
export const RETURN_RELAUNCH_SCRIM_A11Y = 'Close without beginning again';

/** Shown when the relaunch did not go through. */
export const RETURN_RELAUNCH_ERROR =
  "The new beginning didn't go through. Nothing has changed; you can try again.";

/** The let-go picker heading — an invitation to rest what needs resting. */
export const RETURN_LETGO_HEADING = 'Set anything down that needs rest';

/** The let-go picker body — releasing framed as tending the foundation, not failing. */
export const RETURN_LETGO_BODY =
  'Returning is a good moment to tend the foundation. Choose any habits to let rest for now — they simply pause, waiting for you, and nothing you have already grown is undone.';

/** The release affordance label on the let-go picker. */
export const RETURN_LETGO_RELEASE = 'Let these rest';

/** The accessibility label for releasing the chosen habits. */
export const RETURN_LETGO_RELEASE_A11Y = 'Let the chosen habits rest for now';

/** The skip affordance label on the let-go picker. */
export const RETURN_LETGO_SKIP = 'Keep them all';

/** The accessibility label for skipping the let-go picker. */
export const RETURN_LETGO_SKIP_A11Y = 'Leave every habit as it is for now';

/** The let-go empty state — shown when no revealed habits are available to rest. */
export const RETURN_LETGO_EMPTY = 'There are no active habits to set down right now.';

/** The let-go load-error line — a flaky fetch, distinct from having nothing to rest. */
export const RETURN_LETGO_ERROR =
  'These could not load just now — keep everything as it is, or check back in a moment.';

/** Build the per-habit selection label for the let-go picker, naming the habit warmly. */
export function buildReturnLetGoHabitA11y(name: string): string {
  return `Let ${name} rest for now`;
}

/** The re-commit section heading — the habits resting from this Return. */
export const RETURN_RECOMMIT_HEADING = 'Habits resting from this Return';

/** The re-commit section body — take one up again, or let it keep resting; both are whole. */
export const RETURN_RECOMMIT_BODY =
  'These rested while you circled back to steadier ground. Take up any that feel ready again, or let them keep resting — both are whole.';

/** The per-habit re-commit affordance label. */
export const RETURN_RECOMMIT_ACTION = 'Take it up again';

/** Build the per-habit re-commit label, naming the habit and offering to take it up again. */
export function buildReturnRecommitA11y(name: string): string {
  return `Take it up again: ${name}`;
}

/** The standalone resting-card heading, for habits set down in a Return already left. */
export const RETURN_RESTING_HEADING = 'Still resting from a Return';

/** The resting-card body — the pause kept everything, and the way back stays open. */
export const RETURN_RESTING_BODY =
  'You set these down during a Return and have not taken them up again. Every goal and every day you logged is still there, waiting. Take up any that feel ready, whenever that is.';

/** The confirmation heading — a question, never a nudge. */
export const RETURN_CONFIRM_HEADING = 'Begin the Return?';

/** What accepting materially is: five weeks, one focus of loving-kindness each. */
export const RETURN_CONFIRM_BODY =
  'The Return is five weeks of Metta — loving-kindness — with one focus each week:';

/** The guarantee that makes the invitation declinable: pause, set down, ignore; nothing is undone. */
export const RETURN_CONFIRM_GUARANTEE =
  'While you circle back you will be invited, never required, to let some habits rest. You can pause the Return, set it down, or simply leave it — nothing you have already grown is undone.';

/** The confirmation's cancel label — a door back out, not a refusal. */
export const RETURN_CONFIRM_CANCEL = 'Not yet';

/** The accessibility label for closing the confirmation without beginning. */
export const RETURN_CONFIRM_CANCEL_A11Y = 'Close this without beginning the Return';

/** The accessibility label for the confirmation's scrim, which also closes it. */
export const RETURN_CONFIRM_SCRIM_A11Y = 'Close the Return details without beginning';

/** Build one week's line for the confirmation, naming its ordinal and its focus. */
export function buildReturnConfirmWeekLine(weekNumber: number, title: string): string {
  return `${String(weekNumber)}. ${title}`;
}

/**
 * The journal's contraction card once a Return is already running (#3949): it
 * must never call the Return "open" to someone already inside one, so it names
 * the arc as underway instead, with nothing left to begin.
 */
export const RETURN_UNDERWAY_HEADING = 'Your Return is underway';

/** The underway card's one line — a gentle word, no next step demanded. */
export const RETURN_UNDERWAY_BODY =
  'There is nothing more to begin here. Go gently, at whatever pace this week asks of you.';

/** A start that did not go through — nothing changed, and the door is still open. */
export const RETURN_START_ERROR =
  'The Return could not begin just now. Nothing has changed, and you can begin whenever you like.';

/** A decline that did not reach the server — set aside here, possibly still offered elsewhere. */
export const RETURN_DISMISS_ERROR =
  'Set aside here. That choice did not reach the server, so the Return may still be offered on your Journal shelf.';

/**
 * The five weeks' titles, one Metta focus each, as the backend's
 * ``domain.metta_return.RETURN_SEQUENCE`` names them. The Progress screen
 * names a Return segment's weeks with these (#3746) without reading
 * ``GET /metta-return``; ``returnWeekTitlesDrift.test.ts`` fails if they drift.
 */
export const RETURN_WEEK_TITLES: readonly string[] = [
  'Coming home to steady ground',
  'Someone who has held you',
  'A face you barely know',
  'Meeting a hard heart with softness',
  'The circle without an edge',
];

/** Every user-facing Return string, gathered for the balance-not-altitude sweep. */
export const RETURN_COPY_ENTRIES: readonly string[] = [
  RETURN_OFFER_HEADING,
  RETURN_OFFER_BODY,
  RETURN_OFFER_ACCEPT,
  RETURN_OFFER_ACCEPT_A11Y,
  RETURN_OFFER_DISMISS,
  RETURN_OFFER_DISMISS_A11Y,
  RETURN_CONFIRM_HEADING,
  RETURN_CONFIRM_BODY,
  RETURN_CONFIRM_GUARANTEE,
  RETURN_CONFIRM_CANCEL,
  RETURN_CONFIRM_CANCEL_A11Y,
  RETURN_CONFIRM_SCRIM_A11Y,
  RETURN_START_ERROR,
  RETURN_DISMISS_ERROR,
  RETURN_UNDERWAY_HEADING,
  RETURN_UNDERWAY_BODY,
  RETURN_ARC_PAUSE,
  RETURN_ARC_PAUSE_A11Y,
  RETURN_ARC_RESUME,
  RETURN_ARC_RESUME_A11Y,
  RETURN_ARC_LEAVE,
  RETURN_ARC_LEAVE_A11Y,
  RETURN_COMPLETE_HEADING,
  RETURN_COMPLETE_BODY,
  RETURN_RELAUNCH,
  RETURN_RELAUNCH_A11Y,
  RETURN_RELAUNCH_HEADING,
  RETURN_RELAUNCH_BODY,
  RETURN_RELAUNCH_GUARANTEE,
  RETURN_RELAUNCH_CONFIRM,
  RETURN_RELAUNCH_CONFIRM_A11Y,
  RETURN_RELAUNCH_CANCEL,
  RETURN_RELAUNCH_CANCEL_A11Y,
  RETURN_RELAUNCH_SCRIM_A11Y,
  RETURN_RELAUNCH_ERROR,
  RETURN_LETGO_HEADING,
  RETURN_LETGO_BODY,
  RETURN_LETGO_RELEASE,
  RETURN_LETGO_RELEASE_A11Y,
  RETURN_LETGO_SKIP,
  RETURN_LETGO_SKIP_A11Y,
  RETURN_LETGO_EMPTY,
  RETURN_LETGO_ERROR,
  RETURN_RECOMMIT_HEADING,
  RETURN_RECOMMIT_BODY,
  RETURN_RECOMMIT_ACTION,
  RETURN_RESTING_HEADING,
  RETURN_RESTING_BODY,
  ...RETURN_WEEK_TITLES,
];
