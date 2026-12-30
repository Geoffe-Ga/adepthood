/**
 * The six screen flags (#4017), each subscribed narrowly, so a surface that
 * lists destinations re-renders the instant one is turned on or off. The tab
 * navigator and the drawer both read this one hook, so they cannot disagree
 * about which screens are shown.
 */
import type { ScreenFlag, ScreenFlags } from '@/features/Depth/screens';
import {
  type DepthPreferencesStoreState,
  selectEnableCourse,
  selectEnableHabits,
  selectEnableJournal,
  selectEnableMap,
  selectEnablePractices,
  selectEnablePrompts,
  useDepthPreferencesStore,
} from '@/store/useDepthPreferencesStore';

export function useScreenFlags(): ScreenFlags {
  return {
    enable_journal: useDepthPreferencesStore(selectEnableJournal),
    enable_prompts: useDepthPreferencesStore(selectEnablePrompts),
    enable_habits: useDepthPreferencesStore(selectEnableHabits),
    enable_practices: useDepthPreferencesStore(selectEnablePractices),
    enable_course: useDepthPreferencesStore(selectEnableCourse),
    enable_map: useDepthPreferencesStore(selectEnableMap),
  };
}

/**
 * Whether one screen is shown, subscribed narrowly. For a door into another
 * screen -- a link, a button -- that must disappear with the screen it opens.
 */
export function useScreenEnabled(flag: ScreenFlag): boolean {
  return useDepthPreferencesStore((state: DepthPreferencesStoreState) => state[flag]);
}
