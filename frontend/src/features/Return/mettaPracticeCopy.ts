/**
 * The Return's weekly practice (#3962): who to send metta to in each week's
 * circle, the basic instructions, and the Return's own refinement for a
 * wandering mind. Drawn from the course's Blue chapters, "The Practice of
 * Blue: Metta Meditation" and "The Return Journey: Five Weeks of Metta".
 *
 * The refinement is the Return's key difference from an ordinary sit: when
 * someone comes to mind, they get a brief round of the phrases, then all
 * beings, then yourself, and then the sit goes back to this week's circle.
 * Every line reads like a wise friend beside you, never a verdict;
 * ``METTA_PRACTICE_COPY_ENTRIES`` flattens them for the balance-not-altitude
 * sweep.
 */

import type { ReturnWeek } from '@/api';

type Focus = ReturnWeek['focus'];

/** The caption over this week's list of who to send metta to. */
export const METTA_PRACTICE_WHOM_LABEL = 'Send metta to';

/**
 * Who each week's circle holds, widening from you to the whole world. Weeks
 * two to four list kinds of people to choose one from; the course's examples.
 */
export const METTA_PRACTICE_PEOPLE: Readonly<Record<Focus, readonly string[]>> = {
  self: ['Yourself, and only yourself, all week'],
  benefactor: [
    'A dear friend',
    'A child',
    'A grandparent',
    'A pet',
    'Anyone your heart opens toward without effort',
  ],
  stranger: [
    'The barista who makes your coffee',
    'A neighbor you wave to',
    "A coworker you've never really considered",
    'Anyone neutral, with no story attached',
  ],
  antagonist: [
    'Someone who hurt you',
    'Someone you envy or resent',
    'Someone you keep arguing with in your head',
    'Start mildly difficult, not with the hardest',
  ],
  all_beings: [
    'All beings, everywhere, without exception',
    'You, held in the same field',
    "Week four's difficult person, too",
  ],
};

/** The caption over the basic instructions. */
export const METTA_PRACTICE_STEPS_LABEL = 'How to sit';

/** Basic metta, in the order a sit unfolds. */
export const METTA_PRACTICE_STEPS: readonly string[] = [
  'Sit comfortably. Close your eyes or soften your gaze, and let a few slow breaths settle you.',
  "Bring this week's circle to mind, as clearly as you can.",
  'Silently repeat the phrases, slowly, letting each one land before the next.',
  "Don't force the feeling. If the words feel flat, offer them anyway, the way you'd leave food out for a frightened animal.",
  'When the bell rings, rest a moment before you rise.',
];

/** The caption over the come-to-mind guidance. */
export const METTA_PRACTICE_COME_TO_MIND_LABEL = 'When someone comes to mind';

const PERSON_OF_THE_WEEK = 'your person of the week';

/** Where a sit goes back to after a digression, by week. */
const HOME: Readonly<Record<Focus, string>> = {
  self: 'yourself',
  benefactor: PERSON_OF_THE_WEEK,
  stranger: PERSON_OF_THE_WEEK,
  antagonist: PERSON_OF_THE_WEEK,
  all_beings: 'all beings',
};

/** The widening after the digression's own round, ending back home. */
function widenThenReturn(focus: Focus): string {
  if (focus === 'self') return 'Then all beings, and go back to yourself.';
  if (focus === 'all_beings') return 'Then yourself, and go back to all beings.';
  return `Then all beings, then yourself, and go back to ${PERSON_OF_THE_WEEK}.`;
}

/**
 * The Return's refinement for a wandering mind: meet whoever surfaced with one
 * brief round of the phrases, widen, and go back to this week's circle.
 */
export function mettaComeToMind(focus: Focus): string {
  return [
    'Your mind will wander; be glad you noticed, because noticing is the practice. If someone comes to mind, a face or a memory, give them one brief round of the phrases: May you be safe, happy, healthy, and live with ease.',
    widenThenReturn(focus),
    'Let idle drift go; this is for the ones that carry a charge.',
  ].join(' ');
}

/** The one line beside the running timer, so the refinement is at hand mid-sit. */
export function mettaComeToMindReminder(focus: Focus): string {
  return `Someone came to mind? Offer them a round, then go back to ${HOME[focus]}.`;
}

const ALL_FOCI = Object.keys(HOME) as Focus[];

/** Every user-facing string, flattened for the balance-not-altitude sweep. */
export const METTA_PRACTICE_COPY_ENTRIES: readonly string[] = [
  METTA_PRACTICE_WHOM_LABEL,
  METTA_PRACTICE_STEPS_LABEL,
  METTA_PRACTICE_COME_TO_MIND_LABEL,
  ...Object.values(METTA_PRACTICE_PEOPLE).flat(),
  ...METTA_PRACTICE_STEPS,
  ...ALL_FOCI.map(mettaComeToMind),
  ...ALL_FOCI.map(mettaComeToMindReminder),
];
