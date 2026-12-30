/* eslint-env jest */
/* global describe, it, expect, beforeEach, jest */
import { BottomTabBar } from '@react-navigation/bottom-tabs';
import {
  NavigationContainer,
  type NavigationContainerRef,
  type NavigatorScreenParams,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { BookOpen, Compass, Flower2, NotebookPen, Settings, Sprout } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, type ViewStyle } from 'react-native';

jest.mock('@/features/Journal/NotificationCenterScreen', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('expo-notifications', () => ({
  getPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn().mockResolvedValue({ data: 'token' }),
  scheduleNotificationAsync: jest.fn(),
  cancelScheduledNotificationAsync: jest.fn(),
}));

jest.mock('@/features/Habits/components/GoalModal', () => () => null);
jest.mock('@/features/Habits/components/HabitSettingsModal', () => () => null);
jest.mock('@/features/Habits/components/OnboardingModal', () => () => null);
jest.mock('@/features/Habits/components/ReorderHabitsModal', () => () => null);
jest.mock('@/features/Habits/story/HabitStorySheet', () => ({
  __esModule: true,
  HabitStorySheet: jest.fn(() => null),
}));

// ---------------------------------------------------------------------------
// Depth-preferences store mock — selector-based, mutable per test.
// ---------------------------------------------------------------------------

type MockStoreState = {
  enable_habits: boolean;
  enable_practices: boolean;
  enable_course: boolean;
  enable_sangha: boolean;
  enable_journal: boolean;
  enable_prompts: boolean;
  enable_map: boolean;
};

const DEFAULT_STORE_STATE: MockStoreState = {
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};

let mockStoreState: MockStoreState = { ...DEFAULT_STORE_STATE };

const setMockState = (patch: Partial<MockStoreState>): void => {
  mockStoreState = { ...mockStoreState, ...patch };
};

const mockLoad = jest.fn<Promise<void>, []>(() => Promise.resolve());

jest.mock('@/store/useDepthPreferencesStore', () => ({
  useDepthPreferencesStore: jest.fn((selector: (_s: MockStoreState) => unknown) =>
    selector(mockStoreState),
  ),
  selectEnableHabits: (s: MockStoreState): boolean => s.enable_habits,
  selectEnablePractices: (s: MockStoreState): boolean => s.enable_practices,
  selectEnableCourse: (s: MockStoreState): boolean => s.enable_course,
  selectEnableSangha: (s: MockStoreState): boolean => s.enable_sangha,
  selectEnableJournal: (s: MockStoreState): boolean => s.enable_journal,
  selectEnablePrompts: (s: MockStoreState): boolean => s.enable_prompts,
  selectEnableMap: (s: MockStoreState): boolean => s.enable_map,
  get load() {
    return mockLoad;
  },
}));

// ---------------------------------------------------------------------------
// Auth mock — provides token for load-on-mount assertions.
// ---------------------------------------------------------------------------

// The token the AuthContext mock returns; asserted by the load-on-mount tests.
const mockToken = 'test-auth-token';

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: 'test-auth-token', logout: jest.fn() }),
}));

import BottomTabs, { type RootTabParamList } from '../BottomTabs';
import { NAV_DESTINATIONS } from '../destinations';
import { linking } from '../linking';

import { touchTarget } from '@/design/tokens';
import { settle } from '@/testing/asyncSettle';

// ---------------------------------------------------------------------------
// Reset mutable state between tests.
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreState = { ...DEFAULT_STORE_STATE };
});

// ---------------------------------------------------------------------------
// Original suite — preserved; store mock defaults all-on so they stay green.
// ---------------------------------------------------------------------------

describe('BottomTabs', () => {
  it('renders the settings gear in the header (logout moved to the hub)', () => {
    const { getByTestId } = render(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    expect(getByTestId('open-settings-button')).toBeTruthy();
  });

  it('renders the gear as the lucide Settings icon, not a logout text link', () => {
    const { UNSAFE_getAllByType, queryByText } = render(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    expect(UNSAFE_getAllByType(Settings).length).toBeGreaterThanOrEqual(1);
    expect(queryByText('Logout')).toBeNull();
  });

  it('opens into the Journal tab as the initial route', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    // waitFor: the navigation state commits asynchronously.
    await waitFor(() => {
      expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal');
    });
  });

  it('Journal is the first tab in navigation order', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    // getRootState() exposes routes[] in physical tab order; waitFor lets it commit.
    await waitFor(() => {
      expect(navRef.current?.getRootState()?.routes?.[0]?.name).toBe('Journal');
    });
  });
});

// ---------------------------------------------------------------------------
// Drawer is primary navigation — the bottom tab bar itself must not render.
// ---------------------------------------------------------------------------

describe('BottomTabs — drawer is primary navigation (no tab bar)', () => {
  it('renders no tab bar and no tab-bar icons; the settings gear still renders', () => {
    const { UNSAFE_queryAllByType, getByTestId } = render(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    expect(UNSAFE_queryAllByType(BottomTabBar)).toHaveLength(0);

    for (const Icon of [NotebookPen, Sprout, Flower2, BookOpen, Compass]) {
      expect(UNSAFE_queryAllByType(Icon)).toHaveLength(0);
    }

    expect(getByTestId('open-settings-button')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Conditional ring tabs — store-gated route visibility, asserted on the
// mounted route set rather than on tab-bar icons (no tab bar renders now).
// ---------------------------------------------------------------------------

describe('BottomTabs — conditional ring tabs: all-on regression', () => {
  it('all six routes mount when all ring flags are true', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Habits', 'Practice', 'Course', 'Map']);
    });
  });
});

describe('BottomTabs — conditional ring tabs: enable_habits=false', () => {
  it('route order excludes Habits when enable_habits is false', async () => {
    setMockState({ enable_habits: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Practice', 'Course', 'Map']);
    });
  });
});

describe('BottomTabs — conditional ring tabs: enable_practices=false', () => {
  it('route order excludes Practice when enable_practices is false', async () => {
    setMockState({ enable_practices: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Habits', 'Course', 'Map']);
    });
  });
});

describe('BottomTabs — conditional ring tabs: enable_course=false', () => {
  it('route order excludes Course when enable_course is false', async () => {
    setMockState({ enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Habits', 'Practice', 'Map']);
    });
  });
});

describe('BottomTabs — conditional ring tabs: all three rings off', () => {
  it('route order is Journal/Prompts/Map only when all ring flags are false', async () => {
    setMockState({ enable_habits: false, enable_practices: false, enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Map']);
    });
  });
});

describe('BottomTabs — conditional ring tabs: live enable', () => {
  it('routes include Habits after enable_habits flips from false to true on re-render', async () => {
    setMockState({ enable_habits: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    const { rerender } = render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    // Habits must be absent before the flag flips.
    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).not.toContain('Habits');
    });

    // Flip the flag in the mutable mock state, then re-render the tree.
    act(() => {
      setMockState({ enable_habits: true });
    });

    rerender(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toContain('Habits');
    });
  });
});

describe('BottomTabs — conditional ring tabs: focus-redirect on disable', () => {
  it('navigates to Journal when the focused tab becomes disabled, with no crash', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    const { rerender } = render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    // Navigate to Habits so it is the focused route.
    await settle();
    expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal');

    await act(async () => {
      navRef.current?.navigate('Habits');
    });
    expect(navRef.current?.getCurrentRoute()?.name).toBe('Habits');

    // Now disable Habits in the store and re-render to trigger the redirect effect.
    await act(async () => {
      setMockState({ enable_habits: false });
      rerender(
        <NavigationContainer ref={navRef}>
          <BottomTabs />
        </NavigationContainer>,
      );
    });

    // The component must redirect focus back to Journal, and drop the closed tab.
    expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal');
    const names = navRef.current?.getRootState()?.routes.map((route) => route.name);
    expect(names).not.toContain('Habits');
  });
});

describe('BottomTabs — conditional ring tabs: tab-count invariant', () => {
  it('renders exactly 3 tabs (Journal+Prompts+Map) when all rings are off', async () => {
    setMockState({ enable_habits: false, enable_practices: false, enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    // getRootState().routes[] length equals the number of mounted tabs.
    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      expect(routes).toHaveLength(3);
    });
  });

  it('renders exactly 6 tabs (Journal+Prompts+3 rings+Map) when all rings are on', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      expect(routes).toHaveLength(6);
    });
  });

  it('renders exactly 4 tabs when only enable_habits is true', async () => {
    setMockState({ enable_practices: false, enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      expect(routes).toHaveLength(4);
    });
  });

  it('no Sangha tab exists in routes regardless of store state', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).not.toContain('Sangha');
    });
  });
});

describe('BottomTabs — conditional ring tabs: tab render order', () => {
  it('tab order is [Journal, Prompts, Habits, Practice, Course, Map] when all rings on', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Habits', 'Practice', 'Course', 'Map']);
    });
  });

  it('tab order is [Journal, Prompts, Map] when all rings are off', async () => {
    setMockState({ enable_habits: false, enable_practices: false, enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Map']);
    });
  });

  it('tab order is [Journal, Prompts, Practice, Map] when only practices is enabled', async () => {
    setMockState({ enable_habits: false, enable_course: false });

    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(['Journal', 'Prompts', 'Practice', 'Map']);
    });
  });

  it('mounted route order equals the NAV_DESTINATIONS registry order (all rings on)', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      const names = routes.map((r: { name: string }) => r.name);
      expect(names).toEqual(NAV_DESTINATIONS.map((d) => d.name));
    });
  });
});

describe('BottomTabs — load-on-mount', () => {
  it('calls the store load function with the auth token exactly once on mount', () => {
    render(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(mockLoad).toHaveBeenCalledWith(mockToken);
  });

  it('does not call load again on re-render without unmount', () => {
    const { rerender } = render(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    rerender(
      <NavigationContainer>
        <BottomTabs />
      </NavigationContainer>,
    );

    // Load is mount-only; re-renders must not trigger extra fetches.
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// #2898 — "Send feedback" is part of the shell header on every tab.
// ---------------------------------------------------------------------------

type FeedbackHarnessStack = {
  Tabs: NavigatorScreenParams<RootTabParamList>;
  Feedback: { control?: string } | undefined;
};

const FeedbackStack = createNativeStackNavigator<FeedbackHarnessStack>();

function FeedbackStub(): React.JSX.Element {
  return <Text>Feedback composer stub</Text>;
}

function renderShell(ref: React.RefObject<NavigationContainerRef<FeedbackHarnessStack> | null>) {
  return render(
    <NavigationContainer ref={ref}>
      <FeedbackStack.Navigator>
        <FeedbackStack.Screen name="Tabs" component={BottomTabs} options={{ headerShown: false }} />
        <FeedbackStack.Screen name="Feedback" component={FeedbackStub} />
      </FeedbackStack.Navigator>
    </NavigationContainer>,
  );
}

const ALL_TABS = ['Journal', 'Prompts', 'Habits', 'Practice', 'Course', 'Map'] as const;

describe('BottomTabs — Send feedback in the shell header', () => {
  it('every one of the five tabs carries its own labelled control beside the gear', async () => {
    const navRef = React.createRef<NavigationContainerRef<FeedbackHarnessStack>>();
    const { getAllByTestId, getAllByRole } = renderShell(navRef);

    for (const [visited, tab] of ALL_TABS.entries()) {
      act(() => {
        navRef.current?.navigate('Tabs', { screen: tab });
      });
      await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe(tab));
      // The focused tab's header shows exactly one control, beside exactly one gear...
      expect(getAllByRole('button', { name: 'Send feedback' })).toHaveLength(1);
      expect(getAllByTestId('open-settings-button')).toHaveLength(1);
      // ...and each visited tab mounted a header of its own that carries one.
      expect(getAllByTestId('open-feedback-button', { includeHiddenElements: true })).toHaveLength(
        visited + 1,
      );
    }
  });

  it('is present with every ring off, and after a ring is switched back on', async () => {
    setMockState({ enable_habits: false, enable_practices: false, enable_course: false });
    const navRef = React.createRef<NavigationContainerRef<FeedbackHarnessStack>>();
    const { getAllByTestId, getByTestId, rerender } = renderShell(navRef);
    expect(getByTestId('open-feedback-button')).toBeTruthy();

    act(() => {
      setMockState({ enable_practices: true });
    });
    rerender(
      <NavigationContainer ref={navRef}>
        <FeedbackStack.Navigator>
          <FeedbackStack.Screen
            name="Tabs"
            component={BottomTabs}
            options={{ headerShown: false }}
          />
          <FeedbackStack.Screen name="Feedback" component={FeedbackStub} />
        </FeedbackStack.Navigator>
      </NavigationContainer>,
    );
    act(() => {
      navRef.current?.navigate('Tabs', { screen: 'Practice' });
    });
    await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe('Practice'));
    expect(getByTestId('open-feedback-button')).toBeTruthy();
    expect(getAllByTestId('open-feedback-button', { includeHiddenElements: true })).toHaveLength(2);
  });

  it('meets the touch-target floor and is the quiet (tertiary) variant', () => {
    const navRef = React.createRef<NavigationContainerRef<FeedbackHarnessStack>>();
    const { getByTestId } = renderShell(navRef);

    const style = StyleSheet.flatten(getByTestId('open-feedback-button').props.style) as ViewStyle;
    expect(Number(style.minHeight)).toBeGreaterThanOrEqual(touchTarget.minimum);
    expect(Number(style.minWidth)).toBeGreaterThanOrEqual(touchTarget.minimum);
    expect(style.backgroundColor).toBe('transparent');
    expect(getByTestId('open-feedback-button').props.accessibilityLabel).toBe('Send feedback');
  });

  it('opens the composer carrying only the shell-header token', async () => {
    const navRef = React.createRef<NavigationContainerRef<FeedbackHarnessStack>>();
    const { getByTestId } = renderShell(navRef);

    fireEvent.press(getByTestId('open-feedback-button'));

    await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe('Feedback'));
    expect(navRef.current?.getCurrentRoute()?.params).toEqual({
      control: 'shell.header.send_feedback',
    });
  });
});

describe('BottomTabs — the header title does not squeeze the controls on iOS (review [12])', () => {
  type Instance = ReturnType<ReturnType<typeof render>['getByTestId']>;

  function flat(node: Instance): ViewStyle {
    return (StyleSheet.flatten(node.props.style as ViewStyle) ?? {}) as ViewStyle;
  }

  /** The header's leading slot: a row laid out at flex-start with a marginStart. */
  const isStartSlot = (n: Instance): boolean =>
    typeof n.type === 'string' &&
    flat(n).justifyContent === 'flex-start' &&
    flat(n).flexDirection === 'row' &&
    'marginStart' in flat(n);

  it('left-aligns the tab title, so the start slot does not claim half the bar', () => {
    const navRef = React.createRef<NavigationContainerRef<FeedbackHarnessStack>>();
    const { getByTestId } = renderShell(navRef);

    // The header lays out [start slot][title][end slot]. iOS centres titles by
    // default, and a centred title gives the (empty) start slot the same
    // flexGrow as the end slot -- which is what pushed "Feedback" onto the
    // title at phone widths. Climb from the control to the header row and read
    // its start slot.
    let row: Instance | null = getByTestId('open-feedback-button');
    while (row !== null && row.findAll(isStartSlot).length === 0) row = row.parent;
    if (row === null) throw new Error('header row not found');
    const [start] = row.findAll(isStartSlot);
    expect(start === undefined ? 'missing' : flat(start).flexGrow).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Screen flags (#4017): Journal, Prompts and Map leave navigation too, and the
// landing route follows the first screen still on.
// ---------------------------------------------------------------------------

/** The mounted tab route names, once the navigation state has committed. */
async function mountedRoutes(
  navRef: React.RefObject<NavigationContainerRef<RootTabParamList> | null>,
): Promise<string[]> {
  let names: string[] = [];
  await waitFor(() => {
    const routes = navRef.current?.getRootState()?.routes ?? [];
    names = routes.map((r: { name: string }) => r.name);
    expect(names.length).toBeGreaterThan(0);
  });
  return names;
}

/** The tab shell inside a container whose ref the test reads. */
function shellWith(
  navRef: React.RefObject<NavigationContainerRef<RootTabParamList> | null>,
): React.JSX.Element {
  return (
    <NavigationContainer ref={navRef}>
      <BottomTabs />
    </NavigationContainer>
  );
}

describe('BottomTabs — screen flags (#4017)', () => {
  it.each([
    ['enable_journal', 'Journal'],
    ['enable_prompts', 'Prompts'],
    ['enable_map', 'Map'],
  ] as const)('%s=false removes the %s route', async (flag, route) => {
    setMockState({ [flag]: false });
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    expect(await mountedRoutes(navRef)).not.toContain(route);
  });

  it('lands on the first enabled destination when Journal is off', async () => {
    setMockState({ enable_journal: false, enable_prompts: false });
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();

    render(
      <NavigationContainer ref={navRef}>
        <BottomTabs />
      </NavigationContainer>,
    );

    await waitFor(() => {
      expect(navRef.current?.getCurrentRoute()?.name).toBe('Habits');
    });
  });

  it('moves focus to the first enabled destination when the focused Journal is turned off', async () => {
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();
    const tree = (): React.JSX.Element => shellWith(navRef);
    const { rerender } = render(tree());
    await waitFor(() => {
      expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal');
    });

    act(() => {
      setMockState({ enable_journal: false });
    });
    rerender(tree());

    await waitFor(() => {
      expect(navRef.current?.getCurrentRoute()?.name).toBe('Prompts');
    });
  });

  it('restores a screen when its flag turns back on', async () => {
    setMockState({ enable_map: false });
    const navRef = React.createRef<NavigationContainerRef<RootTabParamList>>();
    const tree = (): React.JSX.Element => shellWith(navRef);
    const { rerender } = render(tree());
    expect(await mountedRoutes(navRef)).not.toContain('Map');

    act(() => {
      setMockState({ enable_map: true });
    });
    rerender(tree());

    await waitFor(() => {
      const routes = navRef.current?.getRootState()?.routes ?? [];
      expect(routes.map((r: { name: string }) => r.name)).toContain('Map');
    });
  });
});

// ---------------------------------------------------------------------------
// #3073 — an address of a screen the person turned off.
// ---------------------------------------------------------------------------

type LinkHarnessStack = {
  Tabs: NavigatorScreenParams<RootTabParamList>;
  PracticeDetail: { practiceId?: number } | undefined;
};

const LinkStack = createNativeStackNavigator<LinkHarnessStack>();

function PracticeDetailStub(): React.JSX.Element {
  return <Text>Practice details stub</Text>;
}

/** Open the app at `path`, through the real linking config and the real tab shell. */
function openAt(path: string) {
  const navRef = React.createRef<NavigationContainerRef<LinkHarnessStack>>();
  const initialState = linking.getStateFromPath?.(path, linking.config);
  render(
    <NavigationContainer ref={navRef} initialState={initialState}>
      <LinkStack.Navigator>
        <LinkStack.Screen name="Tabs" component={BottomTabs} options={{ headerShown: false }} />
        <LinkStack.Screen name="PracticeDetail" component={PracticeDetailStub} />
      </LinkStack.Navigator>
    </NavigationContainer>,
  );
  return navRef;
}

const HIDDEN_SCREEN_ADDRESSES = [
  ['habits', 'enable_habits', 'Habits'],
  ['practice/3', 'enable_practices', 'Practice'],
  ['course/2', 'enable_course', 'Course'],
  ['prompts', 'enable_prompts', 'Prompts'],
  ['map', 'enable_map', 'Map'],
] as const;

describe('BottomTabs — the address of a screen that is off (#3073)', () => {
  it.each(HIDDEN_SCREEN_ADDRESSES)('%s opens the Journal home instead', async (path, flag) => {
    setMockState({ [flag]: false });
    const navRef = openAt(path);

    await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal'));
  });

  it.each(HIDDEN_SCREEN_ADDRESSES)(
    '%s opens its own screen while it is on',
    async (path, _, tab) => {
      const navRef = openAt(path);

      await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe(tab));
    },
  );

  it("goes back to the Journal from a practice's own page while Practice is off", async () => {
    setMockState({ enable_practices: false });
    const navRef = openAt('practices/42');
    await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe('PracticeDetail'));

    act(() => navRef.current?.goBack());

    await waitFor(() => expect(navRef.current?.getCurrentRoute()?.name).toBe('Journal'));
  });
});
