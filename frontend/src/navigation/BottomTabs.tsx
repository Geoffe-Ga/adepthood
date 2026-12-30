// frontend/navigation/BottomTabs.tsx

import { createBottomTabNavigator, type BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Settings } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';

import { FeatureErrorBoundary } from '../components/FeatureErrorBoundary';
import { accent, SPACING, touchTarget } from '../design/tokens';
import type { ChapterHighlightSpan } from '../features/Course/chapterHighlight';
import CourseScreen from '../features/Course/CourseScreen';
import { FEEDBACK_CONTROL_TOKENS } from '../features/Feedback/feedbackControlTokens';
import { openFeedbackComposer } from '../features/Feedback/navigation';
import { SendFeedbackButton } from '../features/Feedback/SendFeedbackButton';
import HabitsScreen from '../features/Habits/HabitsScreen';
import JournalShelfScreen from '../features/Journal/JournalShelfScreen';
import NotificationCenterScreen from '../features/Journal/NotificationCenterScreen';
import MapScreen from '../features/Map/MapScreen';
import PracticeScreen from '../features/Practice/PracticeScreen';

import { landingDestination, visibleDestinations, type NavDestination } from './destinations';
import type { RootStackParamList } from './RootStack';
import { useScreenFlags } from './useScreenFlags';

import { useAuth } from '@/context/AuthContext';
import { load } from '@/store/useDepthPreferencesStore';

export type RootTabParamList = {
  Habits:
    | {
        onboardingIntent?: 'energy-scaffolding';
        onboardingOwner?: number;
        onboardingGeneration?: number;
        onboardingSession?: number;
      }
    | undefined;
  Practice: { stageNumber?: number } | undefined;
  Course:
    | {
        stageNumber?: number;
        /** One-shot request to show this section, replacing any open reader. */
        openSection?: true;
        /** One-shot request to open a specific suggested chapter from its beginning. */
        openReading?: true;
        /** Optional restore hints from a Back-to-reading return. */
        contentId?: number;
        scrollOffset?: number;
        /**
         * One-shot: a promoted quote's passage to open ``contentId`` with
         * chosen (#3659), from the Promoted quotes screen's Open. A span that
         * no longer matches the chapter opens it normally.
         */
        highlightSpan?: ChapterHighlightSpan;
      }
    | undefined;
  Journal: undefined;
  Prompts: undefined;
  Map: undefined;
};

const Tab = createBottomTabNavigator<RootTabParamList>();

/**
 * Wrap a screen component in a ``FeatureErrorBoundary`` so a render crash in
 * one tab leaves the others usable (BUG-FRONTEND-INFRA-019).
 */
function withBoundary<P extends object>(
  name: string,
  Component: React.ComponentType<P>,
): React.ComponentType<P> {
  const Wrapped: React.ComponentType<P> = (props) => (
    <FeatureErrorBoundary name={name}>
      <Component {...props} />
    </FeatureErrorBoundary>
  );
  Wrapped.displayName = `Boundary(${name})`;
  return Wrapped;
}

const HabitsTab = withBoundary('Habits', HabitsScreen);
const PracticeTab = withBoundary('Practice', PracticeScreen);
const CourseTab = withBoundary('Course', CourseScreen);
const JournalTab = withBoundary('Journal', JournalShelfScreen);
const PromptsTab = withBoundary('Prompts', NotificationCenterScreen);
const MapTab = withBoundary('Map', MapScreen);

const SETTINGS_ICON_SIZE = 24;

/**
 * Tab titles sit at the leading edge on every platform. iOS centres them by
 * default, which gives the empty leading slot the same share of the bar as the
 * trailing one; at phone widths the trailing "Send feedback" + Settings cluster
 * then ran into the centred title (#2898 review [12]). Android and the web
 * already left-align, so this changes iOS only.
 */
const HEADER_TITLE_ALIGN = 'left' as const;

/** The single screen-component mapping, keyed by route so registry lookup is total. */
const SCREEN_COMPONENT_BY_NAME: Readonly<
  Record<keyof RootTabParamList, React.ComponentType<object>>
> = {
  Journal: JournalTab,
  Prompts: PromptsTab,
  Habits: HabitsTab,
  Practice: PracticeTab,
  Course: CourseTab,
  Map: MapTab,
};

/** What the shell shows: the visible destinations and the one it lands on. */
interface VisibleDestinations {
  destinations: ReadonlyArray<NavDestination>;
  landing: keyof RootTabParamList;
}

/**
 * The destinations whose screen is on, in ``NAV_DESTINATIONS`` order, and the
 * one the app lands on -- the Journal home unless it was turned off, else the
 * first screen still shown (#4017). Reactive: a store flip re-renders the
 * caller with the route added or removed. Memoised on the six flags so the
 * tab-bar render callback keeps its identity while nothing changes.
 */
const useVisibleDestinations = (): VisibleDestinations => {
  const {
    enable_journal: journal,
    enable_prompts: prompts,
    enable_habits: habits,
    enable_practices: practices,
    enable_course: course,
    enable_map: map,
  } = useScreenFlags();

  return React.useMemo(() => {
    const flags = {
      enable_journal: journal,
      enable_prompts: prompts,
      enable_habits: habits,
      enable_practices: practices,
      enable_course: course,
      enable_map: map,
    };
    return { destinations: visibleDestinations(flags), landing: landingDestination(flags) };
  }, [journal, prompts, habits, practices, course, map]);
};

/**
 * When the focused tab's screen has just been turned off, move focus to the
 * first destination still shown, so a removed screen is never left as the
 * active route -- including the Journal home itself (#4017).
 *
 * Reads the focused route and navigation from the tab navigator's own ``tabBar``
 * props — this hook runs INSIDE ``Tab.Navigator``, so ``props.navigation`` is the
 * tab navigator's helper (not the parent stack's), and no ``useNavigationState``
 * hook is needed. Placing it at the ``BottomTabs`` top level would read the parent
 * stack instead, or throw when no navigator sits above.
 */
const useHiddenScreenRedirect = (props: BottomTabBarProps, visible: VisibleDestinations): void => {
  const focusedRouteName = props.state.routes[props.state.index]?.name;
  const { navigation } = props;
  const { destinations, landing } = visible;
  const focusedIsShown = destinations.some((destination) => destination.name === focusedRouteName);

  React.useEffect(() => {
    if (focusedRouteName && !focusedIsShown) {
      navigation.navigate(landing);
    }
  }, [focusedRouteName, focusedIsShown, landing, navigation]);
};

/**
 * Redirect host, mounted via ``Tab.Navigator``'s ``tabBar`` prop so it lives
 * inside the navigator and can read the focused route from ``props.state``.
 * Renders nothing — the drawer is primary navigation, so no bar is drawn and no
 * bar height is reserved — while the redirect effect stays mounted.
 */
const ScreenAwareTabBar = (props: BottomTabBarProps & { visible: VisibleDestinations }): null => {
  const { visible, ...tabBarProps } = props;
  useHiddenScreenRedirect(tabBarProps, visible);
  return null;
};

/** Fetch the current ring toggles once on mount, keyed off the auth token. */
const useLoadDepthPreferences = (): void => {
  const { token } = useAuth();

  React.useEffect(() => {
    if (token) void load(token);
  }, [token]);
};

interface TabHeaderRightProps {
  onSettings: () => void;
  onFeedback: (origin: React.RefObject<View | null>) => void;
}

/** Header-right gear that opens the Settings hub (#835), hoisted to a stable
 * component so it is not redefined on every ``BottomTabs`` render. Logout now
 * lives inside the hub's Session group, not on the tab header.
 *
 * #2898: "Send feedback" sits before the gear. It is rendered by the shell
 * rather than by any one screen, so every tab -- ring-gated ones included --
 * carries it, and it survives a ring being toggled off and on. */
const TabHeaderRight = ({ onSettings, onFeedback }: TabHeaderRightProps): React.JSX.Element => (
  <View style={styles.headerRow}>
    <SendFeedbackButton onPress={onFeedback} />
    <TouchableOpacity
      onPress={onSettings}
      style={styles.headerButton}
      accessibilityLabel="Open settings"
      accessibilityRole="button"
      testID="open-settings-button"
    >
      <Settings color={accent.primary} size={SETTINGS_ICON_SIZE} />
    </TouchableOpacity>
  </View>
);

/**
 * Application-wide navigation shell. The drawer is the primary way to move
 * between feature areas, so this navigator draws no bottom bar; it hosts the
 * registry-derived screens and the header Settings gear.
 */
const BottomTabs = (): React.JSX.Element => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const visible = useVisibleDestinations();

  useLoadDepthPreferences();

  const openSettings = React.useCallback(() => {
    navigation.navigate('Settings');
  }, [navigation]);

  const openFeedback = React.useCallback(
    (origin: React.RefObject<View | null>) =>
      openFeedbackComposer(navigation, FEEDBACK_CONTROL_TOKENS.shellHeader, origin),
    [navigation],
  );

  const renderHeaderRight = React.useCallback(
    () => <TabHeaderRight onSettings={openSettings} onFeedback={openFeedback} />,
    [openSettings, openFeedback],
  );

  const renderTabBar = React.useCallback(
    (props: BottomTabBarProps) => <ScreenAwareTabBar {...props} visible={visible} />,
    [visible],
  );

  return (
    <Tab.Navigator
      initialRouteName={visible.landing}
      tabBar={renderTabBar}
      screenOptions={{
        headerRight: renderHeaderRight,
        headerTitleAlign: HEADER_TITLE_ALIGN,
        headerTitleContainerStyle: styles.headerTitle,
        headerRightContainerStyle: styles.headerActions,
      }}
    >
      {visible.destinations.map(({ name }) => (
        <Tab.Screen key={name} name={name} component={SCREEN_COMPONENT_BY_NAME[name]} />
      ))}
    </Tab.Navigator>
  );
};

const styles = StyleSheet.create({
  // Reserve the actions' real width before the one-line title takes the rest.
  // Navigation's default zero-basis end slot lets enlarged labels paint over
  // the title even though every button retains its own touch target.
  // The title is also capped at the window width the header last measured, so
  // in a window made wider it stops short; the auto margin hands what it leaves
  // to the actions' leading side and keeps the gear at the bar's right edge.
  headerTitle: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  headerActions: { flexGrow: 0, flexBasis: 'auto', marginStart: 'auto' },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerButton: {
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: SPACING.sm,
  },
});

export default BottomTabs;
