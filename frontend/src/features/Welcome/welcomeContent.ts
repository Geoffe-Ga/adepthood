// Editorial copy for the program welcome (issue #836). Kept as data so the
// WelcomeScreen stays a thin composition of ShowcaseCard heroes.

//
// Data only, and importable from plain Node: the browser lane's welcome spec
// reads this file outside the bundler, where an icon library cannot load. A
// pillar's icon is looked up by its name in ``welcomePillarIcons.ts``. The
// screen vocabulary is imported by relative path for the same reason.

import { SCREENS_SETTINGS_NOTE } from '../Depth/screens';

/** The five pillars, by the name each wears in the navigation drawer. */
export type WelcomePillarName = 'Habits' | 'Practice' | 'Course' | 'Journal' | 'Map';

export interface WelcomePillar {
  name: WelcomePillarName;
}

export interface WelcomePanel {
  eyebrow: string;
  title: string;
  body: string;
  pillars?: readonly WelcomePillar[];
  /** Optional privacy reassurance rendered inline beneath the panel body. */
  note?: string;
}

/**
 * Onboarding privacy promise, surfaced inline on the Five-pillars panel so the
 * "you choose your depth" ethos is visible before any entry is written — no
 * extra panel, no gate.
 */
const WELCOME_PRIVACY_NOTE =
  'Your journal is yours — you choose each entry’s privacy, and anything you mark Intimate never leaves for AI.';

/** The five APTITUDE pillars introduced on the second panel. */
export const WELCOME_PILLARS: readonly WelcomePillar[] = [
  { name: 'Habits' },
  { name: 'Practice' },
  { name: 'Course' },
  { name: 'Journal' },
  { name: 'Map' },
];

/** The four swipeable editorial panels, in order. */
export const WELCOME_PANELS: readonly WelcomePanel[] = [
  {
    eyebrow: 'Welcome',
    title: 'Begin the 36-week journey',
    body: 'APTITUDE gives you a place to hear your own words again and ten capacities to practice in daily life. The course runs over thirty-six weeks, slowly enough to make room for living. Take the time you need; the course stays here.',
  },
  {
    eyebrow: 'Five pillars',
    title: 'How the work holds together',
    body: 'Your journal keeps words you can return to for counsel. The other pillars give you ways to put that counsel to work. Choose the parts that serve your days.',
    pillars: WELCOME_PILLARS,
    note: WELCOME_PRIVACY_NOTE,
  },
  {
    eyebrow: 'A week, lived',
    title: 'How a week works',
    body: 'Habits lets you name a habit and record your check-ins. Practice offers grounding exercises and timed sessions. The readings give each capacity a name and something to try. Your journal keeps what you notice; the Map lays out the ten capacities and their course stages.',
  },
  {
    eyebrow: 'Ready',
    title: 'Let’s begin',
    body: 'Next, choose the screens you want to keep. Then press Begin to land on the first of them — your Journal, your daily home, unless you set it aside — and put a first thought on the page. Your journal can be the whole practice. To explore habits, open the Habits tab to name a habit and record your check-ins. You choose your depth.',
  },
] as const;

/** The heading copy of one of the two steps that follow the panels. */
export interface WelcomeStep {
  eyebrow: string;
  title: string;
  body: string;
}

/**
 * The screen chooser (#4017), shown after the last panel: the three features,
 * each with a short pitch and two switches. Every switch starts on.
 */
export const WELCOME_SCREENS_STEP: WelcomeStep = {
  eyebrow: 'Your screens',
  title: 'Choose what you see',
  body: 'Each feature below is a way into the work. Keep what serves your days and set the rest aside; nothing here is final.',
};

/**
 * The same chooser offered once, on its own, to an account that saw the welcome
 * before the chooser existed (#4047 follow-up). Its switches start where the
 * account already has them.
 */
export const RETURNING_SCREENS_STEP: WelcomeStep = {
  eyebrow: 'Something new',
  title: WELCOME_SCREENS_STEP.title,
  body: 'You can now choose which screens Adepthood shows. Keep what serves your days and set the rest aside; nothing here is final.',
};

/**
 * The closing step: says where the choice lives from now on. Its body is the
 * shared Settings note, so it names the Settings section by the same constant
 * Settings renders as that section's title.
 */
export const WELCOME_DONE_STEP: WelcomeStep = {
  eyebrow: 'Ready',
  title: 'Your screens are set',
  body: SCREENS_SETTINGS_NOTE,
};
