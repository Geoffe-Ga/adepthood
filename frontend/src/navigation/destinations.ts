/**
 * The ordered registry of primary navigation destinations. The in-app navigation
 * drawer consumes it today; the tab bar is migrated onto it in a later step so
 * both surfaces draw from one source of truth. It fixes the order — Journal first,
 * the three optional depth rings in the middle, Map last — so a route added or
 * reordered here moves every consuming surface in lockstep.
 *
 * Since #4017 every destination is tied to the screen flag that shows or hides
 * it, so any of the six can leave navigation; at least one always stays on.
 */
import {
  Bell,
  BookOpen,
  Compass,
  Flower2,
  NotebookPen,
  Sprout,
  type LucideIcon,
} from 'lucide-react-native';

import type { RootTabParamList } from './BottomTabs';

import type { ScreenFlag, ScreenFlags } from '@/features/Depth/screens';

/** One primary navigation destination: its route, label, icon, and screen flag. */
export interface NavDestination {
  /** Tab route name this destination navigates to. */
  name: keyof RootTabParamList;
  /** Human-readable row/tab label. */
  label: string;
  /** Live lucide icon component for the destination. */
  icon: LucideIcon;
  /** The depth-preferences flag that must be on for this destination to show. */
  flag: ScreenFlag;
}

/**
 * Every primary destination in the fixed nav order. Journal leads and Map
 * trails; Habits, Practice, and Course sit between them. Each is tied to the
 * screen flag that governs whether it is shown.
 */
export const NAV_DESTINATIONS: ReadonlyArray<NavDestination> = [
  { name: 'Journal', label: 'Journal', icon: NotebookPen, flag: 'enable_journal' },
  { name: 'Prompts', label: 'Prompts', icon: Bell, flag: 'enable_prompts' },
  { name: 'Habits', label: 'Habits', icon: Sprout, flag: 'enable_habits' },
  { name: 'Practice', label: 'Practice', icon: Flower2, flag: 'enable_practices' },
  { name: 'Course', label: 'Course', icon: BookOpen, flag: 'enable_course' },
  { name: 'Map', label: 'Map', icon: Compass, flag: 'enable_map' },
];

/** The home a fresh session opens on while it is shown. */
export const HOME_DESTINATION: keyof RootTabParamList = 'Journal';

/** The destinations whose screen is on, in registry order. */
export function visibleDestinations(flags: ScreenFlags): ReadonlyArray<NavDestination> {
  return NAV_DESTINATIONS.filter((destination) => flags[destination.flag]);
}

/**
 * Where the app lands: the first destination still shown, which is the Journal
 * home unless it was turned off. The server never lets every screen go off; if
 * a state ever said so, the Journal is the safest place to stand.
 */
export function landingDestination(flags: ScreenFlags): keyof RootTabParamList {
  return visibleDestinations(flags)[0]?.name ?? HOME_DESTINATION;
}
