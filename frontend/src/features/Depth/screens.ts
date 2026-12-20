/**
 * The six primary screens a person can show or hide (#4017), grouped the way
 * the first-login chooser and Settings both present them: Journaling (Journal,
 * Prompts), Praxis (Habits, Practice) and APTITUDE (Course, Map).
 *
 * Data only, and importable from plain Node, so the browser lane can read the
 * same copy the app renders. Every screen starts on -- a person opts *out* of a
 * screen, never in -- and at least one always stays on, so there is somewhere
 * to land. The server enforces the same rule (``keeps_a_screen`` in
 * ``backend/src/domain/depth_preferences.py``).
 *
 * The Sangha is a depth but not a screen: its only door lives in Settings, so
 * it is absent here and stays a Settings-only switch.
 */

/** The depth-preferences store field that shows or hides each screen. */
export type ScreenFlag =
  | 'enable_journal'
  | 'enable_prompts'
  | 'enable_habits'
  | 'enable_practices'
  | 'enable_course'
  | 'enable_map';

/** One on/off value per screen. */
export type ScreenFlags = Readonly<Record<ScreenFlag, boolean>>;

/** Stable slug for a screen, used in testIDs (``depth-toggle-<key>``). */
export type ScreenKey = 'journal' | 'prompts' | 'habits' | 'practices' | 'course' | 'map';

/** One screen's switch: its flag, slug, label and what it is good for. */
export interface ScreenToggle {
  flag: ScreenFlag;
  key: ScreenKey;
  /** The label the screen wears in the navigation drawer. */
  label: string;
  /** One line on what the screen offers, read as the switch's hint too. */
  gain: string;
}

/** One primary feature: a short pitch above its two screens. */
export interface ScreenGroup {
  key: 'journaling' | 'praxis' | 'aptitude';
  title: string;
  pitch: string;
  screens: readonly [ScreenToggle, ScreenToggle];
}

/** The three features, in the order both the chooser and Settings show them. */
export const SCREEN_GROUPS: readonly ScreenGroup[] = [
  {
    key: 'journaling',
    title: 'Journaling',
    pitch:
      'Writing is the floor of the work: a place to hear your own words again. Prompts offer a question when you want one.',
    screens: [
      {
        flag: 'enable_journal',
        key: 'journal',
        label: 'Journal',
        gain: 'Write freely and return to your own words for counsel.',
      },
      {
        flag: 'enable_prompts',
        key: 'prompts',
        label: 'Prompts',
        gain: 'Gather the reflection prompts offered to you, to answer when it suits you.',
      },
    ],
  },
  {
    key: 'praxis',
    title: 'Praxis',
    pitch: 'Put what you notice to work in daily life, a little at a time.',
    screens: [
      {
        flag: 'enable_habits',
        key: 'habits',
        label: 'Habits',
        gain: 'Build one habit from one minute a day across three weeks.',
      },
      {
        flag: 'enable_practices',
        key: 'practices',
        label: 'Practice',
        gain: 'Grow a practice from one minute to 45 minutes across the arc.',
      },
    ],
  },
  {
    key: 'aptitude',
    title: 'APTITUDE',
    pitch: 'The program itself: ten capacities, read slowly and mapped across thirty-six weeks.',
    screens: [
      {
        flag: 'enable_course',
        key: 'course',
        label: 'Course',
        gain: 'Explore ten capacities through readings paced by the calendar.',
      },
      {
        flag: 'enable_map',
        key: 'map',
        label: 'Map',
        gain: 'See the ten capacities and their course stages laid out in one place.',
      },
    ],
  },
] as const;

/** Every screen flag, in group order. */
export const SCREEN_FLAGS: readonly ScreenFlag[] = SCREEN_GROUPS.flatMap((group) =>
  group.screens.map((screen) => screen.flag),
);

/** Every screen on: the default for a new account and for a skipped chooser. */
export const ALL_SCREENS_ON: ScreenFlags = {
  enable_journal: true,
  enable_prompts: true,
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_map: true,
};

/** How many of the six screens are on. */
export function enabledScreenCount(flags: ScreenFlags): number {
  return SCREEN_FLAGS.filter((flag) => flags[flag]).length;
}

/** Whether ``flag`` is the only screen still on, and so cannot be turned off. */
export function isLastScreenOn(flags: ScreenFlags, flag: ScreenFlag): boolean {
  return flags[flag] && enabledScreenCount(flags) === 1;
}

/** Shown beneath the one switch that cannot be turned off. */
export const LAST_SCREEN_EXPLANATION =
  'Keep at least one screen on, so there is always somewhere to land.';

/**
 * The Settings section that holds these switches. Its single source: Settings
 * renders this as the section title, and the chooser's closing note names it,
 * so the two cannot drift apart.
 */
export const DEPTHS_SECTION_TITLE = 'Choose your depths';

/** Where to find the switches later, as the UI names it. */
export const DEPTHS_SETTINGS_PATH = `Settings › ${DEPTHS_SECTION_TITLE}`;

/** The closing note: these choices are never final, and here is where they live. */
export const SCREENS_SETTINGS_NOTE =
  `You can turn any of these screens on or off later in ${DEPTHS_SETTINGS_PATH}. ` +
  'The gear at the top of each main screen opens Settings.';
