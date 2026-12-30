/**
 * Navigate to a primary destination through the root stack's ``Tabs`` route.
 *
 * Every caller dispatches ``navigate('Tabs', { screen })`` rather than a
 * tab-scoped ``navigate(name)``: that resolves from any host -- a tab screen
 * bubbles the action up to the parent stack, and a root-stack screen such as
 * ``JournalEntry`` (whose nearest navigator IS the stack) resolves it directly.
 * Each thunk hard-codes a literal screen name because a union-typed ``screen``
 * is not assignable to ``Tabs``'s distributive ``NavigatorScreenParams`` union;
 * one literal per destination matches a single member and type-checks.
 */
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import type { RootTabParamList } from './BottomTabs';
import { landingDestination } from './destinations';
import type { RootStackParamList } from './RootStack';

import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

/** The slice of the root stack's navigation these helpers call. */
export type TabNavigator = Pick<NativeStackNavigationProp<RootStackParamList>, 'navigate'>;

const NAVIGATE_BY_NAME: Readonly<Record<keyof RootTabParamList, (nav: TabNavigator) => void>> = {
  Journal: (nav) => nav.navigate('Tabs', { screen: 'Journal' }),
  Prompts: (nav) => nav.navigate('Tabs', { screen: 'Prompts' }),
  Habits: (nav) => nav.navigate('Tabs', { screen: 'Habits' }),
  Practice: (nav) => nav.navigate('Tabs', { screen: 'Practice' }),
  Course: (nav) => nav.navigate('Tabs', { screen: 'Course' }),
  Map: (nav) => nav.navigate('Tabs', { screen: 'Map' }),
};

/** Open the primary destination ``name``. */
export function navigateToTab(nav: TabNavigator, name: keyof RootTabParamList): void {
  NAVIGATE_BY_NAME[name](nav);
}

/**
 * Go home: the Journal while it is shown, else the first screen still on
 * (#4017). Read from the store at call time, so a screen turned off since the
 * caller rendered is never the target.
 */
export function navigateToLanding(nav: TabNavigator): void {
  navigateToTab(nav, landingDestination(useDepthPreferencesStore.getState()));
}
