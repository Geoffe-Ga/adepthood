/**
 * Microcopy for the Return's daily twenty-minute Metta sit (#3951), launched
 * from the Return arc — the declinable loving-kindness practice offered as a
 * soft landing (NORTH-STAR "you choose your depth"). A skipped day is fine, so
 * nothing here counts days or names a miss.
 *
 * Every line reads like a wise friend sitting beside you, never a verdict.
 * Closing or leaving mid-session costs nothing, so nothing here ranks, shames,
 * or pressures. ``METTA_SESSION_COPY_ENTRIES`` flattens every user-facing
 * string — headings, affordances, and every phrase — for the
 * balance-not-altitude sweep.
 */

import type { ReturnWeek } from '@/api';

/** The eyebrow over the week's title, e.g. "Week 2". */
export function mettaSessionWeekLabel(week: number): string {
  return `Week ${week}`;
}

/** The begin affordance label. */
export const METTA_SESSION_BEGIN = 'Begin';

/** The accessibility label for beginning the timed sit. */
export const METTA_SESSION_BEGIN_A11Y = "Begin today's twenty-minute loving-kindness sit";

/**
 * The card's label for today's sit. Not "Begin": by the time the card shows,
 * the Return itself has already begun (#3971).
 */
export const METTA_SESSION_SIT_TODAY = 'Sit today';

/** The card's label for a second sit on a day already sat. */
export const METTA_SESSION_SIT_AGAIN = 'Sit again';

/** The accessibility label for sitting again on a day already sat. */
export const METTA_SESSION_SIT_AGAIN_A11Y = 'Sit again today; one sit a day is plenty';

/** The quiet caption over the phrases shown while the timer runs. */
export const METTA_SESSION_PHRASES_LABEL = 'Rest with these words';

/** The close affordance label, present in every phase. */
export const METTA_SESSION_CLOSE = 'Close';

/** The accessibility label for closing the session; closing changes nothing. */
export const METTA_SESSION_CLOSE_A11Y = 'Close the session; nothing about your Return changes';

/** The closing rest screen — an open invitation to linger. */
export const METTA_SESSION_REST = 'Rest here for as long as you like.';

/** Said once a finished sit has been noted on today. */
export const METTA_SESSION_NOTED = "Today's sit is noted.";

/** Said when a finished sit could not be noted; the sit itself still happened. */
export const METTA_SESSION_NOTE_FAILED = "This sit happened, even if we couldn't note it just now.";

/** The affordance to try noting the sit again. */
export const METTA_SESSION_NOTE_RETRY = 'Try noting it again';

/** The card's quiet mark for a day already sat — a check, never a streak. */
export const METTA_SESSION_SAT_TODAY = "Today's sit is done";

/**
 * The "who will you hold this week?" prompt for the three weeks that turn
 * toward one other person (owner decision "20 min, classic foci", sheet
 * 2026-12-03-return-mode). Week 1 (self) and week 5 (all beings) need no one
 * chosen, so they carry no prompt.
 */
type HeldFocus = Extract<ReturnWeek['focus'], 'benefactor' | 'stranger' | 'antagonist'>;

export const METTA_SESSION_HOLD_PROMPTS: Readonly<Record<HeldFocus, string>> = {
  benefactor:
    'Who will you hold this week? Choose one person your heart opens toward without effort.',
  stranger: 'Who will you hold this week? Choose one face you pass but barely know.',
  antagonist:
    'Who will you hold this week? Choose someone mildly difficult, not the hardest. Go gently.',
};

/** This week's "who will you hold?" prompt, or null for a week that needs no one chosen. */
export function mettaHoldPrompt(focus: ReturnWeek['focus']): string | null {
  return isHeldFocus(focus) ? METTA_SESSION_HOLD_PROMPTS[focus] : null;
}

function isHeldFocus(focus: ReturnWeek['focus']): focus is HeldFocus {
  return focus === 'benefactor' || focus === 'stranger' || focus === 'antagonist';
}

/** The four wishes, offered outward: shared by every week that holds one other person. */
const TOWARD_ANOTHER: readonly string[] = [
  'May you be safe.',
  'May you be happy.',
  'May you be healthy.',
  'May you live with ease.',
];

/**
 * Loving-kindness phrases for each week, in the course's wording (#3962). Self
 * turns the wish inward ("May I…"); every other focus turns it outward. The
 * difficult-person week adds the course's softer line, for when the full
 * phrases will not come.
 */
export const METTA_SESSION_PHRASES: Record<ReturnWeek['focus'], readonly string[]> = {
  self: ['May I be safe.', 'May I be happy.', 'May I be healthy.', 'May I live with ease.'],
  benefactor: TOWARD_ANOTHER,
  stranger: TOWARD_ANOTHER,
  antagonist: [
    ...TOWARD_ANOTHER,
    'May you be free from the suffering that makes you act this way.',
  ],
  all_beings: [
    'May all beings be safe.',
    'May all beings be happy.',
    'May all beings be healthy.',
    'May all beings live with ease.',
  ],
};

/** Every fixed user-facing string, gathered for the balance-not-altitude sweep. */
const STATIC_ENTRIES: readonly string[] = [
  mettaSessionWeekLabel(1),
  METTA_SESSION_BEGIN,
  METTA_SESSION_BEGIN_A11Y,
  METTA_SESSION_SIT_TODAY,
  METTA_SESSION_SIT_AGAIN,
  METTA_SESSION_SIT_AGAIN_A11Y,
  METTA_SESSION_PHRASES_LABEL,
  METTA_SESSION_CLOSE,
  METTA_SESSION_CLOSE_A11Y,
  METTA_SESSION_REST,
  METTA_SESSION_NOTED,
  METTA_SESSION_NOTE_FAILED,
  METTA_SESSION_NOTE_RETRY,
  METTA_SESSION_SAT_TODAY,
];

/** The static strings plus every focus phrase, flattened for the sweep. */
export const METTA_SESSION_COPY_ENTRIES: readonly string[] = [
  ...STATIC_ENTRIES,
  ...Object.values(METTA_SESSION_HOLD_PROMPTS),
  ...Object.values(METTA_SESSION_PHRASES).flat(),
];
