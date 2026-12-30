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

/** The Return runs five weeks — one Metta focus each. */
export const RETURN_WEEK_COUNT = 5;

/** The Return's name on the showcase hero, where the stage is otherwise named (#3971). */
export const RETURN_HERO_NAME = 'The Return';

/** Added to the hero's position line while the arc rests. */
export const RETURN_HERO_PAUSED = 'Paused';

/** The hero's position line: the Return, its week, and whether it rests. */
export function returnHeroPosition(week: number, paused: boolean): string {
  const base = `${RETURN_HERO_NAME} · Week ${week} of ${RETURN_WEEK_COUNT}`;
  return paused ? `${base} · ${RETURN_HERO_PAUSED}` : base;
}

/** After a finished sit on the Practice tab (#3973): set it aside for a fresh one. */
export const RETURN_PRACTICE_DONE = 'Done';

/** The accessibility label for setting a finished sit aside. */
export const RETURN_PRACTICE_DONE_A11Y = 'Done; the timer resets for another sit whenever you like';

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

/** The habit triage heading (#3953): asked once on entering the Return. */
export const RETURN_TRIAGE_HEADING = 'What should your habits do while you rest?';

/** The triage body — every choice declinable, nothing grown is undone. */
export const RETURN_TRIAGE_BODY =
  'Entering the Return is a good moment to tend the foundation. Each habit stays as it is unless you choose otherwise, and nothing you have already grown is undone.';

/** The four choices a habit row offers, in the order they read. */
export const RETURN_TRIAGE_KEEP = 'Keep';
export const RETURN_TRIAGE_LOCK = 'Rest';
export const RETURN_TRIAGE_LET_GO = 'Let go';
export const RETURN_TRIAGE_RESCORE = 'Re-weigh later';

/** What each choice does, said once under the list so the short labels stay honest. */
export const RETURN_TRIAGE_LEGEND =
  'Rest pauses a habit until the program reaches it again. Let go sets it down for good; its history stays in your records. Re-weigh later keeps it, and asks its energy afresh when the Return ends.';

/** The answer affordance: carries out the choices (all Keep is a whole answer too). */
export const RETURN_TRIAGE_DONE = 'Done';
export const RETURN_TRIAGE_DONE_A11Y = 'Carry out these choices for your habits';

/** Setting the question aside; it waits quietly on the Habits screen. */
export const RETURN_TRIAGE_DEFER = 'Not now';
export const RETURN_TRIAGE_DEFER_A11Y =
  'Set this aside; it waits on the Habits screen whenever you want it';

/** Tapping outside the triage on the Habits screen sets it aside, like Not now. */
export const RETURN_TRIAGE_SCRIM_A11Y = 'Set the habit triage aside for now';

/** The triage empty state — no unlocked habits to sort. */
export const RETURN_TRIAGE_EMPTY = 'There are no active habits to sort right now.';

/** The triage load-error line — a flaky fetch, distinct from having nothing to sort. */
export const RETURN_TRIAGE_LOAD_ERROR =
  'Your habits could not load just now — everything stays as it is. Check back in a moment.';

/** The triage save-error line — the answer did not land, so nothing moved. */
export const RETURN_TRIAGE_SAVE_ERROR =
  'These choices could not be saved just now, so nothing has changed. Try again in a moment.';

/** The quiet Habits-screen entry once the triage was set aside. */
export const RETURN_TRIAGE_WAITING =
  'Your habits are ready to be sorted for the Return, whenever you are.';
export const RETURN_TRIAGE_OPEN = 'Sort habits';
export const RETURN_TRIAGE_OPEN_A11Y = 'Choose what each habit does during the Return';

/** Build one choice's accessibility label, naming the habit and what the choice does. */
export function buildReturnTriageChoiceA11y(
  name: string,
  choice: 'keep' | 'lock' | 'letGo' | 'rescore',
): string {
  switch (choice) {
    case 'keep':
      return `Keep ${name} as it is`;
    case 'lock':
      return `Let ${name} rest until the program reaches it again`;
    case 'letGo':
      return `Let ${name} go; its history stays in your records`;
    default:
      return `Weigh ${name} afresh when the Return ends`;
  }
}

/** The re-weigh sheet (#3953): the habits marked "Re-weigh later", once the Return has ended. */
export const RETURN_RESCORE_HEADING = 'Weigh these habits afresh';
export const RETURN_RESCORE_BODY =
  "You chose to weigh these again when the Return ended. Set each one's energy cost and return as it feels now.";
export const RETURN_RESCORE_SAVE = 'Save';
export const RETURN_RESCORE_SAVE_A11Y = 'Save these energy values';
export const RETURN_RESCORE_REORDER = 'Save and re-order';
export const RETURN_RESCORE_REORDER_A11Y =
  'Save these energy values, then put your habits in order';
export const RETURN_RESCORE_DEFER = 'Not now';
export const RETURN_RESCORE_DEFER_A11Y = 'Set this aside; it waits on the Habits screen';
export const RETURN_RESCORE_SCRIM_A11Y = 'Set the re-weighing aside for now';
export const RETURN_RESCORE_SAVE_ERROR =
  'These values could not be saved just now, so nothing has changed. Try again in a moment.';

/** The quiet Habits-screen entry while marked habits wait to be weighed. */
export function buildReturnRescoreWaiting(count: number): string {
  return count === 1
    ? 'One habit is waiting to be weighed afresh after the Return.'
    : `${String(count)} habits are waiting to be weighed afresh after the Return.`;
}
export const RETURN_RESCORE_OPEN = 'Weigh them';
export const RETURN_RESCORE_OPEN_A11Y = 'Weigh the habits you marked during the Return afresh';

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
  RETURN_PRACTICE_DONE,
  RETURN_PRACTICE_DONE_A11Y,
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
  returnHeroPosition(1, false),
  returnHeroPosition(1, true),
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
  RETURN_TRIAGE_HEADING,
  RETURN_TRIAGE_BODY,
  RETURN_TRIAGE_KEEP,
  RETURN_TRIAGE_LOCK,
  RETURN_TRIAGE_LET_GO,
  RETURN_TRIAGE_RESCORE,
  RETURN_TRIAGE_LEGEND,
  RETURN_TRIAGE_DONE,
  RETURN_TRIAGE_DONE_A11Y,
  RETURN_TRIAGE_DEFER,
  RETURN_TRIAGE_DEFER_A11Y,
  RETURN_TRIAGE_SCRIM_A11Y,
  RETURN_TRIAGE_EMPTY,
  RETURN_TRIAGE_LOAD_ERROR,
  RETURN_TRIAGE_SAVE_ERROR,
  RETURN_TRIAGE_WAITING,
  RETURN_TRIAGE_OPEN,
  RETURN_TRIAGE_OPEN_A11Y,
  RETURN_RESCORE_HEADING,
  RETURN_RESCORE_BODY,
  RETURN_RESCORE_SAVE,
  RETURN_RESCORE_SAVE_A11Y,
  RETURN_RESCORE_REORDER,
  RETURN_RESCORE_REORDER_A11Y,
  RETURN_RESCORE_DEFER,
  RETURN_RESCORE_DEFER_A11Y,
  RETURN_RESCORE_SCRIM_A11Y,
  RETURN_RESCORE_SAVE_ERROR,
  RETURN_RESCORE_OPEN,
  RETURN_RESCORE_OPEN_A11Y,
  RETURN_RECOMMIT_HEADING,
  RETURN_RECOMMIT_BODY,
  RETURN_RECOMMIT_ACTION,
  RETURN_RESTING_HEADING,
  RETURN_RESTING_BODY,
  ...RETURN_WEEK_TITLES,
];
