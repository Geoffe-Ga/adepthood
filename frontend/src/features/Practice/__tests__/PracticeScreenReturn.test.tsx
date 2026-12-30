/* eslint-env jest */
// The Return on the Practice tab (#3973): while an arc runs, the player plays
// this week's metta in place of the person's own practice, and the drawer's
// Practice details open the week's details. Mirrors the drawer-nav harness.
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, render, waitFor, fireEvent } from '@testing-library/react-native';
import { useSyncExternalStore, type ReactElement } from 'react';

import type {
  FrequencyResponse,
  PracticeInsightsResponse,
  PracticeItem,
  PracticeSessionResponse,
  UserPractice,
  WeekCountResponse,
} from '../../../api';
import PracticeScreen from '../PracticeScreen';

import type { ReturnArc, ReturnWeek } from '@/api';
import { installSessionTokenGetter } from '@/api/sessionToken';
import { METTA_PRACTICE_NAMES } from '@/features/Return/returnWeekPractice';
import type { ReturnPractice } from '@/features/Return/useReturnPractice';
import { setActiveUser } from '@/storage/userScope';
import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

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

const WEEK: ReturnWeek = {
  week_number: 2,
  focus: 'benefactor',
  title: 'Someone who has held you',
  framing: 'Bring to mind someone whose care once steadied you.',
};

const ARC: ReturnArc = {
  started_at: '2026-12-01T00:00:00Z',
  paused: false,
  week: 2,
  focus: 'benefactor',
  complete: false,
};

const mockRecordSit = jest.fn((_startedAt: string, _endedAt: string) => Promise.resolve());
let mockReturnPractice: ReturnPractice;
jest.mock('@/features/Return/useReturnPractice', () => ({
  useReturnPractice: () => mockReturnPractice,
}));

function running(overrides: Partial<ReturnPractice> = {}): ReturnPractice {
  return {
    loaded: true,
    arc: ARC,
    week: WEEK,
    satToday: false,
    recordSit: mockRecordSit,
    ...overrides,
  };
}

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

const mockPracticesList = jest
  .fn<(...args: unknown[]) => Promise<PracticeItem[]>>()
  .mockResolvedValue([samplePractice()]);
const mockUserPracticesList = jest
  .fn<(...args: unknown[]) => Promise<UserPractice[]>>()
  .mockResolvedValue([]);
const mockUserPracticesCreate = jest
  .fn<(...args: unknown[]) => Promise<UserPractice>>()
  .mockResolvedValue(sampleUserPractice());
const mockUserPracticesCustomize = jest
  .fn<(...args: unknown[]) => Promise<UserPractice>>()
  .mockResolvedValue(sampleUserPractice());
const mockPracticeSessionsCreate = jest
  .fn<(...args: unknown[]) => Promise<PracticeSessionResponse>>()
  .mockResolvedValue({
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
const mockWeekCount = jest
  .fn<(...args: unknown[]) => Promise<WeekCountResponse>>()
  .mockResolvedValue({ count: 2 });
const mockInsights = jest
  .fn<(...args: unknown[]) => Promise<PracticeInsightsResponse>>()
  .mockRejectedValue(new Error('insights unavailable'));
const mockFrequency = jest
  .fn<(...args: unknown[]) => Promise<FrequencyResponse>>()
  .mockResolvedValue(sampleFrequency);

jest.mock('../../../api', () => ({
  practices: {
    listAll: (...args: unknown[]) => mockPracticesList(...args),
    get: jest.fn(),
  },
  userPractices: {
    create: (...args: unknown[]) => mockUserPracticesCreate(...args),
    list: (...args: unknown[]) => mockUserPracticesList(...args),
    customize: (...args: unknown[]) => mockUserPracticesCustomize(...args),
  },
  practiceSessions: {
    create: (...args: unknown[]) => mockPracticeSessionsCreate(...args),
    weekCount: (...args: unknown[]) => mockWeekCount(...args),
    insights: (...args: unknown[]) => mockInsights(...args),
  },
  frequency: {
    current: (...args: unknown[]) => mockFrequency(...args),
  },
}));

jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ token: 'test-token', userTimezone: 'UTC' }),
}));

const mockNavigate = jest.fn();
const mockRootNavigate = jest.fn();
// PracticeScreen installs its header-left drawer toggle through
// useAppNavigation (useScreenDrawer), which calls navigation.setOptions in a
// layout effect on every mount. The store relays the installed headerLeft
// into the same render tree as the screen so the Modal-based drawer opens
// in-tree and its rows are pressable.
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
  useAppRoute: () => ({ key: 'Practice-test', name: 'Practice', params: {} }),
}));

const mockFocusCallbacks: Array<() => void | (() => void)> = [];
jest.mock('@react-navigation/native', () => {
  const reactMod = jest.requireActual('react') as {
    useEffect: (_cb: () => undefined | (() => void), _deps: unknown[]) => void;
  };
  return {
    ...(jest.requireActual('@react-navigation/native') as object),
    useNavigation: () => ({ navigate: mockRootNavigate }),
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
  activateKeepAwakeAsync: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  deactivateKeepAwake: jest.fn(),
  useKeepAwake: jest.fn(),
}));

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  selectionAsync: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));

const subscribeHeaderLeft = (onChange: () => void): (() => void) => {
  headerLeftStore.listeners.add(onChange);
  return () => headerLeftStore.listeners.delete(onChange);
};

// Renders the screen's headerLeft toggle in the same tree as the screen, so the
// drawer opens in-tree and its rows are pressable.
const PracticeScreenWithHeader = (): ReactElement => {
  const headerLeft = useSyncExternalStore(subscribeHeaderLeft, () => headerLeftStore.current);
  return (
    <>
      {headerLeft === undefined ? null : headerLeft()}
      <PracticeScreen />
    </>
  );
};

describe('the Return on the Practice tab (#3973)', () => {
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
    useDepthPreferencesStore.setState({
      enable_habits: true,
      enable_practices: true,
      enable_course: true,
    });
    mockReturnPractice = running();
  });

  it("holds on the loading state until the Return's first read settles", () => {
    mockReturnPractice = running({ loaded: false, arc: null, week: null });
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    expect(getByTestId('practice-loading')).toBeTruthy();
    expect(queryByTestId('return-practice-player')).toBeNull();
    // Nothing of the person's own practice is read while the tab cannot yet say
    // which practice it plays.
    expect(mockUserPracticesList).not.toHaveBeenCalled();
  });

  it("plays this week's metta in place of the person's own practice while an arc runs", () => {
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    expect(getByTestId('return-practice-player')).toBeTruthy();
    expect(getByTestId('return-practice-name')).toHaveTextContent(METTA_PRACTICE_NAMES.benefactor);
    expect(getByTestId('return-practice-position')).toHaveTextContent('The Return · Week 2 of 5');
    expect(getByTestId('meditation-time-remaining')).toHaveTextContent('20:00');
    // On the umber ground, under the top inset, with no catalog switcher.
    expect(getByTestId('practice-screen-safe-area')).toBeTruthy();
    expect(queryByTestId('practice-tab-switcher')).toBeNull();
    // The person's own practice is untouched: read only for its habit link, never assigned.
    expect(mockUserPracticesCreate).not.toHaveBeenCalled();
  });

  it("shows the week's practices at the foot, and moves them when a sit is noted (#4157)", async () => {
    const claims = Buffer.from(JSON.stringify({ sub: '1', exp: 4102444800 }));
    installSessionTokenGetter(
      () => `eyJhbGciOiJIUzI1NiJ9.${claims.toString('base64url')}.signature`,
    );
    setActiveUser(1);
    jest.useFakeTimers();
    try {
      const { getByTestId } = render(<PracticeScreen />);
      await waitFor(() => expect(getByTestId('week-count-text')).toHaveTextContent('2 of 4'));
      mockWeekCount.mockResolvedValue({ count: 3 });
      fireEvent.press(getByTestId('ritual-start'));
      act(() => {
        jest.advanceTimersByTime(21 * 60_000);
      });
      await waitFor(() => expect(getByTestId('week-count-text')).toHaveTextContent('3 of 4'));
    } finally {
      jest.useRealTimers();
      setActiveUser(null);
      installSessionTokenGetter(null);
    }
  });

  it("opens the week's practice details from the drawer, and nothing else", () => {
    const { getByLabelText, getByTestId, queryByTestId } = render(<PracticeScreenWithHeader />);
    fireEvent.press(getByLabelText('Open Practice menu'));
    expect(getByTestId('drawer-nav-Practice')).toBeTruthy();
    expect(queryByTestId('practice-drawer-browse')).toBeNull();
    expect(queryByTestId('practice-drawer-log')).toBeNull();
    fireEvent.press(getByTestId('practice-drawer-details'));
    expect(mockRootNavigate).toHaveBeenCalledWith('ReturnPracticeDetail', { week: WEEK });
  });

  it("is the person's own practice again once no arc runs", async () => {
    mockReturnPractice = running({ arc: null, week: null });
    const { getByTestId, queryByTestId } = render(<PracticeScreen />);
    await waitFor(() => expect(getByTestId('practice-empty-state')).toBeTruthy());
    expect(queryByTestId('return-practice-player')).toBeNull();
    expect(mockUserPracticesList).toHaveBeenCalled();
  });

  it('notes a finished sit on the arc, never as a practice session', async () => {
    jest.useFakeTimers();
    try {
      const { getByTestId } = render(<PracticeScreen />);
      fireEvent.press(getByTestId('ritual-start'));
      act(() => {
        jest.advanceTimersByTime(21 * 60_000);
      });
      await waitFor(() => expect(mockRecordSit).toHaveBeenCalledTimes(1));
      expect(mockPracticeSessionsCreate).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
