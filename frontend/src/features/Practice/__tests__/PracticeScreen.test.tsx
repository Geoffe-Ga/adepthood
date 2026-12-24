/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-env jest */
import { jest, describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore, type ReactElement } from 'react';
import { Animated, Modal, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

import type {
  FrequencyResponse,
  PracticeCreatePayload,
  PracticeItem,
  PracticeStoryResponse,
  UserPractice,
} from '../../../api';
import { installSessionTokenGetter } from '../../../api/sessionToken';
import { motion } from '../../../design/tokens';
import type { Habit } from '../../../features/Habits/Habits.types';
import { habitManager } from '../../../features/Habits/services/habitManager';
import * as reducedMotion from '../../../hooks/useReducedMotion';
import { TAB_CROSSFADE_LIFETIME_MS } from '../../../hooks/useTabCrossFade';
import { FADE_COVER_LIFETIME_MS } from '../../../hooks/useThresholdFade';
import { tabParamsFromPath } from '../../../navigation/__tests__/deepLinkTestKit';
import { recordRecentPractice } from '../../../storage/recentPracticesStorage';
import { getActiveUser, setActiveUser } from '../../../storage/userScope';
import { useHabitStore } from '../../../store/useHabitStore';
import { useProgramStore } from '../../../store/useProgramStore';
import * as accessibilityFocus from '../../../utils/accessibilityFocus';
import { storyFixture } from '../testSupport/practiceStoryFixture';

import { settle } from '@/testing/asyncSettle';
import '@/testing/loadReactNative';

// PracticeScreen reads useSafeAreaInsets; stub it with non-zero insets (no
// SafeAreaProvider in tests) so the safe-area padding is observable.
// No Return runs here: the tab plays the person's own practice (#3973). The
// Return's branch has its own suite, PracticeScreenReturn.test.tsx.
jest.mock('@/features/Return/useReturnPractice', () => ({
  useReturnPractice: () => ({
    loaded: true,
    arc: null,
    week: null,
    satToday: false,
    recordSit: () => Promise.resolve(),
  }),
}));

jest.mock('react-native-safe-area-context', () => {
  const ReactMod = require('react');
  const passthrough = ({ children }: { children: unknown }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children);
  return {
    SafeAreaProvider: passthrough,
    SafeAreaView: passthrough,
    useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
  };
});

const samplePractice = (overrides: Partial<PracticeItem> = {}): PracticeItem => ({
  id: 1,
  stage_number: 1,
  name: 'Breath Awareness',
  description: 'Focus on the breath to develop concentration.',
  instructions: 'Sit comfortably and focus on your breathing.',
  default_duration_minutes: 10,
  approved: true,
  mode: 'meditation_timer',
  mode_config: { mode: 'meditation_timer', duration_minutes: 10 },
  ...overrides,
});

const sampleUserPractice = (overrides: Partial<UserPractice> = {}): UserPractice => ({
  id: 10,
  practice_id: 1,
  stage_number: 1,
  start_date: '2026-04-12',
  end_date: null,
  ...overrides,
});

const sampleFrequency: FrequencyResponse = {
  stage_number: 1,
  color: 'Beige',
  aspect: 'Body',
  practice_name: 'Breath Awareness',
  practice_id: 1,
  user_practice_id: 10,
  banner_text: 'You are in the Beige frequency of APTITUDE.',
};

const mockPracticesList = (jest.fn() as any).mockResolvedValue([samplePractice()]);
const mockUserPracticesList = (jest.fn() as any).mockResolvedValue([]);
const mockUserPracticesCreate = (jest.fn() as any).mockResolvedValue(sampleUserPractice());
let mockHabitToken: string | undefined;
const mockUserPracticesLinkHabit = jest.fn() as any;
const mockUserPracticesCustomize = (jest.fn() as any).mockResolvedValue(sampleUserPractice());
const mockPracticeSessionsCreate = (jest.fn() as any).mockResolvedValue({
  id: 100,
  user_practice_id: 10,
  duration_minutes: 10,
  timestamp: '2026-04-12T10:30:00Z',
  reflection: null,
  mode: 'meditation_timer',
  mode_metadata: null,
  completed: true,
  insight: null,
});
const mockWeekCount = (jest.fn() as any).mockResolvedValue({ count: 2 });
const mockInsights = (jest.fn() as any).mockRejectedValue(new Error('insights unavailable'));
const mockFrequency = (jest.fn() as any).mockResolvedValue(sampleFrequency);
// The detail overlay (#2451) loads one practice and, once it resolves, the
// caller's lifetime totals for it; both are typed so a wrong shape fails tsc.
const mockPracticesGet = jest.fn<(id: number) => Promise<PracticeItem>>();
const mockPracticesCreate = jest.fn<(payload: PracticeCreatePayload) => Promise<PracticeItem>>();
const mockPracticeSessionsStory =
  jest.fn<(userPracticeId: number) => Promise<PracticeStoryResponse>>();
const mockPopToTop = jest.fn<() => void>();

jest.mock('../../../api', () => ({
  captureSessionToken: () => mockHabitToken,
  practices: {
    listAll: (...args: unknown[]) => mockPracticesList(...args),
    get: (...args: [number]) => mockPracticesGet(...args),
    create: (...args: [PracticeCreatePayload]) => mockPracticesCreate(...args),
  },
  userPractices: {
    create: (...args: unknown[]) => mockUserPracticesCreate(...args),
    list: (...args: unknown[]) => mockUserPracticesList(...args),
    customize: (...args: unknown[]) => mockUserPracticesCustomize(...args),
    linkHabit: (...args: unknown[]) => mockUserPracticesLinkHabit(...args),
  },
  practiceSessions: {
    create: (...args: unknown[]) => mockPracticeSessionsCreate(...args),
    weekCount: (...args: unknown[]) => mockWeekCount(...args),
    insights: (...args: unknown[]) => mockInsights(...args),
    story: (...args: [number]) => mockPracticeSessionsStory(...args),
  },
  frequency: {
    current: (...args: unknown[]) => mockFrequency(...args),
  },
}));

// The share sheet the detail overlay can open lists its links; it has no
// links to show here, and must not reach for a network in a unit test.
jest.mock('../../../api/practiceShare', () => ({
  practiceShare: { list: () => Promise.resolve([]) },
}));

jest.mock('../../../context/AuthContext', () => {
  const credential = jest.requireActual<{ captureSessionToken: () => string | undefined }>(
    '../../../api/sessionToken',
  );
  return {
    useAuth: () => ({
      token: credential.captureSessionToken() ?? null,
      authStatus: 'authenticated',
      userTimezone: 'UTC',
      userTimezoneReady: true,
    }),
  };
});

const mockNavigate = jest.fn();
const mockRootNavigate = jest.fn();
const mockGoBack = jest.fn();
const mockRouteParams: Record<string, unknown> = {};
// PracticeScreen installs its header-left drawer toggle through
// useAppNavigation (useScreenDrawer), which calls navigation.setOptions in a
// layout effect on every mount -- without this mock every existing test below
// would crash reading setOptions off an undefined navigation object. The store
// relays the installed headerLeft into the same render tree as the screen so
// the Modal-based drawer opens in-tree and its rows are pressable.
const headerLeftStore: {
  current: (() => ReactElement) | undefined;
  listeners: Set<() => void>;
} = { current: undefined, listeners: new Set() };
const mockSetOptions = jest.fn((opts: { headerLeft?: () => ReactElement }) => {
  headerLeftStore.current = opts.headerLeft;
  headerLeftStore.listeners.forEach((listener) => listener());
});
jest.mock('../../../navigation/hooks', () => ({
  useAppNavigation: () => ({ navigate: mockNavigate, setOptions: mockSetOptions }),
  useAppRoute: () => ({ key: 'Practice-test', name: 'Practice', params: mockRouteParams }),
}));

// Captured focus callbacks so tests can simulate the screen regaining focus
// (e.g. returning from the catalog after picking a practice).
const mockFocusCallbacks: Array<() => void | (() => void)> = [];

// The "Browse all practices" button navigates via the stack-typed useNavigation
// (Catalog is a pushed RootStack route, not a tab). ``useFocusEffect`` is stubbed
// to run the callback on mount and to expose it for manual re-triggering.
jest.mock('@react-navigation/native', () => {
  const reactMod = jest.requireActual('react') as {
    useEffect: (_cb: () => undefined | (() => void), _deps: unknown[]) => void;
  };
  return {
    ...(jest.requireActual('@react-navigation/native') as object),
    useNavigation: () => ({
      navigate: mockRootNavigate,
      goBack: mockGoBack,
      popToTop: mockPopToTop,
    }),
    useRoute: () => ({ key: 'Practice-test', name: 'Practice', params: mockRouteParams }),
    useFocusEffect: (cb: () => void | (() => void)) => {
      reactMod.useEffect(() => {
        mockFocusCallbacks.push(cb);
        const cleanup = cb();
        return () => {
          const index = mockFocusCallbacks.indexOf(cb);
          if (index >= 0) mockFocusCallbacks.splice(index, 1);
          if (typeof cleanup === 'function') cleanup();
        };
      }, [cb]);
    },
  };
});

jest.mock('expo-audio', () => ({
  // expo-audio's createAudioPlayer is SYNCHRONOUS -- it returns a player and
  // loads in the background, where expo-av's createAsync returned a promise.
  // Restarting a cue is seekTo(0) then play(); there is no replayAsync.
  createAudioPlayer: jest.fn(() => ({
    seekTo: jest.fn(() => Promise.resolve()),
    play: jest.fn(),
    remove: jest.fn(),
  })),
  // The adapter asks for playback in silent mode once per app session. This
  // factory replaces the module wholesale, so a missing key is a TypeError at
  // adapter construction rather than a silently absent call.
  setAudioModeAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: (jest.fn() as any).mockResolvedValue(undefined),
  deactivateKeepAwake: jest.fn(),
  useKeepAwake: jest.fn(),
}));

jest.mock('expo-haptics', () => ({
  impactAsync: (jest.fn() as any).mockResolvedValue(undefined),
  selectionAsync: (jest.fn() as any).mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));

const {
  render,
  waitFor,
  fireEvent,
  act,
  within,
  cleanup,
} = require('@testing-library/react-native');

const { LOG_WINDOW_REFUSED_COPY } = require('../components/LogPracticeSessionSheet');
const PracticeScreen = require('../PracticeScreen').default;
const testToken = (owner: number) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: String(owner), exp: 4102444800 })).toString('base64url')}.test`;
beforeEach(() => {
  setActiveUser(1);
  installSessionTokenGetter(() => {
    const owner = getActiveUser();
    return owner === null ? null : testToken(owner);
  });
});
afterEach(() => {
  installSessionTokenGetter(null);
  setActiveUser(null);
});

/** The glyph fronting the dark empty state (PracticeScreen's ``EMPTY_GLYPH``). */

const subscribeHeaderLeft = (onChange: () => void): (() => void) => {
  headerLeftStore.listeners.add(onChange);
  return () => headerLeftStore.listeners.delete(onChange);
};

// Renders the screen's headerLeft toggle in the same tree as the screen, so the
// drawer opens in-tree and its rows are pressable.
const PracticeScreenWithHeader = ({ habitBindings }: { habitBindings?: any }): ReactElement => {
  const headerLeft = useSyncExternalStore(subscribeHeaderLeft, () => headerLeftStore.current);
  return (
    <>
      {headerLeft === undefined ? null : headerLeft()}
      <PracticeScreen habitBindings={habitBindings} />
    </>
  );
};

/** A rendered node, as far as the ancestry walks below need one. */
interface TreeNode {
  parent: TreeNode | null;
}

/** Whether ``ancestor`` sits anywhere above ``node`` in the rendered tree. */
const hasAncestor = (node: TreeNode, ancestor: TreeNode): boolean => {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
};

interface CapturedTiming {
  value: Animated.Value;
  config: Animated.TimingAnimationConfig;
  start: jest.Mock<(cb?: Animated.EndCallback) => void>;
  stop: jest.Mock<() => void>;
  /** Report completion the way the animation driver would. */
  end: (finished: boolean) => void;
}

/**
 * Stub ``Animated.timing`` from here on with animations that never advance by
 * themselves, so a test decides when (and whether) a fade completes.
 */
function captureTimings(): CapturedTiming[] {
  const calls: CapturedTiming[] = [];
  jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
    let callback: Animated.EndCallback | undefined;
    const entry: CapturedTiming = {
      value: value as Animated.Value,
      config,
      start: jest.fn((cb?: Animated.EndCallback) => {
        callback = cb;
      }),
      stop: jest.fn(),
      end: (finished) => callback?.({ finished }),
    };
    calls.push(entry);
    return entry as unknown as Animated.CompositeAnimation;
  });
  return calls;
}

/** The tab cross-fade's own timings: the two that run over ``motion.threshold``. */
const crossFades = (timings: readonly CapturedTiming[]): CapturedTiming[] =>
  timings.filter((timing) => timing.config.duration === motion.threshold);

/** Complete every captured cross-fade, as the driver would at the end of a flip. */
const finishCrossFades = (timings: readonly CapturedTiming[]): void => {
  act(() => {
    for (const timing of crossFades(timings)) {
      if (timing.config.toValue === 1) timing.end(true);
    }
  });
};

interface ModeFixture {
  label: string;
  practice: PracticeItem;
  mountTestId: string;
}

const modeFixtures: ModeFixture[] = [
  {
    label: 'meditation_timer',
    practice: samplePractice({
      id: 11,
      mode: 'meditation_timer',
      mode_config: { mode: 'meditation_timer', duration_minutes: 10 },
    }),
    mountTestId: 'meditation-timer-view',
  },
  {
    label: 'count_up',
    practice: samplePractice({
      id: 12,
      mode: 'count_up',
      mode_config: { mode: 'count_up' },
    }),
    mountTestId: 'count-up-timer-view',
  },
  {
    label: 'metronome',
    practice: samplePractice({
      id: 13,
      mode: 'metronome',
      mode_config: {
        mode: 'metronome',
        bpm: 60,
        timer: { mode: 'meditation_timer', duration_minutes: 5 },
      },
    }),
    mountTestId: 'metronome-view',
  },
  {
    label: 'interval_bell',
    practice: samplePractice({
      id: 14,
      mode: 'interval_bell',
      mode_config: {
        mode: 'interval_bell',
        duration_minutes: 10,
        interval_minutes: 2,
        bell_tone: 'tibetan_bell',
      },
    }),
    mountTestId: 'interval-bell-view',
  },
  {
    label: 'rep_counter',
    practice: samplePractice({
      id: 15,
      mode: 'rep_counter',
      mode_config: { mode: 'rep_counter', target_reps: 108, unit_label: 'beads' },
    }),
    mountTestId: 'rep-counter-view',
  },
  {
    label: 'sense_grounding',
    practice: samplePractice({
      id: 16,
      mode: 'sense_grounding',
      mode_config: {
        mode: 'sense_grounding',
        prompts: [
          { sense: 'sight', label: 'five sights' },
          { sense: 'touch', label: 'four touches' },
          { sense: 'hearing', label: 'three sounds' },
          { sense: 'smell', label: 'two scents' },
          { sense: 'taste', label: 'one taste' },
        ],
      },
    }),
    mountTestId: 'sense-grounding-view',
  },
  {
    label: 'tallied_grounding',
    practice: samplePractice({
      id: 18,
      mode: 'tallied_grounding',
      mode_config: {
        mode: 'tallied_grounding',
        rounds: 3,
        categories: [
          { key: 'squares', label: 'a square', target_count: 3 },
          { key: 'triangles', label: 'a triangle', target_count: 3 },
          { key: 'circles', label: 'a circle', target_count: 3 },
        ],
      },
    }),
    mountTestId: 'tallied-grounding-view',
  },
  {
    label: 'tarot',
    practice: samplePractice({
      id: 17,
      mode: 'tarot',
      mode_config: { mode: 'tarot', deck: 'major_arcana', per_card_minutes: 5 },
    }),
    mountTestId: 'tarot-meditation-view',
  },
];

describe('PracticeScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFocusCallbacks.length = 0;
    mockPracticesList.mockResolvedValue([samplePractice()]);
    mockUserPracticesList.mockResolvedValue([]);
    mockWeekCount.mockResolvedValue({ count: 2 });
    mockInsights.mockRejectedValue(new Error('insights unavailable'));
    mockFrequency.mockResolvedValue(sampleFrequency);
    mockUserPracticesCreate.mockResolvedValue(sampleUserPractice());
    mockNavigate.mockClear();
    mockSetOptions.mockClear();
    mockRootNavigate.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('shows loading indicator initially', async () => {
    mockPracticesList.mockReturnValue(new Promise(() => {}));
    mockUserPracticesList.mockReturnValue(new Promise(() => {}));
    mockInsights.mockReturnValue(new Promise(() => {}));
    mockWeekCount.mockReturnValue(new Promise(() => {}));
    mockFrequency.mockReturnValue(new Promise(() => {}));
    const { getByTestId } = render(<PracticeScreen />);
    expect(getByTestId('practice-loading')).toBeTruthy();
    // The screen-level shell owns the top inset; the loading leaf keeps only the bottom.
    const { StyleSheet } = require('react-native');
    expect(getByTestId('practice-screen-safe-area')).toHaveStyle({ paddingTop: 47 });
    const loadingFlat = StyleSheet.flatten(getByTestId('practice-loading').props.style);
    expect(loadingFlat.paddingBottom).toBe(34);
    expect(loadingFlat.paddingTop).not.toBe(47);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('renders the minimal empty state when the user has no active practice', async () => {
    const { getByTestId, getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('practice-empty-state')).toBeTruthy();
      expect(getByText('No practice set for this stage yet.')).toBeTruthy();
      expect(getByTestId('browse-catalog-button')).toBeTruthy();
    });
    // The shell owns the top inset once; the empty leaf keeps only the bottom.
    const { StyleSheet } = require('react-native');
    expect(getByTestId('practice-screen-safe-area')).toHaveStyle({ paddingTop: 47 });
    const emptyFlat = StyleSheet.flatten(getByTestId('practice-empty-state').props.style);
    expect(emptyFlat.paddingBottom).toBe(34);
    expect(emptyFlat.paddingTop).not.toBe(47);
    // The glyph is decoration: hidden on every platform, the web's aria-hidden included (#3009).
    const { Flower2 } = require('lucide-react-native');
    const glyph = within(getByTestId('practice-empty-state')).UNSAFE_getByType(Flower2);
    expect(glyph.props['aria-hidden']).toBe(true);
    expect(glyph.props.accessibilityElementsHidden).toBe(true);
    expect(glyph.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('empty-state "Browse practices" flips to the Catalog tab in place, without a push', async () => {
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());
    const timings = captureTimings();

    await act(async () => {
      fireEvent.press(getByTestId('browse-catalog-button'));
    });

    await waitFor(() => expect(getByTestId('practice-catalog-screen')).toBeTruthy());
    // The flip cross-fades (#1952); once it completes the empty state is gone.
    finishCrossFades(timings);
    expect(queryByTestId('practice-empty-state', { includeHiddenElements: true })).toBeNull();
    expect(mockRootNavigate).not.toHaveBeenCalled();
  });

  it('shows error state when the load fails', async () => {
    mockPracticesList.mockRejectedValue(new Error('Network error'));
    const { getByTestId, getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('practice-error')).toBeTruthy();
      expect(getByText(/couldn't load your practices/i)).toBeTruthy();
    });
    // The shell owns the top inset once; the error leaf keeps only the bottom.
    const { StyleSheet } = require('react-native');
    expect(getByTestId('practice-screen-safe-area')).toHaveStyle({ paddingTop: 47 });
    const errorFlat = StyleSheet.flatten(getByTestId('practice-error').props.style);
    expect(errorFlat.paddingBottom).toBe(34);
    expect(errorFlat.paddingTop).not.toBe(47);
  });

  it('titles the identity header with the effective ritual name when a practice is selected', async () => {
    mockUserPracticesList.mockResolvedValue([
      sampleUserPractice({ custom_name: 'Morning Sit', effective_name: 'Morning Sit' }),
    ]);
    const { getByTestId, queryByTestId, queryByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('practice-identity-header')).toBeTruthy();
      expect(getByTestId('meditation-timer-view')).toBeTruthy();
    });
    // The headline is the user's effective (customized) name for their copy,
    // exactly -- not the catalog base name it was copied from, and not both.
    expect(getByTestId('practice-identity-title')).toHaveTextContent(/^Morning Sit$/);
    expect(queryByText('Breath Awareness')).toBeNull();
    expect(queryByTestId('practice-identity-ritual-name')).toBeNull();
    const pencil = getByTestId('practice-customize-pencil');
    expect(pencil.props.accessibilityRole).toBe('button');
    expect(pencil.props.accessibilityLabel).toBe('Customize this ritual');
    // The old SessionCard header band (name + gear) is retired.
    expect(queryByTestId('active-practice-header-band')).toBeNull();
    expect(queryByTestId('active-practice-name')).toBeNull();
    expect(queryByTestId('active-practice-configure')).toBeNull();
    expect(queryByText('Adjust')).toBeNull();
  });

  // #2958: the route params come from the real linking config, exactly as a
  // ``/practice/<n>`` deep link delivers them -- not a hand-written number.
  describe('opened through a /practice/:stageNumber deep link', () => {
    afterEach(() => {
      delete mockRouteParams.stageNumber;
    });

    it.each([1, 3])('shows the adopted stage-%i practice, not the empty state', async (stage) => {
      Object.assign(mockRouteParams, tabParamsFromPath(`practice/${stage}`, 'Practice'));
      mockUserPracticesList.mockResolvedValue([sampleUserPractice({ stage_number: stage })]);
      const { getByTestId, queryByText } = render(<PracticeScreen />);
      await waitFor(() => expect(getByTestId('practice-identity-title')).toBeTruthy());
      expect(getByTestId('ritual-start')).toBeTruthy();
      expect(queryByText('No practice set for this stage yet.')).toBeNull();
      expect(mockPracticesList).toHaveBeenCalledWith(
        expect.objectContaining({ stageNumber: stage }),
      );
    });
  });

  it('renders the threshold ground-fade overlay on the shell without blocking touches', async () => {
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());
    expect(getByTestId('practice-ground-fade').props.pointerEvents).toBe('none');
  });

  it('never leaves the ground fade resting opaque over the player', async () => {
    // A frameless timing stub stands in for a driver that never advances, so
    // only the hook's own floor can lift the cover off the player.
    jest.useFakeTimers();
    const { Animated } = require('react-native');
    jest.spyOn(Animated, 'timing').mockReturnValue({ start: jest.fn(), stop: jest.fn() });
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    const { StyleSheet } = require('react-native');
    const fadeOpacity = (): number =>
      StyleSheet.flatten(getByTestId('practice-ground-fade').props.style).opacity;
    expect(fadeOpacity()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(FADE_COVER_LIFETIME_MS);
    });

    expect(fadeOpacity()).toBe(0);
  });

  it('renders the session flat on the dark ground with no bottom fade', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(queryByTestId('bottom-fade')).toBeNull();
  });

  it('renders an active custom (draft) practice by including own drafts in the catalogue fetch', async () => {
    // A user-created practice is an unapproved draft: the backend lets its
    // author select it (POST /user-practices/ succeeds), but the approved-only
    // practices list omits it. The screen must fetch with includeMine so the
    // active row's practice resolves — otherwise the saved selection falls
    // into the "No practice yet" empty state (custom-practices selection bug).
    const draft = samplePractice({
      id: 42,
      name: 'My Custom Sit',
      approved: false,
    });
    mockPracticesList.mockImplementation((options: unknown) => {
      const includeMine =
        typeof options === 'object' &&
        options !== null &&
        (options as { includeMine?: boolean }).includeMine === true;
      return Promise.resolve(includeMine ? [samplePractice(), draft] : [samplePractice()]);
    });
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ practice_id: 42 })]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(queryByTestId('practice-empty-state')).toBeNull();
  });

  it('wraps the running session mode view in the umber SessionSurface', async () => {
    // The active session provides the full-bleed umber surface to the mode
    // view, so the interior blends into the dark player ground (#1905).
    const { StyleSheet } = require('react-native');
    const { showcase } = require('../../../design/tokens');
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('meditation-timer-view')).toBeTruthy());
    const ground = StyleSheet.flatten(getByTestId('meditation-timer-view').props.style);
    expect(ground.backgroundColor).toBe(showcase.canvas);
  });

  it('reflects a practice selected elsewhere once the screen regains focus', async () => {
    // The Practice tab stays mounted while the user pushes to the catalog to
    // pick a practice. The selection saves there; on returning, a silent
    // focus-refresh must re-read it so the screen stops showing the empty state.
    mockUserPracticesList
      .mockResolvedValueOnce([]) // initial mount: nothing selected yet
      .mockResolvedValue([sampleUserPractice()]); // after focus: now selected
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    await act(async () => {
      mockFocusCallbacks.forEach((cb) => cb());
      await Promise.resolve();
    });

    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(queryByTestId('practice-empty-state')).toBeNull();
  });

  it('retires the "Begin a session" showcase hero from the player', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId, queryByText } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    // The whole screen is now the dark player; the engine's own Begin control
    // (ritual-start) still drives idle → running unchanged.
    expect(queryByTestId('practice-begin-hero')).toBeNull();
    expect(queryByText('Begin a session')).toBeNull();
    expect(getByTestId('ritual-start')).toBeTruthy();
  });

  it('begins the session from the unchanged engine start control', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    // Pressing Begin (ritual-start) transitions the engine into a running
    // session — the meditation timer view exposes its running cancel control.
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    expect(queryByTestId('ritual-cancel')).toBeTruthy();
    jest.useRealTimers();
  });

  it('retires the inline change-practice button (the drawer keeps the catalog path)', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(queryByTestId('change-practice-button')).toBeNull();
  });

  it('keeps the player body a plain flex view inside the scroller', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('active-practice-card')).toBeTruthy();
    });
    const { showcase } = require('../../../design/tokens');
    const { StyleSheet } = require('react-native');
    // The dark shell pads the top exactly once; the session leaf owns the
    // bottom inset. The scroller is the wrapper above this node, so the body
    // itself stays a plain flex view (no contentContainerStyle of its own).
    expect(getByTestId('practice-screen-safe-area')).toHaveStyle({
      paddingTop: 47,
      backgroundColor: showcase.canvas,
    });
    const shellFlat = StyleSheet.flatten(getByTestId('practice-screen-safe-area').props.style);
    expect(shellFlat.paddingBottom).not.toBe(34);
    const bodyFlat = StyleSheet.flatten(getByTestId('practice-screen').props.style);
    expect(bodyFlat.paddingBottom).toBe(34);
    expect(bodyFlat.paddingTop).not.toBe(47);
    expect(getByTestId('practice-screen').props.contentContainerStyle).toBeUndefined();
  });

  it('pins the weekly progress footer at the foot of the player body', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(within(getByTestId('practice-screen')).getByTestId('weekly-progress')).toBeTruthy();
  });

  it('scrolls the player so Begin, the stage chip and the weekly footer stay reachable', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('ritual-start')).toBeTruthy());

    const scroll = getByTestId('practice-player-scroll');
    expect(scroll.type).toBe('RCTScrollView');
    // The chip is gated on the stage identity resolving -- `useFrequency`'s
    // fetch, or the stage store as its offline fallback -- which is a promise
    // chain independent of the one that puts `ritual-start` on screen. Awaiting
    // `ritual-start` says nothing about it, so asserting the chip synchronously
    // here was passing on whichever chain happened to settle first. Awaited the
    // same way the sibling chip assertions below already are; the scroller is
    // re-queried inside so the scoping still proves the chip rides in the
    // scroller rather than being pinned outside it.
    await waitFor(() =>
      expect(
        within(getByTestId('practice-player-scroll')).getByTestId('practice-stage-chip'),
      ).toBeTruthy(),
    );
    expect(within(scroll).getByTestId('ritual-start')).toBeTruthy();
    expect(within(scroll).getByTestId('weekly-progress')).toBeTruthy();

    const { StyleSheet } = require('react-native');
    // The single grow keeps a tall viewport rendering exactly as before.
    expect(StyleSheet.flatten(scroll.props.contentContainerStyle).flexGrow).toBe(1);
  });

  it('keeps the player body content-sized so Begin stays reachable on a short viewport', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('ritual-start')).toBeTruthy());

    const { StyleSheet } = require('react-native');
    const bodyFlat = StyleSheet.flatten(getByTestId('practice-screen').props.style);
    // The scroll content container owns the single grow; its child must stay
    // content-sized so contentSize tracks the real content height and scrolls.
    expect(bodyFlat.flexGrow).toBe(1);
    expect(bodyFlat.flex).toBeUndefined();
  });

  it('keeps the session region content-sized so the stage chip stays reachable on a short viewport', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('ritual-start')).toBeTruthy());

    const { StyleSheet } = require('react-native');
    const regionFlat = StyleSheet.flatten(getByTestId('practice-session-region').props.style);
    // The ring region contributes its real height to the scrollable range
    // while still filling a tall viewport, and never shrinks below it.
    expect(regionFlat.flexGrow).toBe(1);
    expect(regionFlat.flex).toBeUndefined();
  });

  it('opens the configurator sheet when the pencil is pressed', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('practice-customize-pencil')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('practice-customize-pencil'));
    });
    expect(getByTestId('ritual-configurator-sheet')).toBeTruthy();
  });

  it('fetches the frequency and renders the tappable stage chip on the idle player', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByText, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('practice-stage-chip')).toBeTruthy();
    });
    expect(getByText('BEIGE · Body')).toBeTruthy();
    expect(mockFrequency).toHaveBeenCalled();
    expect(mockFrequency.mock.calls[0][0]).toBe(1);
    const chip = getByTestId('practice-stage-chip');
    expect(chip.props.accessibilityRole).toBe('button');
    expect(chip.props.accessibilityLabel).toBe('Change stage. Current: Beige, Body');
    // The old banner surface stays retired; the chip is the stage identity now.
    expect(queryByTestId('frequency-banner-content')).toBeNull();
  });

  it('stage chip opens the picker and picking a stage re-drives the load for it', async () => {
    const stageThreePractice = samplePractice({ id: 3, stage_number: 3, name: 'Candle Gazing' });
    mockPracticesList.mockImplementation((options: unknown) => {
      const stage =
        typeof options === 'object' && options !== null
          ? (options as { stageNumber?: number }).stageNumber
          : undefined;
      return Promise.resolve(stage === 3 ? [stageThreePractice] : [samplePractice()]);
    });
    mockUserPracticesList.mockResolvedValue([
      sampleUserPractice(),
      sampleUserPractice({ id: 30, practice_id: 3, stage_number: 3 }),
    ]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-stage-chip')).toBeTruthy());

    fireEvent.press(getByTestId('practice-stage-chip'));
    expect(getByTestId('practice-stage-pick-3')).toBeTruthy();
    expect(getByTestId('practice-stage-pick-cancel')).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId('practice-stage-pick-3'));
    });

    await waitFor(() => {
      expect(mockPracticesList).toHaveBeenCalledWith(expect.objectContaining({ stageNumber: 3 }));
      const frequencyStages = mockFrequency.mock.calls.map((call: unknown[]) => call[0]);
      expect(frequencyStages).toContain(3);
    });
  });

  it('collapses the identity header to the title only while a session runs', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-stage-chip')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    expect(queryByTestId('practice-stage-chip')).toBeNull();
    expect(queryByTestId('practice-customize-pencil')).toBeNull();
    expect(queryByTestId('practice-identity-ritual-name')).toBeNull();
    // An uncustomized copy falls back to the catalog name, and the collapsed
    // header still renders it in full rather than merely existing.
    expect(getByTestId('practice-identity-title')).toHaveTextContent(/^Breath Awareness$/);
    jest.useRealTimers();
  });

  describe.each(modeFixtures)('mode dispatch — $label', ({ practice, mountTestId }) => {
    it(`mounts ${mountTestId} for ${practice.mode}`, async () => {
      mockPracticesList.mockResolvedValue([practice]);
      mockUserPracticesList.mockResolvedValue([
        sampleUserPractice({ id: practice.id + 100, practice_id: practice.id }),
      ]);
      const { getByTestId } = render(<PracticeScreen />);
      await waitFor(() => {
        expect(getByTestId(mountTestId)).toBeTruthy();
      });
    });
  });

  it('opens the insight capture modal when the engine completes a meditation timer', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    expect(queryByTestId('insight-save')).toBeFalsy();
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-save')).toBeTruthy();
      expect(getByTestId('insight-summary')).toBeTruthy();
    });
    jest.useRealTimers();
  });

  it('does NOT open the insight modal when the user cancels mid-session', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-cancel'));
    });
    expect(queryByTestId('insight-save')).toBeFalsy();
    expect(mockPracticeSessionsCreate).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('submits an insight + mode metadata when Save is pressed', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-save')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.changeText(getByTestId('insight-input'), 'My mind quieted.');
    });
    await act(async () => {
      fireEvent.press(getByTestId('insight-save'));
    });
    expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    const payload = mockPracticeSessionsCreate.mock.calls[0][0];
    expect(payload).toEqual(
      expect.objectContaining({
        user_practice_id: 10,
        mode_metadata: { mode: 'meditation_timer' },
        completed: true,
        insight: 'My mind quieted.',
        started_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        ended_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      }),
    );
    expect(payload).not.toHaveProperty('duration_minutes');
    jest.useRealTimers();
  });

  it('rolls back the optimistic week-count increment when save fails (BUG-FE-PRACTICE-005)', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockInsights.mockResolvedValueOnce({
      weekly_counts: [{ week_start: '2026-05-11', count: 2 }],
      streak_weeks: 0,
      total_minutes_30d: 0,
      avg_duration_minutes_30d: null,
      per_mode_counts: {},
      last_insight: null,
    });
    mockPracticeSessionsCreate.mockRejectedValueOnce(new Error('502 Bad Gateway'));
    const { getByTestId, getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    expect(getByText(/2 of \d+/)).toBeTruthy();
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-save')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('insight-save'));
    });
    await waitFor(() => {
      expect(getByTestId('active-practice-save-error')).toBeTruthy();
      expect(getByText(/We couldn't save your practice session/)).toBeTruthy();
    });
    expect(getByText(/2 of \d+/)).toBeTruthy();
    expect(mockInsights).toHaveBeenCalledTimes(1);
    expect(mockWeekCount).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('refetches the authoritative week count after a successful save', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockInsights
      .mockResolvedValueOnce({
        weekly_counts: [{ week_start: '2026-05-11', count: 2 }],
        streak_weeks: 0,
        total_minutes_30d: 0,
        avg_duration_minutes_30d: null,
        per_mode_counts: {},
        last_insight: null,
      })
      .mockResolvedValueOnce({
        weekly_counts: [{ week_start: '2026-05-11', count: 7 }],
        streak_weeks: 0,
        total_minutes_30d: 70,
        avg_duration_minutes_30d: 10,
        per_mode_counts: { meditation_timer: 7 },
        last_insight: null,
      });
    const { getByTestId, getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-save')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('insight-save'));
    });
    await waitFor(() => {
      expect(mockInsights).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(getByText(/7 of \d+/)).toBeTruthy();
    });
    jest.useRealTimers();
  });

  it('Skip submits the session without an insight', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-skip')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('insight-skip'));
    });
    expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    expect(mockPracticeSessionsCreate.mock.calls[0][0].insight).toBeNull();
    jest.useRealTimers();
  });

  it('navigates to Journal when "Save & journal with BotMason" is pressed', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('ritual-start')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => {
      expect(getByTestId('insight-journal')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(getByTestId('insight-journal'));
    });
    await waitFor(() => {
      expect(mockRootNavigate).toHaveBeenCalledWith(
        'JournalEntry',
        expect.objectContaining({
          practiceSessionId: 100,
          userPracticeId: 10,
          prefillTitle: 'After Breath Awareness',
        }),
      );
    });
    jest.useRealTimers();
  });

  it('uses the ritual-04 insights endpoint when available, skipping the legacy fallback', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockInsights.mockResolvedValueOnce({
      weekly_counts: [
        { week_start: '2026-04-06', count: 3 },
        { week_start: '2026-04-13', count: 5 },
      ],
      streak_weeks: 2,
      total_minutes_30d: 100,
      avg_duration_minutes_30d: 12.5,
      per_mode_counts: { meditation_timer: 7 },
      last_insight: null,
    });
    const { getByTestId, getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByTestId('weekly-progress')).toBeTruthy();
      expect(getByText(/5 of \d+/)).toBeTruthy();
    });
    expect(mockInsights).toHaveBeenCalled();
    expect(mockWeekCount).not.toHaveBeenCalled();
  });

  it('falls back to week-count when the insights endpoint errors', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockInsights.mockRejectedValueOnce(new Error('insights 404'));
    mockWeekCount.mockResolvedValueOnce({ count: 9 });
    const { getByText } = render(<PracticeScreen />);
    await waitFor(() => {
      expect(getByText(/9 of \d+/)).toBeTruthy();
    });
    expect(mockWeekCount).toHaveBeenCalled();
  });

  it('wraps the empty state in the shared content-capped container', async () => {
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    const container = getByTestId('content-container');
    expect(within(container).getByTestId('practice-empty-state')).toBeTruthy();
  });

  it('gives the shared content-capped container a bounded fill so native scroll/touch chains hold', async () => {
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    const { StyleSheet } = require('react-native');
    const flat = StyleSheet.flatten(getByTestId('content-container').props.style);
    expect(flat.flex).toBe(1);
  });

  it('wraps the active session view in the shared content-capped container', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    const container = getByTestId('content-container');
    expect(within(container).getByTestId('practice-screen')).toBeTruthy();
  });

  it('renders the Practice | Catalog switcher with Practice active by default', async () => {
    const { getByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    const switcher = getByTestId('practice-tab-switcher');
    expect(switcher.props.accessibilityRole).toBe('tablist');
    const practiceTab = getByTestId('practice-tab-practice');
    const catalogTab = getByTestId('practice-tab-catalog');
    expect(practiceTab.props.accessibilityRole).toBe('tab');
    expect(catalogTab.props.accessibilityRole).toBe('tab');
    expect(practiceTab.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(catalogTab.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: false }),
    );
  });

  it('tapping the Catalog tab renders the catalog in place on the light ground, not as a push', async () => {
    const { StyleSheet } = require('react-native');
    const { ink, surface } = require('../../../design/tokens');
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('practice-tab-catalog'));
    });

    await waitFor(() => expect(getByTestId('practice-catalog-screen')).toBeTruthy());
    expect(getByTestId('practice-catalog-row-1')).toBeTruthy();
    expect(getByTestId('practice-tab-catalog').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    // Embedded light ground: no push, no safe-area wrapper, no Create CTA.
    expect(mockRootNavigate).not.toHaveBeenCalled();
    expect(queryByTestId('practice-catalog-safe-area')).toBeNull();
    expect(queryByTestId('practice-catalog-create')).toBeNull();
    const catalogRegion = getByTestId('practice-embedded-catalog');
    expect(StyleSheet.flatten(catalogRegion.props.style).backgroundColor).toBe(surface.canvas);
    const presetsTitle = within(getByTestId('practice-catalog-section-presets')).getByText(
      'Presets',
    );
    expect(StyleSheet.flatten(presetsTitle.props.style).color).toBe(ink.soft);
  });

  it('activating a practice from the embedded catalog flips back with a single refresh', async () => {
    mockUserPracticesList.mockResolvedValueOnce([]).mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    const timings = captureTimings();
    await act(async () => {
      fireEvent.press(getByTestId('practice-tab-catalog'));
    });
    await waitFor(() => expect(getByTestId('practice-catalog-row-1-use')).toBeTruthy());
    finishCrossFades(timings);

    const listCallsBeforeUse = mockUserPracticesList.mock.calls.length;
    await act(async () => {
      fireEvent.press(getByTestId('practice-catalog-row-1-use'));
    });

    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    // The flip back cross-fades (#1952); once it completes the catalog is gone.
    finishCrossFades(timings);
    expect(queryByTestId('practice-catalog-screen', { includeHiddenElements: true })).toBeNull();
    expect(getByTestId('practice-tab-practice').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(mockUserPracticesCreate).toHaveBeenCalledWith({ practice_id: 1, stage_number: 1 });
    // Exactly one refresh-triggered re-read of the user's practices, and no
    // goBack / push navigation for the embedded flow.
    expect(mockUserPracticesList.mock.calls.length).toBe(listCallsBeforeUse + 1);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(mockRootNavigate).not.toHaveBeenCalled();
  });

  it('hides the switcher while a session runs and restores it once idle again', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    expect(getByTestId('practice-tab-switcher')).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });
    expect(queryByTestId('practice-tab-switcher')).toBeNull();

    await act(async () => {
      fireEvent.press(getByTestId('ritual-cancel'));
    });
    expect(getByTestId('practice-tab-switcher')).toBeTruthy();
    jest.useRealTimers();
  });
});

// #2451: a row on the embedded Catalog tab opens the practice's details as an
// overlay on the Practice tab, so the catalog (filters, search, scroll) is
// still there underneath when the overlay is dismissed.
describe('PracticeScreen embedded catalog detail overlay', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Stage 1 runs 21 days, so one day in is stage 1 and 25 days in is stage 2.
  const STAGE_ONE_DAYS_AGO = 1;
  const STAGE_TWO_DAYS_AGO = 25;

  const setProgramStageAnchor = (daysAgo: number): void => {
    useProgramStore.getState().hydrateProgramStartDate(new Date(Date.now() - daysAgo * DAY_MS));
  };

  interface TestNode {
    type: unknown;
    props: Record<string, unknown>;
    parent: TestNode | null;
  }

  interface ScreenView {
    getByTestId: (id: string, options?: { includeHiddenElements: boolean }) => TestNode;
    queryByTestId: (id: string) => TestNode | null;
    findByTestId: (id: string) => Promise<TestNode>;
  }

  /** The nearest Modal at or above ``node`` -- the Modal that presents it. */
  const overlayModal = (node: TestNode): TestNode => {
    let current: TestNode | null = node;
    while (current !== null && current.type !== Modal) current = current.parent;
    if (current === null) throw new Error('no Modal ancestor');
    return current;
  };

  const openEmbeddedCatalog = async (): Promise<ScreenView> => {
    const view = render(<PracticeScreen />) as ScreenView;
    await waitFor(() => expect(view.getByTestId('active-practice-card')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-tab-catalog'));
    });
    await view.findByTestId('practice-catalog-row-1');
    return view;
  };

  const openOverlayOnRow = async (view: ScreenView, id: number): Promise<void> => {
    await act(async () => {
      fireEvent.press(view.getByTestId(`practice-catalog-row-${id}`));
    });
    await waitFor(() =>
      expect(
        within(view.getByTestId('practice-detail-overlay')).getByTestId('practice-detail-name'),
      ).toBeTruthy(),
    );
  };

  const expectCatalogTabSelected = (view: ScreenView): void => {
    expect(view.getByTestId('practice-tab-catalog').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockFocusCallbacks.length = 0;
    mockPracticesList.mockResolvedValue([samplePractice()]);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockWeekCount.mockResolvedValue({ count: 2 });
    mockInsights.mockRejectedValue(new Error('insights unavailable'));
    mockFrequency.mockResolvedValue(sampleFrequency);
    mockUserPracticesCreate.mockResolvedValue(sampleUserPractice());
    mockPracticesGet.mockReset();
    mockPracticesGet.mockResolvedValue(samplePractice());
    mockPracticesCreate.mockReset();
    mockPracticeSessionsStory.mockReset();
    mockPracticeSessionsStory.mockResolvedValue(
      storyFixture({ total_sessions: 3, total_minutes: 30 }),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    useProgramStore.getState().hydrateProgramStartDate(null);
    await AsyncStorage.clear();
  });

  it('tapping an embedded catalog row opens the practice details in place and dismissing keeps the catalog as it was', async () => {
    const { getByTestId, queryByTestId, findByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByTestId('practice-tab-catalog'));
    });
    await findByTestId('practice-catalog-row-1');
    await act(async () => {
      fireEvent.press(getByTestId('practice-catalog-stage-2'));
    });
    await findByTestId('practice-catalog-row-1');
    fireEvent.changeText(getByTestId('practice-catalog-search'), 'breath');
    fireEvent.press(getByTestId('practice-catalog-mode-timers'));
    const listCalls = mockPracticesList.mock.calls.length;

    await act(async () => {
      fireEvent.press(getByTestId('practice-catalog-row-1'));
    });

    expect(getByTestId('practice-detail-overlay')).toBeTruthy();
    await waitFor(() =>
      expect(
        within(getByTestId('practice-detail-overlay')).getByTestId('practice-detail-name'),
      ).toBeTruthy(),
    );
    expect(mockRootNavigate).not.toHaveBeenCalledWith('PracticeDetail', expect.anything());
    expect(mockNavigate).not.toHaveBeenCalledWith('PracticeDetail', expect.anything());
    expect(getByTestId('practice-embedded-catalog')).toBeTruthy();

    await act(async () => {
      fireEvent.press(getByTestId('practice-detail-overlay-close'));
    });

    expect(queryByTestId('practice-detail-overlay')).toBeNull();
    expect(getByTestId('practice-catalog-search').props.value).toBe('breath');
    expect(getByTestId('practice-catalog-mode-timers').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(getByTestId('practice-catalog-stage-2').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(getByTestId('practice-catalog-row-1')).toBeTruthy();
    expect(mockPracticesList.mock.calls.length).toBe(listCalls);
    expect(getByTestId('practice-tab-catalog').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
  });

  it('shows the overlay at once, with the loading state inside it, before the practice resolves', async () => {
    mockPracticesGet.mockReturnValue(new Promise(() => {}));
    const { getByTestId } = await openEmbeddedCatalog();

    fireEvent.press(getByTestId('practice-catalog-row-1'));

    expect(
      within(getByTestId('practice-detail-overlay')).getByTestId('practice-detail-loading'),
    ).toBeTruthy();
  });

  it("closes through the Modal's onRequestClose (Escape on the web, Android back), leaving the catalog", async () => {
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      const close = overlayModal(view.getByTestId('practice-detail-overlay')).props
        .onRequestClose as () => void;
      close();
    });

    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
    expectCatalogTabSelected(view);
    expect(view.getByTestId('practice-catalog-row-1')).toBeTruthy();
  });

  it('closes on a press of the scrim, leaving the catalog', async () => {
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      fireEvent.press(
        view.getByTestId('practice-detail-overlay-scrim', { includeHiddenElements: true }),
      );
    });

    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
    expectCatalogTabSelected(view);
  });

  it('opens the overlay from a "Recently used" row too', async () => {
    await recordRecentPractice({
      id: 1,
      name: 'Breath Awareness',
      mode: 'meditation_timer',
      durationMinutes: 10,
    });
    const view = await openEmbeddedCatalog();
    const recent = await view.findByTestId('practice-catalog-recent-row-1');

    await act(async () => {
      fireEvent.press(recent);
    });

    await waitFor(() =>
      expect(
        within(view.getByTestId('practice-detail-overlay')).getByTestId('practice-detail-name'),
      ).toBeTruthy(),
    );
    expect(mockPracticesGet).toHaveBeenCalledWith(1);
    expect(mockRootNavigate).not.toHaveBeenCalledWith('PracticeDetail', expect.anything());
  });

  it('"Use for current stage" assigns, closes the overlay and flips to the player with one refresh', async () => {
    setProgramStageAnchor(STAGE_ONE_DAYS_AGO);
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    // The overlay's own totals read the user's practices once; the snapshot is
    // taken after that settles, so the +1 below is the flip's refresh alone.
    await waitFor(() => expect(mockPracticeSessionsStory).toHaveBeenCalledWith(10, testToken(1)));
    const listCalls = mockUserPracticesList.mock.calls.length;

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });

    expect(mockUserPracticesCreate).toHaveBeenCalledWith({ practice_id: 1, stage_number: 1 });
    await waitFor(() => expect(view.getByTestId('active-practice-card')).toBeTruthy());
    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
    expect(view.getByTestId('practice-tab-practice').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(mockUserPracticesList.mock.calls.length).toBe(listCalls + 1);
    expect(mockPopToTop).not.toHaveBeenCalled();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('a choice from the overlay lands focus on the Practice tab, not the fading row', async () => {
    setProgramStageAnchor(STAGE_ONE_DAYS_AGO);
    const moveFocus = jest.spyOn(accessibilityFocus, 'moveAccessibilityFocus');
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    // Mounted for the length of the fade, the switcher's tab is the landing.
    const practiceTab = view.getByTestId('practice-tab-practice') as TestNode & {
      parent: { instance: unknown } | null;
    };

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });

    await waitFor(() => expect(moveFocus).toHaveBeenCalledTimes(1));
    // Compared by identity, not printed: a failing diff of two view instances
    // would serialize their whole fiber trees.
    const landedOn = moveFocus.mock.calls[0]![0];
    expect(landedOn).not.toBeNull();
    expect(landedOn === practiceTab.parent?.instance).toBe(true);
  });

  it('the cross-stage copy works from the overlay and flips to the player', async () => {
    setProgramStageAnchor(STAGE_TWO_DAYS_AGO);
    // The player reads the stage from the anchor, so its practice lives there.
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ stage_number: 2 })]);
    mockPracticesCreate.mockResolvedValue(samplePractice({ id: 2, stage_number: 2 }));
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-copy-dialog-confirm'));
    });

    expect(mockPracticesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ stage_number: 2, name: 'Breath Awareness' }),
    );
    expect(mockUserPracticesCreate).toHaveBeenCalledWith({ practice_id: 2, stage_number: 2 });
    await waitFor(() => expect(view.queryByTestId('practice-detail-overlay')).toBeNull());
    expect(view.getByTestId('practice-tab-practice').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(mockPopToTop).not.toHaveBeenCalled();
  });

  it('the stage picker assigns from the overlay', async () => {
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    // No programme anchor, so the current stage is unknown and the picker opens.
    fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-stage-pick-1'));
    });

    expect(mockUserPracticesCreate).toHaveBeenCalledWith({ practice_id: 1, stage_number: 1 });
    await waitFor(() => expect(view.queryByTestId('practice-detail-overlay')).toBeNull());
    expect(mockPopToTop).not.toHaveBeenCalled();
  });

  it('a failed assign shows its error inside the overlay and keeps it open on the catalog', async () => {
    setProgramStageAnchor(STAGE_ONE_DAYS_AGO);
    mockUserPracticesCreate.mockRejectedValueOnce(new Error('Server unavailable'));
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });

    expect(
      within(view.getByTestId('practice-detail-overlay')).getByTestId(
        'practice-detail-action-error',
      ),
    ).toBeTruthy();
    expectCatalogTabSelected(view);
    expect(view.getByTestId('practice-embedded-catalog')).toBeTruthy();
  });

  it('"Duplicate & edit" closes the overlay and opens the wizard with the route\'s own prefill', async () => {
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-customize-copy'));
    });

    expect(mockRootNavigate).toHaveBeenCalledWith('CreatePractice', {
      prefill: {
        config: { mode: 'meditation_timer', duration_minutes: 10 },
        name: 'Breath Awareness',
        description: 'Focus on the breath to develop concentration.',
        instructions: 'Sit comfortably and focus on your breathing.',
        duration: 10,
        stageNumber: 1,
      },
    });
    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
  });

  it('mounts the share sheet and copy dialog beside the overlay Modal, never inside it', async () => {
    setProgramStageAnchor(STAGE_TWO_DAYS_AGO);
    // The player reads the stage from the anchor, so its practice lives there.
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ stage_number: 2 })]);
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    const sheetModal = overlayModal(view.getByTestId('practice-detail-overlay'));

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-share'));
    });
    const shareModal = overlayModal(view.getByTestId('share-sheet-close'));
    expect(shareModal).not.toBe(sheetModal);
    expect(hasAncestor(shareModal, sheetModal)).toBe(false);

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });
    const copyModal = overlayModal(view.getByTestId('practice-copy-dialog'));
    expect(copyModal).not.toBe(sheetModal);
    expect(hasAncestor(copyModal, sheetModal)).toBe(false);
  });

  it('starts each open fresh: a second practice shows its own name and no earlier error', async () => {
    setProgramStageAnchor(STAGE_ONE_DAYS_AGO);
    mockPracticesList.mockResolvedValue([
      samplePractice(),
      samplePractice({ id: 2, name: 'Body Scan' }),
    ]);
    mockPracticesGet.mockImplementation((id) =>
      Promise.resolve(samplePractice({ id, name: id === 2 ? 'Body Scan' : 'Breath Awareness' })),
    );
    mockUserPracticesCreate.mockRejectedValueOnce(new Error('Server unavailable'));
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });
    expect(view.getByTestId('practice-detail-action-error')).toBeTruthy();
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-overlay-close'));
    });

    await openOverlayOnRow(view, 2);

    expect(view.getByTestId('practice-detail-name')).toHaveTextContent('Body Scan');
    expect(view.queryByTestId('practice-detail-action-error')).toBeNull();
  });

  // A request outlives the sheet that started it: the X, the scrim and
  // onRequestClose stay live while it is pending, so the person can leave and
  // open another practice before it lands. Its success is real on the server,
  // so the player re-reads quietly -- but it must not close the sheet now on
  // show, nor flip the tab out from under it.
  const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  };

  const twoPracticeCatalog = (): void => {
    mockPracticesList.mockResolvedValue([
      samplePractice(),
      samplePractice({ id: 2, name: 'Body Scan' }),
    ]);
    mockPracticesGet.mockImplementation((id) =>
      Promise.resolve(samplePractice({ id, name: id === 2 ? 'Body Scan' : 'Breath Awareness' })),
    );
  };

  const expectSecondSheetUndisturbed = (view: ScreenView, listCalls: number): void => {
    expect(
      within(view.getByTestId('practice-detail-overlay')).getByTestId('practice-detail-name'),
    ).toHaveTextContent('Body Scan');
    expectCatalogTabSelected(view);
    // The stale write did land, so the player's selection is re-read once.
    expect(mockUserPracticesList.mock.calls.length).toBe(listCalls + 1);
    expect(mockPopToTop).not.toHaveBeenCalled();
  };

  it('an assign that lands after its sheet was closed leaves the next sheet open', async () => {
    twoPracticeCatalog();
    const pending = deferred<UserPractice>();
    mockUserPracticesCreate.mockReturnValueOnce(pending.promise);
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    // No programme anchor: "Use for stage" opens the picker; picking stage 1
    // (the home stage) assigns, and the request is left pending.
    fireEvent.press(view.getByTestId('practice-detail-use-for-stage'));
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-stage-pick-1'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-overlay-close'));
    });
    await openOverlayOnRow(view, 2);
    await waitFor(() => expect(mockPracticeSessionsStory).toHaveBeenCalled());
    const listCalls = mockUserPracticesList.mock.calls.length;

    await act(async () => {
      pending.resolve(sampleUserPractice());
      await pending.promise;
    });

    await waitFor(() => expect(mockUserPracticesList.mock.calls.length).toBe(listCalls + 1));
    expectSecondSheetUndisturbed(view, listCalls);
  });

  it('a cross-stage copy that lands after its sheet was closed leaves the next sheet open', async () => {
    twoPracticeCatalog();
    setProgramStageAnchor(STAGE_TWO_DAYS_AGO);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ stage_number: 2 })]);
    const pending = deferred<PracticeItem>();
    mockPracticesCreate.mockReturnValueOnce(pending.promise);
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-use-current-stage'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-copy-dialog-confirm'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-detail-overlay-close'));
    });
    await openOverlayOnRow(view, 2);
    await waitFor(() => expect(mockPracticeSessionsStory).toHaveBeenCalled());
    const listCalls = mockUserPracticesList.mock.calls.length;

    await act(async () => {
      pending.resolve(samplePractice({ id: 3, stage_number: 2, approved: false }));
      await pending.promise;
    });

    await waitFor(() => expect(mockUserPracticesList.mock.calls.length).toBe(listCalls + 1));
    expect(mockUserPracticesCreate).toHaveBeenCalledWith({ practice_id: 3, stage_number: 2 });
    expectSecondSheetUndisturbed(view, listCalls);
  });

  it('flipping to the Practice tab while the overlay is open closes it for good', async () => {
    const view = await openEmbeddedCatalog();
    await openOverlayOnRow(view, 1);

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-tab-practice'));
    });

    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
    await waitFor(() => expect(view.getByTestId('active-practice-card')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-tab-catalog'));
    });
    await view.findByTestId('practice-catalog-row-1');
    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
  });
});

// #1952: the in-place Practice | Catalog flip cross-fades in both directions.
// Animated.timing is captured after mount so each test drives the fade's
// completion itself (or withholds it) instead of racing a real driver.
describe('PracticeScreen in-place tab cross-fade', () => {
  const HIDDEN = { includeHiddenElements: true };

  interface TestNode {
    type: unknown;
    props: Record<string, unknown>;
    parent: TestNode | null;
  }

  interface ScreenView {
    getByTestId: (id: string, options?: { includeHiddenElements: boolean }) => TestNode;
    queryByTestId: (id: string, options?: { includeHiddenElements: boolean }) => TestNode | null;
    findByTestId: (id: string) => Promise<TestNode>;
    unmount: () => void;
  }

  const flatStyle = (node: TestNode): ViewStyle =>
    StyleSheet.flatten(node.props.style as StyleProp<ViewStyle>);

  const layerOpacity = (view: ScreenView, key: 'practice' | 'catalog'): ViewStyle['opacity'] =>
    flatStyle(view.getByTestId(`practice-layer-${key}`, HIDDEN)).opacity;

  const renderPlayer = async (): Promise<ScreenView> => {
    const view = render(<PracticeScreen />) as ScreenView;
    await waitFor(() => expect(view.getByTestId('active-practice-card')).toBeTruthy());
    return view;
  };

  const pressTab = async (view: ScreenView, tab: 'practice' | 'catalog'): Promise<void> => {
    await act(async () => {
      fireEvent.press(view.getByTestId(`practice-tab-${tab}`));
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFocusCallbacks.length = 0;
    mockPracticesList.mockResolvedValue([samplePractice()]);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockWeekCount.mockResolvedValue({ count: 2 });
    mockInsights.mockRejectedValue(new Error('insights unavailable'));
    mockFrequency.mockResolvedValue(sampleFrequency);
    mockUserPracticesCreate.mockResolvedValue(sampleUserPractice());
    mockPracticesGet.mockReset();
    mockPracticesGet.mockResolvedValue(samplePractice());
    mockPracticeSessionsStory.mockReset();
    mockPracticeSessionsStory.mockResolvedValue(
      storyFixture({ total_sessions: 3, total_minutes: 30 }),
    );
    jest.spyOn(reducedMotion, 'useReducedMotion').mockReturnValue(false);
    // The hook's floor is a plain setTimeout (TAB_CROSSFADE_LIFETIME_MS). On
    // real timers it fires whenever that much wall time passes, so on a loaded
    // machine it could settle a fade before a test read the mid-fade state.
    // Fake timers make the floor fire only when a test advances to it.
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('cross-fades Practice to Catalog over motion.threshold, keeping the player mounted until the fade completes', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();

    await pressTab(view, 'catalog');

    // Both surfaces are mounted while the fade runs.
    expect(view.getByTestId('practice-embedded-catalog')).toBeTruthy();
    expect(view.getByTestId('active-practice-card', HIDDEN)).toBeTruthy();
    expect(crossFades(timings).map((t) => t.config)).toEqual([
      { toValue: 0, duration: motion.threshold, useNativeDriver: true },
      { toValue: 1, duration: motion.threshold, useNativeDriver: true },
    ]);
    expect(layerOpacity(view, 'catalog')).toBe(0);
    expect(layerOpacity(view, 'practice')).toBe(1);
    // The leaving player is out of reach of pointers and assistive tech; the
    // incoming catalog takes input from the first frame.
    const leaving = view.getByTestId('practice-layer-practice', HIDDEN);
    expect(leaving.props.pointerEvents).toBe('none');
    expect(leaving.props['aria-hidden']).toBe(true);
    const incoming = view.getByTestId('practice-layer-catalog');
    expect(incoming.props.pointerEvents).toBe('auto');
    expect(incoming.props['aria-hidden']).toBe(false);
    // Both layers stack inside the stage, never over the switcher above it.
    const stage = view.getByTestId('practice-stage');
    expect(hasAncestor(leaving, stage)).toBe(true);
    expect(hasAncestor(incoming, stage)).toBe(true);
    expect(hasAncestor(view.getByTestId('practice-tab-switcher'), stage)).toBe(false);
    expect(flatStyle(leaving)).toEqual(
      expect.objectContaining({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 }),
    );
    expect(flatStyle(incoming).position).toBeUndefined();

    finishCrossFades(timings);

    expect(view.queryByTestId('active-practice-card', HIDDEN)).toBeNull();
    expect(view.getByTestId('practice-embedded-catalog')).toBeTruthy();
    expect(layerOpacity(view, 'catalog')).toBe(1);
  });

  it('cross-fades Catalog back to Practice from the tab', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    finishCrossFades(timings);
    timings.length = 0;

    await pressTab(view, 'practice');

    expect(view.getByTestId('active-practice-card')).toBeTruthy();
    expect(view.getByTestId('practice-embedded-catalog', HIDDEN)).toBeTruthy();
    const [out, into] = crossFades(timings);
    expect(out!.config.toValue).toBe(0);
    expect(into!.config.toValue).toBe(1);
    expect(view.getByTestId('practice-layer-catalog', HIDDEN).props.pointerEvents).toBe('none');
    expect(view.getByTestId('practice-layer-practice').props.pointerEvents).toBe('auto');

    finishCrossFades(timings);

    expect(view.queryByTestId('practice-embedded-catalog', HIDDEN)).toBeNull();
    expect(layerOpacity(view, 'practice')).toBe(1);
  });

  it('cross-fades back to the player after a Use on the catalog, with exactly one refresh', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    finishCrossFades(timings);
    timings.length = 0;
    await view.findByTestId('practice-catalog-row-1-use');
    const listCallsBeforeUse = mockUserPracticesList.mock.calls.length;

    await act(async () => {
      fireEvent.press(view.getByTestId('practice-catalog-row-1-use'));
    });

    // Mid-fade: the catalog is still mounted, and it has not refetched.
    expect(view.getByTestId('practice-embedded-catalog', HIDDEN)).toBeTruthy();
    expect(crossFades(timings)).toHaveLength(2);
    await waitFor(() =>
      expect(mockUserPracticesList.mock.calls.length).toBe(listCallsBeforeUse + 1),
    );

    finishCrossFades(timings);

    expect(view.queryByTestId('practice-embedded-catalog', HIDDEN)).toBeNull();
    expect(mockUserPracticesList.mock.calls.length).toBe(listCallsBeforeUse + 1);
    expect(mockUserPracticesCreate).toHaveBeenCalledTimes(1);
  });

  it('swaps at once under reduced motion, in either direction', async () => {
    jest.spyOn(reducedMotion, 'useReducedMotion').mockReturnValue(true);
    const view = await renderPlayer();
    const timings = captureTimings();

    await pressTab(view, 'catalog');

    expect(crossFades(timings)).toHaveLength(0);
    expect(view.queryByTestId('active-practice-card', HIDDEN)).toBeNull();
    expect(layerOpacity(view, 'catalog')).toBe(1);

    await pressTab(view, 'practice');

    expect(crossFades(timings)).toHaveLength(0);
    expect(view.queryByTestId('practice-embedded-catalog', HIDDEN)).toBeNull();
    expect(layerOpacity(view, 'practice')).toBe(1);
  });

  it('starts no fade when the tab already on show is pressed', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();

    await pressTab(view, 'practice');

    expect(crossFades(timings)).toHaveLength(0);
    expect(view.queryByTestId('practice-layer-catalog', HIDDEN)).toBeNull();
  });

  it('stops the fade when the screen unmounts mid-fade', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    const fades = crossFades(timings);
    expect(fades).toHaveLength(2);

    view.unmount();

    // The hook's own suite holds the timer count to zero; here the screen
    // must at least hand the unmount through to both running animations.
    for (const fade of fades) expect(fade.stop).toHaveBeenCalled();
  });

  it('fails open: a fade whose driver never reports is settled by the floor', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    expect(crossFades(timings)).toHaveLength(2);

    act(() => {
      jest.advanceTimersByTime(TAB_CROSSFADE_LIFETIME_MS - 1);
    });
    expect(view.getByTestId('active-practice-card', HIDDEN)).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(view.queryByTestId('active-practice-card', HIDDEN)).toBeNull();
    expect(layerOpacity(view, 'catalog')).toBe(1);
  });

  it('a re-flip mid-fade stops the first fade and settles on the latest tab alone', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    const first = crossFades(timings);

    await pressTab(view, 'practice');

    for (const fade of first) expect(fade.stop).toHaveBeenCalled();
    finishCrossFades(timings);
    expect(view.getByTestId('active-practice-card')).toBeTruthy();
    expect(view.queryByTestId('practice-embedded-catalog', HIDDEN)).toBeNull();
    expect(view.getByTestId('practice-tab-practice').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
  });

  it('keeps the session engine quiet while the player fades out', async () => {
    const audio = require('expo-audio') as { createAudioPlayer: jest.Mock };
    const keepAwake = require('expo-keep-awake') as { activateKeepAwakeAsync: jest.Mock };
    const view = await renderPlayer();
    const timings = captureTimings();
    const playersBefore = audio.createAudioPlayer.mock.calls.length;
    const wakesBefore = keepAwake.activateKeepAwakeAsync.mock.calls.length;

    await pressTab(view, 'catalog');
    finishCrossFades(timings);

    expect(audio.createAudioPlayer.mock.calls.length).toBe(playersBefore);
    expect(keepAwake.activateKeepAwakeAsync.mock.calls.length).toBe(wakesBefore);
  });

  it('a flip while the practice details are open closes them, then fades as usual', async () => {
    const view = await renderPlayer();
    const timings = captureTimings();
    await pressTab(view, 'catalog');
    finishCrossFades(timings);
    timings.length = 0;
    await act(async () => {
      fireEvent.press(await view.findByTestId('practice-catalog-row-1'));
    });
    expect(view.getByTestId('practice-detail-overlay')).toBeTruthy();

    await pressTab(view, 'practice');

    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
    expect(view.getByTestId('practice-embedded-catalog', HIDDEN)).toBeTruthy();
    expect(crossFades(timings)).toHaveLength(2);
    finishCrossFades(timings);
    expect(view.queryByTestId('practice-embedded-catalog', HIDDEN)).toBeNull();
    expect(view.queryByTestId('practice-detail-overlay')).toBeNull();
  });
});

describe('PracticeScreen header drawer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    headerLeftStore.current = undefined;
    headerLeftStore.listeners.clear();
    mockFocusCallbacks.length = 0;
    mockPracticesList.mockResolvedValue([samplePractice()]);
    mockUserPracticesList.mockResolvedValue([]);
    mockWeekCount.mockResolvedValue({ count: 2 });
    mockInsights.mockRejectedValue(new Error('insights unavailable'));
    mockFrequency.mockResolvedValue(sampleFrequency);
    mockUserPracticesCreate.mockResolvedValue(sampleUserPractice());
    mockNavigate.mockClear();
    mockSetOptions.mockClear();
    mockRootNavigate.mockClear();
  });

  it('opens the drawer and shows the full active-state row set, with the inline controls retired', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText, queryByTestId } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));

    expect(getByTestId('screen-drawer-panel')).toBeTruthy();
    expect(getByTestId('practice-drawer-change')).toBeTruthy();
    expect(getByTestId('practice-drawer-browse')).toBeTruthy();
    expect(getByTestId('practice-drawer-customize')).toBeTruthy();
    expect(getByTestId('practice-drawer-log')).toBeTruthy();
    expect(getByTestId('practice-drawer-details')).toBeTruthy();
    expect(getByTestId('practice-drawer-create')).toBeTruthy();
    // The inline CatalogButton is retired (#1905): the drawer rows are the
    // interim catalog path until the epic's tab switcher lands.
    expect(queryByTestId('change-practice-button')).toBeNull();
  });

  it('pressing the drawer "Change practice" row flips to the Catalog tab in place', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));
    await act(async () => {
      fireEvent.press(getByTestId('practice-drawer-change'));
    });

    await waitFor(() => expect(getByTestId('practice-catalog-screen')).toBeTruthy());
    expect(mockRootNavigate).not.toHaveBeenCalled();
  });

  it('pressing the drawer "Browse all practices" row flips to the Catalog tab in place', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));
    await act(async () => {
      fireEvent.press(getByTestId('practice-drawer-browse'));
    });

    await waitFor(() => expect(getByTestId('practice-catalog-screen')).toBeTruthy());
    expect(mockRootNavigate).not.toHaveBeenCalled();
  });

  it('withholds the in-place catalog rows while a session runs so the drawer cannot destroy the ritual', async () => {
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText, queryByTestId } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByTestId('ritual-start'));
    });

    fireEvent.press(getByLabelText('Open Practice menu'));

    expect(getByTestId('screen-drawer-panel')).toBeTruthy();
    // Flipping the embedded Catalog tab unmounts the running engine, so the two
    // in-place catalog rows are withheld while the ritual holds the screen.
    expect(queryByTestId('practice-drawer-change')).toBeNull();
    expect(queryByTestId('practice-drawer-browse')).toBeNull();
    // Logging a second sitting while one runs is not a coherent action.
    expect(queryByTestId('practice-drawer-log')).toBeNull();
    // Safe rows remain: customize opens a modal sheet, create/details push.
    expect(getByTestId('practice-drawer-customize')).toBeTruthy();
    expect(getByTestId('practice-drawer-create')).toBeTruthy();
    // The running session is untouched by opening the drawer.
    expect(getByTestId('ritual-cancel')).toBeTruthy();
    jest.useRealTimers();
  });

  it('opens the drawer and shows only the browse/create rows when there is no active practice, alongside the unchanged in-body CTA', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));

    expect(getByTestId('screen-drawer-panel')).toBeTruthy();
    expect(getByTestId('practice-drawer-browse')).toBeTruthy();
    expect(getByTestId('practice-drawer-create')).toBeTruthy();
    expect(queryByTestId('practice-drawer-change')).toBeNull();
    expect(queryByTestId('practice-drawer-customize')).toBeNull();
    expect(queryByTestId('practice-drawer-details')).toBeNull();
    // Nothing to log a session against until a practice is set for the stage.
    expect(queryByTestId('practice-drawer-log')).toBeNull();
    // The in-body empty-state CTA is not replaced by the drawer's rows.
    expect(getByTestId('browse-catalog-button')).toBeTruthy();
  });

  it('pressing the drawer "Customize this practice" row opens the configurator sheet', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));
    await act(async () => {
      fireEvent.press(getByTestId('practice-drawer-customize'));
    });

    expect(getByTestId('ritual-configurator-sheet')).toBeTruthy();
  });

  it('pressing the drawer "Create a practice" row navigates via the root stack navigator', async () => {
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    const { getByTestId, getByLabelText } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));
    fireEvent.press(getByTestId('practice-drawer-create'));

    expect(mockRootNavigate).toHaveBeenCalledWith('CreatePractice');
  });
});

describe('PracticeScreen manual log', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    headerLeftStore.current = undefined;
    headerLeftStore.listeners.clear();
    mockFocusCallbacks.length = 0;
    mockPracticesList.mockResolvedValue([samplePractice()]);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice()]);
    mockWeekCount.mockResolvedValue({ count: 2 });
    mockInsights.mockRejectedValue(new Error('insights unavailable'));
    mockFrequency.mockResolvedValue(sampleFrequency);
    mockPracticeSessionsCreate.mockResolvedValue({
      id: 101,
      user_practice_id: 10,
      duration_minutes: 10,
      timestamp: '2026-04-12T10:30:00Z',
      reflection: null,
      mode: 'meditation_timer',
      mode_metadata: null,
      completed: true,
      insight: null,
    });
    mockNavigate.mockClear();
    mockSetOptions.mockClear();
    mockRootNavigate.mockClear();
  });

  const weeklyBuckets = (count: number) => ({
    weekly_counts: [{ week_start: '2026-05-11', count }],
    streak_weeks: 0,
    total_minutes_30d: 0,
    avg_duration_minutes_30d: null,
    per_mode_counts: {},
    last_insight: null,
  });

  // The queries come off an untyped `require` of the testing library, so
  // `ReturnType<typeof render>` would resolve to `any` too. Name the shape
  // this helper actually uses instead: a matcher in, an element out, which is
  // all `fireEvent` and `expect` need from it.
  type ElementQuery = (matcher: string) => unknown;

  const openLogSheet = async (getByTestId: ElementQuery, getByLabelText: ElementQuery) => {
    await waitFor(() => expect(getByTestId('active-practice-card')).toBeTruthy());
    fireEvent.press(getByLabelText('Open Practice menu'));
    await act(async () => {
      fireEvent.press(getByTestId('practice-drawer-log'));
    });
    await waitFor(() => expect(getByTestId('log-session-save')).toBeTruthy());
  };

  /** ``openLogSheet`` for fulfilled reads: settled, so no clock is involved (#3571). */
  const openLogSheetSettled = async (getByTestId: ElementQuery, getByLabelText: ElementQuery) => {
    await settle();
    expect(getByTestId('active-practice-card')).toBeTruthy();
    fireEvent.press(getByLabelText('Open Practice menu'));
    await act(async () => {
      fireEvent.press(getByTestId('practice-drawer-log'));
    });
    await settle();
    expect(getByTestId('log-session-save')).toBeTruthy();
  };

  function habitBindings() {
    const confirmed = { streak: 1, milestones: [], reason_code: 'completed', day_units: 10 };
    const ctx = {
      operationId: 'confirmed-practice-operation',
      habitId: 25,
      amount: 10,
      serverGoalId: 30,
      isDemoSeed: false,
    };
    const options: any[] = [
      {
        habit: {
          id: 25,
          name: 'Breath habit',
          stage: 'beige',
          icon: 'activity',
          streak: 0,
          energy_cost: 1,
          energy_return: 1,
          start_date: new Date('2026-04-12T00:00:00Z'),
          revealed: true,
          goals: [
            { id: 29, title: 'A short sitting', tier: 'low', target: 1 },
            { id: 30, title: 'A sitting', tier: 'clear', target: 10 },
            { id: 31, title: 'A longer sitting', tier: 'stretch', target: 25 },
          ].map((goal) => ({
            ...goal,
            target_unit: 'minutes',
            frequency: 1,
            frequency_unit: 'day',
            is_additive: true,
            goal_group_id: 8,
          })),
        },
        unit: 'minutes',
      },
    ];
    let current: any[] = options;
    return {
      options,
      /** The eligible habits the store holds once the next refresh lands. */
      serve(next: any[]) {
        current = next;
      },
      refresh: jest.fn(async () => true),
      currentOptions: jest.fn(() => current),
      manager: {
        prepareLogUnit: jest.fn(() => ctx),
        reserveLogUnitContext: jest.fn(),
        discardLogUnitContext: jest.fn(),
        reconcileReservedLogUnitContext: jest.fn(),
        commitLogUnitContext: jest.fn(async (_ctx: unknown, options: any) => {
          options.onCommitted(confirmed);
          return confirmed;
        }),
      },
      onNewHabit: jest.fn(),
    };
  }

  function authenticateHabitOwner() {
    setActiveUser(1);
    mockHabitToken = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: '1', exp: 4102444800 })).toString('base64url')}.signature`;
  }

  afterEach(() => {
    // Unmount scope subscribers before changing the owner or restoring hook mocks.
    cleanup();
    mockHabitToken = undefined;
    setActiveUser(null);
    jest.useRealTimers();
  });

  it('canonical habit binding exposes the current eligible linked habit without injection', async () => {
    authenticateHabitOwner();
    const row = habitBindings().options[0]!.habit as Habit;
    row.goals.forEach((goal) => {
      goal.frequency_unit = 'per_day';
    });
    useHabitStore.getState().setHabits([row]);
    const load = jest.spyOn(habitManager, 'loadHabits').mockResolvedValue(undefined);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: row.id })]);
    const view = render(<PracticeScreenWithHeader />);
    await waitFor(() =>
      expect(view.getByTestId('practice-linked-habit')).toHaveTextContent('Linked to Breath habit'),
    );
    expect(load).toHaveBeenCalledWith('UTC');
    view.unmount();
    load.mockRestore();
  });

  it('canonical habit binding opens the shared goal editor with session defaults after a saved sitting', async () => {
    authenticateHabitOwner();
    useHabitStore.getState().setHabits([]);
    const load = jest.spyOn(habitManager, 'loadHabits').mockResolvedValue(undefined);
    const view = render(<PracticeScreenWithHeader />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    await waitFor(() => expect(view.getByTestId('practice-habit-offer')).toBeTruthy());
    fireEvent.press(view.getByTestId('practice-habit-offer-link'));
    fireEvent.press(view.getByTestId('practice-habit-new'));
    expect(view.getByTestId('writing-habit-goals')).toBeTruthy();
    view.unmount();
    load.mockRestore();
  });

  for (const outcome of [
    'confirmed',
    'refused link',
    'account ABA',
    'missing credential',
  ] as const) {
    it(`canonical habit binding creates one atomic session ladder with ${outcome}`, async () => {
      authenticateHabitOwner();
      useHabitStore.getState().setHabits([]);
      const load = jest.spyOn(habitManager, 'loadHabits').mockResolvedValue(undefined);
      const row = habitBindings().options[0]!.habit as Habit;
      row.name = 'Breath Awareness';
      row.goals.forEach((goal) => {
        goal.target = 1;
        goal.target_unit = 'sessions';
        goal.frequency = 4;
        goal.frequency_unit = 'per_week';
      });
      let confirm!: (_result: { kept: boolean; habitId: number }) => void;
      const insert = jest.spyOn(habitManager, 'insertHabitAtWithId').mockImplementation(
        () =>
          new Promise((resolve) => {
            confirm = resolve;
          }),
      );
      mockUserPracticesLinkHabit.mockResolvedValue(sampleUserPractice({ habit_id: row.id }));
      if (outcome === 'refused link')
        mockUserPracticesLinkHabit.mockRejectedValueOnce(new Error('offline'));
      const view = render(<PracticeScreenWithHeader />);
      await openLogSheet(view.getByTestId, view.getByLabelText);
      await act(async () => {
        fireEvent.press(view.getByTestId('log-session-save'));
      });
      await waitFor(() => expect(view.getByTestId('practice-habit-offer')).toBeTruthy());
      fireEvent.press(view.getByTestId('practice-habit-offer-link'));
      fireEvent.press(view.getByTestId('practice-habit-new'));
      await act(async () => {
        fireEvent.press(view.getByTestId('writing-habit-goals-save'));
        fireEvent.press(view.getByTestId('writing-habit-goals-save'));
      });
      expect(insert).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledWith(
        {
          name: 'Breath Awareness',
          icon: '🧘',
          revealed: true,
          goals: {
            target_unit: 'sessions',
            frequency: 4,
            frequency_unit: 'per_week',
            low: 1,
            clear: 1,
            stretch: 1,
          },
        },
        0,
        'UTC',
      );
      if (outcome === 'account ABA') {
        setActiveUser(2);
        setActiveUser(1);
      }
      if (outcome === 'missing credential') mockHabitToken = undefined;
      await act(async () => {
        useHabitStore.getState().setHabits([row]);
        confirm({ kept: true, habitId: row.id });
      });
      if (outcome === 'account ABA' || outcome === 'missing credential') {
        expect(mockUserPracticesLinkHabit).not.toHaveBeenCalled();
        expect(view.queryByTestId('writing-habit-goals')).toBeNull();
      } else if (outcome === 'refused link') {
        await waitFor(() => expect(view.getByTestId('practice-habit-retry-link')).toBeTruthy());
        let finishRetry!: (_row: UserPractice) => void;
        mockUserPracticesLinkHabit.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishRetry = resolve;
            }),
        );
        await act(async () => {
          fireEvent.press(view.getByTestId('practice-habit-retry-link'));
          fireEvent.press(view.getByTestId('practice-habit-retry-link'));
        });
        expect(view.getByTestId('practice-habit-retry-link')).toBeDisabled();
        expect(
          view.queryByText(
            'Habit saved. We could not confirm its practice link. Try linking it again.',
          ),
        ).toBeNull();
        expect(insert).toHaveBeenCalledTimes(1);
        expect(mockUserPracticesLinkHabit).toHaveBeenCalledTimes(2);
        await act(async () => {
          finishRetry(sampleUserPractice({ habit_id: row.id }));
        });
        expect(view.queryByTestId('practice-habit-retry-link')).toBeNull();
      } else
        await waitFor(() =>
          expect(mockUserPracticesLinkHabit).toHaveBeenCalledWith(10, row.id, mockHabitToken),
        );
      view.unmount();
      insert.mockRestore();
      load.mockRestore();
    });
  }

  it('mounted habit controller logs only after the manual sitting is persisted', async () => {
    authenticateHabitOwner();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    let confirm!: (_value: unknown) => void;
    mockPracticeSessionsCreate.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const bindings = habitBindings();
    const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
    const saved = { id: 101, user_practice_id: 10, completed: true };
    await act(async () => {
      confirm(saved);
    });
    await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
    expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 10, 'UTC', expect.any(Date));
    expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ viaTimer: false }),
    );
    expect(view.getByText('Logged 10 minutes to Breath habit')).toBeTruthy();
    expect(view.queryByTestId('log-session-save')).toBeNull();
    expect(view.getByTestId('ritual-start')).toBeTruthy();
  });

  const asUnit = (option: any, unit: 'minutes' | 'sessions') => ({
    unit,
    habit: {
      ...option.habit,
      goals: option.habit.goals.map((goal: any) => ({ ...goal, target_unit: unit })),
    },
  });

  async function saveLinkedSitting(bindings: ReturnType<typeof habitBindings>) {
    authenticateHabitOwner();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    const view = render(<PracticeScreenWithHeader habitBindings={bindings as any} />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    return view;
  }

  describe('current habit unit before a sitting is logged (#3384)', () => {
    it('refreshes the habit before preparing the log', async () => {
      const bindings = habitBindings();
      const order: string[] = [];
      bindings.refresh.mockImplementation(async () => {
        order.push('refresh');
        return true;
      });
      bindings.manager.prepareLogUnit.mockImplementation((() => {
        order.push('prepare');
        return { operationId: 'op', habitId: 25, amount: 10, serverGoalId: 30, isDemoSeed: false };
      }) as any);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
      expect(order).toEqual(['refresh', 'prepare']);
      expect(view.getByText('Logged 10 minutes to Breath habit')).toBeTruthy();
    });

    it('logs to a linked habit whose first load had not finished when the sitting was saved', async () => {
      const bindings = habitBindings();
      const loaded = bindings.options[0];
      bindings.options.length = 0;
      bindings.serve([loaded]);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 10, 'UTC', expect.any(Date));
      expect(view.getByText('Logged 10 minutes to Breath habit')).toBeTruthy();
    });

    it('posts one session, never 10 sessions, after another device changes minutes to sessions', async () => {
      const bindings = habitBindings();
      bindings.serve([asUnit(bindings.options[0], 'sessions')]);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledTimes(1);
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 1, 'UTC', expect.any(Date));
      expect(view.getByText('Logged a session to Breath habit')).toBeTruthy();
    });

    it('posts the measured minutes after another device changes sessions to minutes', async () => {
      const bindings = habitBindings();
      bindings.options[0] = asUnit(bindings.options[0], 'sessions');
      bindings.serve([asUnit(bindings.options[0], 'minutes')]);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledTimes(1);
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 10, 'UTC', expect.any(Date));
      expect(view.getByText('Logged 10 minutes to Breath habit')).toBeTruthy();
    });

    it('does not log to a habit that was deleted or no longer counts minutes or sessions', async () => {
      const bindings = habitBindings();
      bindings.serve([]);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() =>
        expect(
          view.getByText(
            "This sitting wasn't logged to Breath habit: it is no longer a habit that counts minutes or sessions. Your practice is saved.",
          ),
        ).toBeTruthy(),
      );
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
      expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
      expect(view.queryByTestId('practice-habit-retry-log')).toBeNull();
      expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    });

    it('says so when the habit cannot be read, then logs once on a current-owner retry', async () => {
      const bindings = habitBindings();
      bindings.refresh.mockResolvedValueOnce(false);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() =>
        expect(
          view.getByText(
            "Couldn't confirm the current goal for Breath habit, so this sitting isn't logged there yet. Your practice is saved.",
          ),
        ).toBeTruthy(),
      );
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
      expect(view.queryByText(/Logged/)).toBeNull();
      bindings.serve([asUnit(bindings.options[0], 'sessions')]);
      await act(async () => {
        fireEvent.press(view.getByTestId('practice-habit-retry-log'));
      });
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 1, 'UTC', expect.any(Date));
      expect(view.getByText('Logged a session to Breath habit')).toBeTruthy();
      expect(view.queryByTestId('practice-habit-retry-log')).toBeNull();
      expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    });

    it('treats a rejected refresh as unreadable rather than dropping the log silently', async () => {
      const bindings = habitBindings();
      bindings.refresh.mockRejectedValueOnce(new Error('offline'));
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(view.getByTestId('practice-habit-retry-log')).toBeTruthy());
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
    });

    it('retries a failed habit write under its original operation identity', async () => {
      const bindings = habitBindings();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      bindings.manager.commitLogUnitContext.mockRejectedValueOnce(new Error('offline'));
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(view.getByTestId('practice-habit-retry-log')).toBeTruthy());
      expect(view.getByText("Couldn't log to Breath habit")).toBeTruthy();
      const firstCtx = bindings.manager.commitLogUnitContext.mock.calls[0]![0];
      await act(async () => {
        fireEvent.press(view.getByTestId('practice-habit-retry-log'));
      });
      await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(2));
      expect(bindings.refresh).toHaveBeenCalledTimes(2);
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledTimes(1);
      expect(bindings.manager.commitLogUnitContext.mock.calls[1]![0]).toBe(firstCtx);
      expect(view.getByText('Logged 10 minutes to Breath habit')).toBeTruthy();
    });

    it('does not resend a failed write whose habit unit has since changed', async () => {
      const bindings = habitBindings();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      bindings.manager.commitLogUnitContext.mockRejectedValueOnce(new Error('offline'));
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(view.getByTestId('practice-habit-retry-log')).toBeTruthy());
      bindings.serve([asUnit(bindings.options[0], 'sessions')]);
      await act(async () => {
        fireEvent.press(view.getByTestId('practice-habit-retry-log'));
      });
      await waitFor(() =>
        expect(
          view.getByText(
            "This sitting wasn't logged to Breath habit: its goal unit changed after the first try. Your practice is saved.",
          ),
        ).toBeTruthy(),
      );
      expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1);
      expect(bindings.manager.prepareLogUnit).toHaveBeenCalledTimes(1);
    });

    it('drops held work and notices when the account switches during the refresh', async () => {
      const bindings = habitBindings();
      let answer!: (_fresh: boolean) => void;
      bindings.refresh.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      );
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(bindings.refresh).toHaveBeenCalledTimes(1));
      setActiveUser(2);
      setActiveUser(1);
      await act(async () => {
        answer(true);
      });
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
      expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
      expect(view.queryByText(/Logged|Couldn't|wasn't logged/)).toBeNull();
    });

    it('refuses a retry once the account has switched away and back', async () => {
      const bindings = habitBindings();
      bindings.refresh.mockResolvedValueOnce(false);
      const view = await saveLinkedSitting(bindings);
      await waitFor(() => expect(view.getByTestId('practice-habit-retry-log')).toBeTruthy());
      const retry = view.getByTestId('practice-habit-retry-log');
      setActiveUser(2);
      setActiveUser(1);
      await act(async () => {
        fireEvent.press(retry);
      });
      expect(bindings.refresh).toHaveBeenCalledTimes(1);
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
    });
  });

  it('canonical habit binding posts the current server unit after a remote minutes to sessions change', async () => {
    authenticateHabitOwner();
    const row = habitBindings().options[0]!.habit as Habit;
    row.goals.forEach((goal) => {
      goal.frequency_unit = 'per_day';
    });
    useHabitStore.getState().setHabits([row]);
    const load = jest.spyOn(habitManager, 'loadHabits').mockResolvedValue(undefined);
    const refresh = jest.spyOn(habitManager, 'refreshHabits').mockImplementation(async () => {
      useHabitStore
        .getState()
        .setHabits([
          { ...row, goals: row.goals.map((goal) => ({ ...goal, target_unit: 'sessions' })) },
        ]);
      return true;
    });
    const prepare = jest.spyOn(habitManager, 'prepareLogUnit').mockReturnValue(null);
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: row.id })]);
    const view = render(<PracticeScreenWithHeader />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    expect(refresh).toHaveBeenCalledWith('UTC');
    expect(prepare).toHaveBeenCalledWith(row.id, 1, 'UTC', expect.any(Date));
    view.unmount();
    for (const spy of [load, refresh, prepare]) spy.mockRestore();
  });

  it('mounted habit controller offers an unlinked saved sitting and confirms the chosen link', async () => {
    authenticateHabitOwner();
    const bindings = habitBindings();
    const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    expect(view.queryByTestId('practice-habit-offer')).toBeNull();
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    await waitFor(() => expect(view.getByTestId('practice-habit-offer')).toBeTruthy());
    fireEvent.press(view.getByTestId('practice-habit-offer-link'));
    expect(view.getByTestId('practice-habit-picker')).toBeTruthy();
    let link!: (_value: UserPractice) => void;
    mockUserPracticesLinkHabit.mockReturnValueOnce(
      new Promise((resolve) => {
        link = resolve;
      }),
    );
    fireEvent.press(view.getByTestId('practice-habit-choose-25'));
    expect(mockUserPracticesLinkHabit).toHaveBeenCalledWith(10, 25, mockHabitToken);
    expect(view.queryByTestId('practice-linked-habit')).toBeNull();
    await act(async () => {
      link(sampleUserPractice({ habit_id: 25 }));
    });
    expect(view.getByTestId('practice-linked-habit')).toHaveTextContent('Linked to Breath habit');
    expect(view.queryByTestId('practice-habit-picker')).toBeNull();
    expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
  });

  it('mounted habit controller logs a real completed timer without replacing its save', async () => {
    authenticateHabitOwner();
    jest.useFakeTimers();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    const bindings = habitBindings();
    const view = render(<PracticeScreen habitBindings={bindings} />);
    await waitFor(() => expect(view.getByTestId('ritual-start')).toBeTruthy());
    fireEvent.press(view.getByTestId('ritual-start'));
    await act(async () => {
      jest.advanceTimersByTime(11 * 60 * 1000);
    });
    await waitFor(() => expect(view.getByTestId('insight-skip')).toBeTruthy());
    expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(view.getByTestId('insight-skip'));
    });
    await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
    expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    expect(bindings.manager.prepareLogUnit).toHaveBeenCalledWith(25, 10, 'UTC', expect.any(Date));
    expect(view.getByTestId('ritual-start')).toBeTruthy();
  });

  it('mounted habit controller ignores a held outgoing practice confirmation after direct account ABA', async () => {
    authenticateHabitOwner();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    let confirm!: (_value: unknown) => void;
    mockPracticeSessionsCreate.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const bindings = habitBindings();
    const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    setActiveUser(2);
    setActiveUser(1);
    await act(async () => {
      confirm({ id: 102, user_practice_id: 10, completed: true });
    });
    expect(bindings.manager.reserveLogUnitContext).not.toHaveBeenCalled();
    expect(bindings.manager.commitLogUnitContext).not.toHaveBeenCalled();
    expect(view.queryByTestId('practice-habit-offer')).toBeNull();
  });

  it('mounted habit controller clears a link during held habit work without a stale success notice', async () => {
    authenticateHabitOwner();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    const bindings = habitBindings();
    let release!: (_result: any) => void;
    bindings.manager.commitLogUnitContext.mockImplementationOnce(
      async (_ctx: unknown, options: any) => {
        const result = await new Promise<any>((resolve) => {
          release = resolve;
        });
        options.onCommitted(result);
        return result;
      },
    );
    const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
    await openLogSheet(view.getByTestId, view.getByLabelText);
    await act(async () => {
      fireEvent.press(view.getByTestId('log-session-save'));
    });
    await waitFor(() => expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1));
    mockUserPracticesLinkHabit.mockResolvedValueOnce(sampleUserPractice({ habit_id: null }));
    fireEvent.press(view.getByTestId('practice-habit-change'));
    await act(async () => {
      fireEvent.press(view.getByTestId('practice-habit-clear'));
    });
    expect(view.queryByTestId('practice-linked-habit')).toBeNull();
    const result = { streak: 1, milestones: [], reason_code: 'completed', day_units: 10 };
    await act(async () => {
      release(result);
    });
    expect(bindings.manager.reconcileReservedLogUnitContext).toHaveBeenCalledTimes(1);
    expect(bindings.manager.discardLogUnitContext).toHaveBeenCalledTimes(1);
    expect(view.queryByText('Logged 10 minutes to Breath habit')).toBeNull();
    expect(view.queryByTestId('practice-habit-offer')).toBeNull();
    expect(view.getByTestId('ritual-start')).toBeTruthy();
  });

  it('mounted habit controller hands new creation the practice name and fences its retained confirmation', async () => {
    authenticateHabitOwner();
    const bindings = habitBindings();
    const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
    await waitFor(() => expect(view.getByTestId('ritual-start')).toBeTruthy());
    fireEvent.press(view.getByLabelText('Open Practice menu'));
    fireEvent.press(view.getByTestId('practice-drawer-link-habit'));
    expect(view.getByTestId('practice-habit-picker')).toBeTruthy();
    fireEvent.press(view.getByTestId('practice-habit-new'));
    expect(bindings.onNewHabit).toHaveBeenCalledWith('Breath Awareness', expect.any(Function));
    expect(view.queryByTestId('practice-habit-picker')).toBeNull();
    expect(view.getByTestId('ritual-start')).toBeTruthy();
    const confirmCreated = (
      bindings.onNewHabit.mock.calls[0] as unknown as [
        string,
        (option: unknown) => Promise<boolean>,
      ]
    )[1];
    setActiveUser(2);
    setActiveUser(1);
    await act(async () => {
      expect(await confirmCreated(bindings.options[0])).toBe(false);
    });
    expect(mockUserPracticesLinkHabit).not.toHaveBeenCalled();
  });

  describe('habit picker dismissal while a link change is pending (#3382)', () => {
    type LinkGate = { resolve: (_row: UserPractice) => void; reject: (_err: Error) => void };
    function holdLink(): LinkGate {
      const gate = {} as LinkGate;
      mockUserPracticesLinkHabit.mockReturnValueOnce(
        new Promise<UserPractice>((resolve, reject) => {
          gate.resolve = resolve;
          gate.reject = reject;
        }),
      );
      return gate;
    }
    async function openPicker(linkedHabit: number | null) {
      authenticateHabitOwner();
      mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: linkedHabit })]);
      const view = render(<PracticeScreenWithHeader habitBindings={habitBindings()} />);
      await waitFor(() => expect(view.getByTestId('ritual-start')).toBeTruthy());
      fireEvent.press(view.getByLabelText('Open Practice menu'));
      fireEvent.press(view.getByTestId('practice-drawer-link-habit'));
      expect(view.getByTestId('practice-habit-picker')).toBeTruthy();
      return view;
    }
    function tryEveryDismissal(view: ReturnType<typeof render>) {
      expect(view.getByTestId('practice-habit-cancel')).toBeDisabled();
      fireEvent.press(view.getByTestId('practice-habit-cancel'));
      act(() => {
        view.getByTestId('practice-habit-picker-modal').props.onRequestClose();
      });
      expect(view.getByTestId('practice-habit-picker')).toBeTruthy();
    }

    for (const write of ['choose', 'clear'] as const) {
      it(`keeps the picker open through Cancel and system back until a pending ${write} lands`, async () => {
        const view = await openPicker(write === 'clear' ? 25 : null);
        const gate = holdLink();
        fireEvent.press(
          view.getByTestId(write === 'clear' ? 'practice-habit-clear' : 'practice-habit-choose-25'),
        );
        expect(mockUserPracticesLinkHabit).toHaveBeenCalledWith(
          10,
          write === 'clear' ? null : 25,
          mockHabitToken,
        );
        tryEveryDismissal(view);
        await act(async () => {
          gate.resolve(sampleUserPractice({ habit_id: write === 'clear' ? null : 25 }));
        });
        expect(view.queryByTestId('practice-habit-picker')).toBeNull();
        if (write === 'clear') expect(view.queryByTestId('practice-linked-habit')).toBeNull();
        else {
          expect(view.getByTestId('practice-linked-habit')).toHaveTextContent(
            'Linked to Breath habit',
          );
        }
      });
    }

    it('reopens both ways out after a pending link fails, then a retry links for the current owner', async () => {
      const view = await openPicker(null);
      const gate = holdLink();
      fireEvent.press(view.getByTestId('practice-habit-choose-25'));
      tryEveryDismissal(view);
      await act(async () => {
        gate.reject(new Error('offline'));
      });
      expect(view.getByTestId('practice-habit-picker')).toBeTruthy();
      expect(view.getByTestId('practice-habit-cancel')).toBeEnabled();
      expect(view.queryByTestId('practice-linked-habit')).toBeNull();
      const retry = holdLink();
      fireEvent.press(view.getByTestId('practice-habit-choose-25'));
      tryEveryDismissal(view);
      await act(async () => {
        retry.resolve(sampleUserPractice({ habit_id: 25 }));
      });
      expect(mockUserPracticesLinkHabit).toHaveBeenCalledTimes(2);
      expect(view.queryByTestId('practice-habit-picker')).toBeNull();
      expect(view.getByTestId('practice-linked-habit')).toHaveTextContent('Linked to Breath habit');
    });

    it('closes the picker on an account switch and never applies the outgoing pending link', async () => {
      const view = await openPicker(null);
      const gate = holdLink();
      fireEvent.press(view.getByTestId('practice-habit-choose-25'));
      tryEveryDismissal(view);
      act(() => {
        setActiveUser(2);
      });
      expect(view.queryByTestId('practice-habit-picker')).toBeNull();
      act(() => {
        setActiveUser(1);
      });
      await act(async () => {
        gate.resolve(sampleUserPractice({ habit_id: 25 }));
      });
      expect(view.queryByTestId('practice-habit-picker')).toBeNull();
      expect(view.queryByTestId('practice-linked-habit')).toBeNull();
    });
  });

  for (const admission of ['mismatched', 'missing'] as const) {
    it(`mounted habit controller hides private link facts under ${admission} credentials`, async () => {
      authenticateHabitOwner();
      if (admission === 'mismatched') setActiveUser(2);
      else mockHabitToken = undefined;
      mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
      const bindings = habitBindings();
      const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
      await waitFor(() => expect(view.getByTestId('ritual-start')).toBeTruthy());
      expect(view.queryByTestId('practice-linked-habit')).toBeNull();
      expect(view.queryByText('Linked to Breath habit')).toBeNull();
      fireEvent.press(view.getByLabelText('Open Practice menu'));
      expect(view.queryByTestId('practice-drawer-link-habit')).toBeNull();
      expect(bindings.manager.prepareLogUnit).not.toHaveBeenCalled();
      expect(mockUserPracticesLinkHabit).not.toHaveBeenCalled();
    });
  }

  it('opens the log sheet without moving a fake clock (#3571)', async () => {
    authenticateHabitOwner();
    mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
    jest.useFakeTimers();
    try {
      const before = Date.now();
      const view = render(<PracticeScreenWithHeader habitBindings={habitBindings()} />);
      await openLogSheetSettled(view.getByTestId, view.getByLabelText);
      expect(Date.now()).toBe(before);
      view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  for (const nextOwner of ['same owner', 'account ABA'] as const) {
    it(`mounted habit controller reconciles an already committed result after unmount only for ${nextOwner}`, async () => {
      authenticateHabitOwner();
      mockUserPracticesList.mockResolvedValue([sampleUserPractice({ habit_id: 25 })]);
      const bindings = habitBindings();
      let release!: (_result: any) => void;
      bindings.manager.commitLogUnitContext.mockImplementationOnce(
        async (_ctx: unknown, options: any) => {
          const result = await new Promise<any>((resolve) => {
            release = resolve;
          });
          options.onCommitted(result);
          return result;
        },
      );
      const view = render(<PracticeScreenWithHeader habitBindings={bindings} />);
      await openLogSheetSettled(view.getByTestId, view.getByLabelText);
      await act(async () => {
        fireEvent.press(view.getByTestId('log-session-save'));
      });
      await settle();
      expect(bindings.manager.commitLogUnitContext).toHaveBeenCalledTimes(1);
      view.unmount();
      if (nextOwner === 'account ABA') {
        setActiveUser(2);
        setActiveUser(1);
      }
      await act(async () => {
        release({ streak: 1, milestones: [], reason_code: 'completed', day_units: 10 });
      });
      expect(bindings.manager.reconcileReservedLogUnitContext).toHaveBeenCalledTimes(
        nextOwner === 'same owner' ? 1 : 0,
      );
      expect(bindings.manager.discardLogUnitContext).toHaveBeenCalledTimes(1);
      expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    });
  }

  it('logs a past sitting from the drawer and reconciles the weekly count', async () => {
    mockInsights.mockResolvedValueOnce(weeklyBuckets(2)).mockResolvedValueOnce(weeklyBuckets(3));
    const { getByTestId, getByLabelText, getByText, queryByTestId } = render(
      <PracticeScreenWithHeader />,
    );
    await openLogSheet(getByTestId, getByLabelText);

    await act(async () => {
      fireEvent.press(getByTestId('log-session-save'));
    });

    expect(mockPracticeSessionsCreate).toHaveBeenCalledTimes(1);
    const payload = mockPracticeSessionsCreate.mock.calls[0][0];
    expect(payload).toEqual(expect.objectContaining({ user_practice_id: 10, completed: true }));
    expect(payload).not.toHaveProperty('duration_minutes');
    expect(payload).not.toHaveProperty('mode_metadata');
    await waitFor(() => expect(mockInsights).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getByText(/3 of \d+/)).toBeTruthy());
    expect(queryByTestId('log-session-save')).toBeNull();
  });

  it('rolls back the optimistic increment and names the window on a 422', async () => {
    mockInsights.mockResolvedValueOnce(weeklyBuckets(2));
    mockPracticeSessionsCreate.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status 422'), {
        name: 'ApiError',
        status: 422,
        detail: 'Value error, started_at is too far in the past',
      }),
    );
    const { getByTestId, getByLabelText, getByText } = render(<PracticeScreenWithHeader />);
    await openLogSheet(getByTestId, getByLabelText);

    await act(async () => {
      fireEvent.press(getByTestId('log-session-save'));
    });

    await waitFor(() => expect(getByTestId('log-session-error')).toBeTruthy());
    expect(getByTestId('log-session-error').props.children).toBe(LOG_WINDOW_REFUSED_COPY);
    expect(getByText(/2 of \d+/)).toBeTruthy();
    expect(mockInsights).toHaveBeenCalledTimes(1);
  });

  it('leaves the ritual engine untouched across a manual log', async () => {
    mockInsights.mockResolvedValueOnce(weeklyBuckets(2)).mockResolvedValueOnce(weeklyBuckets(3));
    const { getByTestId, getByLabelText, queryByTestId } = render(<PracticeScreenWithHeader />);
    await openLogSheet(getByTestId, getByLabelText);

    await act(async () => {
      fireEvent.press(getByTestId('log-session-save'));
    });

    await waitFor(() => expect(queryByTestId('log-session-save')).toBeNull());
    expect(getByTestId('ritual-start')).toBeTruthy();
    expect(getByTestId('practice-tab-switcher')).toBeTruthy();
    expect(queryByTestId('active-practice-save-error')).toBeNull();
  });

  it('offers no log row, and no sheet, when no practice is set for the stage', async () => {
    mockUserPracticesList.mockResolvedValue([]);
    const { getByTestId, getByLabelText, queryByTestId } = render(<PracticeScreenWithHeader />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Practice menu'));

    expect(queryByTestId('practice-drawer-log')).toBeNull();
    expect(queryByTestId('log-session-save')).toBeNull();
  });
});
