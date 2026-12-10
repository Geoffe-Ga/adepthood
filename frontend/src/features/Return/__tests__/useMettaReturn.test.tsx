/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { RETURN_TRIAGE_SAVE_ERROR } from '../returnCopy';

import type {
  HabitTriageAnswer,
  MettaReturnState,
  ReleasedHabit,
  ReturnArc,
  ReturnWeek,
} from '@/api';
import type * as UserScope from '@/storage/userScope';
import type * as DateUtils from '@/utils/dateUtils';

// Construct a fixture credential from explicit non-secret claims, never a stored token.
const mockToken = [
  Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: '1', exp: 4102444800 })).toString('base64url'),
  'test-signature',
].join('.');
jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: mockToken, userTimezone: 'Pacific/Kiritimati' }),
}));
jest.mock('@/storage/userScope', () => ({
  ...jest.requireActual<typeof UserScope>('@/storage/userScope'),
  getActiveUser: () => 1,
  getActiveUserGeneration: () => 1,
}));
jest.mock('@/storage/useActiveUser', () => ({
  useActiveUser: () => 1,
  useActiveUserGeneration: () => 1,
}));

type RealUseState = (_initial: unknown) => [unknown, (_next: unknown) => void];

// When armed, record every state dispatch so the unmount-guard tests can assert
// that no dispatch reaches the hook after it has been torn down — the one signal
// React 18 leaves observable (a post-unmount setState is otherwise a silent no-op).
let mockUnmountTrackingArmed = false;
const mockPostUnmountDispatches: unknown[] = [];

function mockWrapUseState(realUseState: unknown): (_initial: unknown) => [unknown, unknown] {
  const useStateFn = realUseState as RealUseState;
  return (initial) => {
    const [value, setValue] = useStateFn(initial);
    const trackedSetValue = (next: unknown): void => {
      if (mockUnmountTrackingArmed) mockPostUnmountDispatches.push(next);
      setValue(next);
    };
    return [value, trackedSetValue];
  };
}

jest.mock('react', () => {
  const actual = jest.requireActual('react') as Record<string, unknown>;
  return { ...actual, useState: mockWrapUseState(actual.useState) };
});

const mockState = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<MettaReturnState>>;
const mockStart = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<ReturnArc>>;
const mockPause = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<ReturnArc>>;
const mockResume = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<ReturnArc>>;
const mockLeave = jest.fn() as jest.MockedFunction<(_token?: string) => Promise<ReturnArc>>;
const mockDismissOffer = jest.fn() as jest.MockedFunction<
  (_token?: string) => Promise<MettaReturnState>
>;
const mockTriage = jest.fn() as jest.MockedFunction<
  (_answer: HabitTriageAnswer, _token?: string) => Promise<MettaReturnState>
>;
const mockDeferTriage = jest.fn() as jest.MockedFunction<
  (_token?: string) => Promise<MettaReturnState>
>;
const mockSettleRescore = jest.fn() as jest.MockedFunction<
  (_habitIds: number[], _token?: string) => Promise<MettaReturnState>
>;
const mockRecommit = jest.fn() as jest.MockedFunction<
  (_habitIds: number[], _token?: string) => Promise<ReleasedHabit[]>
>;
const mockRelaunch = jest.fn() as jest.MockedFunction<
  (_token?: string) => Promise<MettaReturnState>
>;
const mockLoadStages = jest.fn() as jest.MockedFunction<
  (_token?: string, _tz?: string | null) => Promise<void>
>;
jest.mock('@/features/Map/services/stageService', () => ({
  stageService: {
    loadStages: (...a: unknown[]) =>
      (mockLoadStages as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));
const mockSit = jest.fn() as jest.MockedFunction<
  (_startedAt: string, _endedAt: string, _token?: string) => Promise<ReturnArc>
>;

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api') as Record<string, unknown>;
  return {
    ...actual,
    mettaReturn: {
      state: (...a: unknown[]) => (mockState as unknown as (...x: unknown[]) => unknown)(...a),
      start: (...a: unknown[]) => (mockStart as unknown as (...x: unknown[]) => unknown)(...a),
      pause: (...a: unknown[]) => (mockPause as unknown as (...x: unknown[]) => unknown)(...a),
      resume: (...a: unknown[]) => (mockResume as unknown as (...x: unknown[]) => unknown)(...a),
      leave: (...a: unknown[]) => (mockLeave as unknown as (...x: unknown[]) => unknown)(...a),
      dismissOffer: (...a: unknown[]) =>
        (mockDismissOffer as unknown as (...x: unknown[]) => unknown)(...a),
      triage: (...a: unknown[]) => (mockTriage as unknown as (...x: unknown[]) => unknown)(...a),
      deferTriage: (...a: unknown[]) =>
        (mockDeferTriage as unknown as (...x: unknown[]) => unknown)(...a),
      settleRescore: (...a: unknown[]) =>
        (mockSettleRescore as unknown as (...x: unknown[]) => unknown)(...a),
      recommit: (...a: unknown[]) =>
        (mockRecommit as unknown as (...x: unknown[]) => unknown)(...a),
      sit: (...a: unknown[]) => (mockSit as unknown as (...x: unknown[]) => unknown)(...a),
      relaunch: (...a: unknown[]) =>
        (mockRelaunch as unknown as (...x: unknown[]) => unknown)(...a),
    },
  };
});

const mockUseContractionSignalActive = jest.fn() as jest.MockedFunction<() => boolean>;
jest.mock('../contractionSignal', () => ({
  useContractionSignalActive: () => mockUseContractionSignalActive(),
}));

const mockSaveDismissed = jest.fn() as jest.MockedFunction<(_value: boolean) => Promise<void>>;
const mockLoadDismissed = jest.fn() as jest.MockedFunction<() => Promise<boolean>>;
jest.mock('@/storage/returnOfferStorage', () => ({
  saveReturnOfferDismissed: (...a: unknown[]) =>
    (mockSaveDismissed as unknown as (...x: unknown[]) => unknown)(...a),
  loadReturnOfferDismissed: (...a: unknown[]) =>
    (mockLoadDismissed as unknown as (...x: unknown[]) => unknown)(...a),
}));

const { useMettaReturn } = require('../useMettaReturn');
const { todayInUserTZ } = require('@/utils/dateUtils') as typeof DateUtils;

function week(overrides: Partial<ReturnWeek> = {}): ReturnWeek {
  return {
    week_number: 1,
    focus: 'self',
    title: 'Toward yourself',
    framing: 'Begin where you already are.',
    ...overrides,
  };
}

function fiveWeeks(): ReturnWeek[] {
  return [1, 2, 3, 4, 5].map((n) => week({ week_number: n }));
}

function arc(overrides: Partial<ReturnArc> = {}): ReturnArc {
  return {
    started_at: '2026-06-24T00:00:00Z',
    paused: false,
    week: 1,
    focus: 'self',
    complete: false,
    ...overrides,
  };
}

function stateResult(overrides: Partial<MettaReturnState> = {}): MettaReturnState {
  return {
    eligible: true,
    weeks: fiveWeeks(),
    arc: null,
    offer_episode: 'opaque-current-episode',
    offer_dismissed: false,
    released_habits: [],
    ...overrides,
  };
}

function releasedHabit(overrides: Partial<ReleasedHabit> = {}): ReleasedHabit {
  return { habit_id: 1, name: 'Morning pages', icon: '📓', recommitted: false, ...overrides };
}

beforeEach(() => {
  mockState.mockReset();
  mockStart.mockReset();
  mockPause.mockReset();
  mockResume.mockReset();
  mockLeave.mockReset();
  mockDismissOffer.mockReset();
  mockTriage.mockReset();
  mockDeferTriage.mockReset();
  mockSettleRescore.mockReset();
  mockRecommit.mockReset();
  mockRelaunch.mockReset();
  mockLoadStages.mockReset();
  mockLoadStages.mockResolvedValue(undefined);
  mockUseContractionSignalActive.mockReset();
  mockSaveDismissed.mockReset();
  mockLoadDismissed.mockReset();

  mockState.mockResolvedValue(stateResult());
  mockStart.mockResolvedValue(arc());
  mockPause.mockResolvedValue(arc({ paused: true }));
  mockResume.mockResolvedValue(arc({ paused: false }));
  mockLeave.mockResolvedValue(arc());
  mockDismissOffer.mockResolvedValue(stateResult({ offer_dismissed: true }));
  mockRecommit.mockResolvedValue([]);
  mockUseContractionSignalActive.mockReturnValue(false);
  mockSaveDismissed.mockResolvedValue(undefined);
  mockLoadDismissed.mockResolvedValue(false);

  mockUnmountTrackingArmed = false;
  mockPostUnmountDispatches.length = 0;
});

describe('useMettaReturn', () => {
  it('loads state on mount and exposes eligible/weeks/arc', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));
    expect(result.current.weeks).toHaveLength(5);
    expect(result.current.arc).toBeNull();
  });

  describe('loaded — whether the first read has settled (#3973)', () => {
    it('is false before the read lands and true once it has', async () => {
      let land: (_state: MettaReturnState) => void = () => undefined;
      mockState.mockReturnValue(
        new Promise<MettaReturnState>((resolve) => {
          land = resolve;
        }),
      );
      const { result } = renderHook(() => useMettaReturn());
      expect(result.current.loaded).toBe(false);
      await act(async () => {
        land(stateResult({ eligible: true, arc: arc() }));
      });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.arc).not.toBeNull();
    });

    it('settles on a failed read too, so a caller never waits on it forever', async () => {
      mockState.mockRejectedValue(new Error('network error'));
      const { result } = renderHook(() => useMettaReturn());
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.arc).toBeNull();
    });

    it('is true at once when the read is disabled, since nothing will be read', () => {
      const { result } = renderHook(() => useMettaReturn({ enabled: false }));
      expect(result.current.loaded).toBe(true);
      expect(mockState).not.toHaveBeenCalled();
    });

    it('stays true through a refresh, so a re-read never flashes a loading state', async () => {
      const { result, rerender } = renderHook(
        ({ refreshKey }: { refreshKey: number }) => useMettaReturn({ refreshKey }),
        { initialProps: { refreshKey: 0 } },
      );
      await waitFor(() => expect(result.current.loaded).toBe(true));
      mockState.mockReturnValue(new Promise<MettaReturnState>(() => undefined));
      rerender({ refreshKey: 1 });
      expect(result.current.loaded).toBe(true);
    });
  });

  it('offerVisible is false when the contraction signal is inactive, even if eligible', async () => {
    mockUseContractionSignalActive.mockReturnValue(false);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));
    expect(result.current.offerVisible).toBe(false);
  });

  it('offerVisible is true when eligible, no arc, and the contraction signal is active', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.offerVisible).toBe(true));
  });

  it('offerVisible is false when ineligible, even with an active contraction signal', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: false, arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.weeks).toHaveLength(5));
    expect(result.current.offerVisible).toBe(false);
  });

  it('offerVisible is false when an arc already exists, even with an active signal', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc() }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());
    expect(result.current.offerVisible).toBe(false);
  });

  it('dismissOffer hides the offer, calls the API, and persists the cache flag', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.offerVisible).toBe(true));

    await act(async () => {
      await result.current.dismissOffer();
    });

    expect(result.current.offerVisible).toBe(false);
    expect(mockDismissOffer).toHaveBeenCalledTimes(1);
    expect(mockSaveDismissed).toHaveBeenCalledWith(
      { userId: 1, episode: 'opaque-current-episode' },
      true,
    );
  });

  it('server offer_dismissed true hides the offer even when the cache is empty', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockLoadDismissed.mockResolvedValue(false);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null, offer_dismissed: true }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));
    expect(result.current.offerVisible).toBe(false);
  });

  it('a persisted dismissal keeps the offer hidden on reload', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockLoadDismissed.mockResolvedValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null, offer_dismissed: true }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));
    expect(result.current.offerVisible).toBe(false);
  });

  it('same-episode pending decline survives an uncertain server response', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockLoadDismissed.mockResolvedValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null, offer_dismissed: false }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockDismissOffer).toHaveBeenCalledTimes(1));
    expect(result.current.offerVisible).toBe(false);
  });

  it('falls back to the cached dismissal flag when state() rejects', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockLoadDismissed.mockResolvedValue(true);
    mockState.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockState).toHaveBeenCalledTimes(1));
    expect(result.current.offerVisible).toBe(false);
  });

  it('dismissOffer keeps the offer hidden even if the API call rejects', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    mockDismissOffer.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.offerVisible).toBe(true));

    await act(async () => {
      await result.current.dismissOffer();
    });

    expect(mockDismissOffer).toHaveBeenCalledTimes(1);
    expect(result.current.offerVisible).toBe(false);
  });

  it('start calls the API and updates arc to week 1, self', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    mockStart.mockResolvedValue(arc({ week: 1, focus: 'self' }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));

    await act(async () => {
      await result.current.start();
    });

    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(result.current.arc?.week).toBe(1);
    expect(result.current.arc?.focus).toBe('self');
  });

  it('pause surfaces the API error and leaves the arc unchanged', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ paused: false }) }));
    mockPause.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await expect(result.current.pause()).rejects.toThrow('network error');
    });

    expect(mockPause).toHaveBeenCalledTimes(1);
    expect(result.current.arc?.paused).toBe(false);
  });

  it('recordSit notes the sit and marks today on the arc (#3951)', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc() }));
    mockSit.mockResolvedValue(arc({ last_sat_on: '2026-12-04' }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await result.current.recordSit('2026-12-04T15:00:00.000Z', '2026-12-04T15:20:00.000Z');
    });

    expect(mockSit).toHaveBeenCalledWith(
      '2026-12-04T15:00:00.000Z',
      '2026-12-04T15:20:00.000Z',
      expect.any(String),
    );
    expect(result.current.arc?.last_sat_on).toBe('2026-12-04');
  });

  it("satToday reads the arc's last sit against today in the user's own zone", async () => {
    const today = todayInUserTZ('Pacific/Kiritimati');
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ last_sat_on: today }) }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.satToday).toBe(true));
  });

  it('satToday is false on a day not yet sat, and before any sit at all', async () => {
    mockState.mockResolvedValue(
      stateResult({ eligible: true, arc: arc({ last_sat_on: '2001-01-01' }) }),
    );
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());
    expect(result.current.satToday).toBe(false);

    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc() }));
    const fresh = renderHook(() => useMettaReturn());
    await waitFor(() => expect(fresh.result.current.arc).not.toBeNull());
    expect(fresh.result.current.satToday).toBe(false);
  });

  it('recordSit surfaces a failed note and leaves the arc unmarked', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc() }));
    mockSit.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await expect(
        result.current.recordSit('2026-12-04T15:00:00.000Z', '2026-12-04T15:20:00.000Z'),
      ).rejects.toThrow('offline');
    });

    expect(result.current.arc?.last_sat_on ?? null).toBeNull();
  });

  it('resume calls the API and updates arc.paused', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ paused: true }) }));
    mockResume.mockResolvedValue(arc({ paused: false }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await result.current.resume();
    });

    expect(mockResume).toHaveBeenCalledTimes(1);
    expect(result.current.arc?.paused).toBe(false);
  });

  it('leave calls the API and clears the local arc', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc() }));
    mockLeave.mockResolvedValue(arc());
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await result.current.leave();
    });

    expect(mockLeave).toHaveBeenCalledTimes(1);
    expect(result.current.arc).toBeNull();
  });

  it('relaunch begins again at Beige, clears the arc, and re-reads the stages in the account zone (#3952)', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ complete: true }) }));
    mockRelaunch.mockResolvedValue(stateResult({ arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await result.current.relaunch();
    });

    expect(mockRelaunch).toHaveBeenCalledTimes(1);
    expect(mockRelaunch).toHaveBeenCalledWith(mockToken);
    expect(result.current.arc).toBeNull();
    expect(mockLoadStages).toHaveBeenCalledTimes(1);
    expect(mockLoadStages).toHaveBeenCalledWith(mockToken, 'Pacific/Kiritimati');
  });

  it('a relaunch the server took still resolves when the stage re-read fails', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ complete: true }) }));
    mockRelaunch.mockResolvedValue(stateResult({ arc: null }));
    mockLoadStages.mockRejectedValueOnce(new Error('network blip'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await expect(result.current.relaunch()).resolves.toBeUndefined();
    });

    expect(mockRelaunch).toHaveBeenCalledTimes(1);
    expect(result.current.arc).toBeNull();
  });

  it('a refused relaunch rejects, keeps the arc, and re-reads nothing', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: arc({ complete: true }) }));
    mockRelaunch.mockRejectedValue(new Error('409'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    await act(async () => {
      await expect(result.current.relaunch()).rejects.toThrow('409');
    });

    expect(result.current.arc?.complete).toBe(true);
    expect(mockLoadStages).not.toHaveBeenCalled();
  });

  it('silently swallows a state-load failure (no crash, defaults stay empty)', async () => {
    mockState.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockState).toHaveBeenCalledTimes(1));
    expect(result.current.eligible).toBe(false);
    expect(result.current.weeks).toEqual([]);
    expect(result.current.arc).toBeNull();
  });

  it('unmount guard: a late state resolution dispatches no state update on the dead hook', async () => {
    // A post-unmount setState is a silent no-op in React 18, so asserting on
    // `eligible` cannot distinguish the guard from its removal. Arm the state-
    // dispatch tracker instead and assert the late resolution reaches no setter.
    let resolveState: (_value: MettaReturnState) => void = () => {};
    mockState.mockReturnValue(
      new Promise<MettaReturnState>((resolve) => {
        resolveState = resolve;
      }),
    );
    const { result, unmount } = renderHook(() => useMettaReturn());
    unmount();
    mockUnmountTrackingArmed = true;

    await act(async () => {
      resolveState(stateResult({ eligible: true, arc: null }));
      await Promise.resolve();
    });

    expect(mockPostUnmountDispatches).toHaveLength(0);
    expect(result.current.eligible).toBe(false);
  });

  it('unmount guard: a late cached-dismissal resolution dispatches no state update on the dead hook', async () => {
    // Resolve an observed episode, then unmount during its scoped cache read.
    let resolveCache: (_value: boolean) => void = () => {};
    mockLoadDismissed.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveCache = resolve;
      }),
    );
    const { result, unmount } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockLoadDismissed).toHaveBeenCalledTimes(1));
    unmount();
    mockUnmountTrackingArmed = true;

    await act(async () => {
      resolveCache(true);
      await Promise.resolve();
    });

    expect(mockPostUnmountDispatches).toHaveLength(0);
    expect(result.current.offerVisible).toBe(false);
  });

  it('a delayed same-episode cache read stays quiet until its pending choice is known', async () => {
    mockUseContractionSignalActive.mockReturnValue(true);
    let resolveCache: (_value: boolean) => void = () => {};
    mockLoadDismissed.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveCache = resolve;
      }),
    );
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockLoadDismissed).toHaveBeenCalledTimes(1));
    expect(result.current.offerVisible).toBe(false);
    await act(async () => {
      resolveCache(true);
    });
    expect(result.current.offerVisible).toBe(false);
  });
});

describe('useMettaReturn — habit triage (#3953) and re-commit', () => {
  const answer: HabitTriageAnswer = { lock: [7], letGo: [8], rescore: [9] };

  it('asks the triage while the running arc reads pending, as the server says', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc({ triage: 'pending' }) }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.triageVisible).toBe(true));
    expect(result.current.triageDeferred).toBe(false);
  });

  it('a freshly started arc asks the triage on the answer to start', async () => {
    mockState.mockResolvedValue(stateResult({ eligible: true, arc: null }));
    mockStart.mockResolvedValue(arc({ triage: 'pending' }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.eligible).toBe(true));
    expect(result.current.triageVisible).toBe(false);

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.triageVisible).toBe(true);
  });

  it.each([
    ['answered', arc({ triage: 'answered' })],
    ['complete', arc({ triage: 'pending', complete: true })],
    ['predating triage', arc()],
  ])('asks nothing when the arc is %s', async (_label, shown) => {
    mockState.mockResolvedValue(stateResult({ arc: shown }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());
    expect(result.current.triageVisible).toBe(false);
  });

  it('answering sends the buckets, then takes the arc, rests and marks from the reply', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc({ triage: 'pending' }) }));
    mockTriage.mockResolvedValue(
      stateResult({
        arc: arc({ triage: 'answered' }),
        released_habits: [releasedHabit({ habit_id: 7 })],
        rescore_habit_ids: [9],
      }),
    );
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.triageVisible).toBe(true));

    await act(async () => {
      await expect(result.current.answerTriage(answer)).resolves.toBe(true);
    });

    expect(mockTriage).toHaveBeenCalledWith(answer, mockToken);
    expect(result.current.triageVisible).toBe(false);
    expect(result.current.releasedHabits.map((h: ReleasedHabit) => h.habit_id)).toEqual([7]);
    expect(result.current.rescoreHabitIds).toEqual([9]);
    expect(result.current.triagePending).toBe(false);
  });

  it('a failed answer keeps the triage open and says nothing changed', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc({ triage: 'pending' }) }));
    mockTriage.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.triageVisible).toBe(true));

    await act(async () => {
      await expect(result.current.answerTriage(answer)).resolves.toBe(false);
    });

    expect(result.current.triageVisible).toBe(true);
    expect(result.current.triageError).toBe(RETURN_TRIAGE_SAVE_ERROR);
    expect(result.current.triagePending).toBe(false);
  });

  it('not now closes the triage at once and records the deferral', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc({ triage: 'pending' }) }));
    let resolveDefer: (_state: MettaReturnState) => void = () => undefined;
    mockDeferTriage.mockReturnValue(
      new Promise((resolve) => {
        resolveDefer = resolve;
      }),
    );
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.triageVisible).toBe(true));

    let deferring: Promise<void> = Promise.resolve();
    act(() => {
      deferring = result.current.deferTriage();
    });
    expect(result.current.triageVisible).toBe(false);
    expect(result.current.triageDeferred).toBe(true);

    await act(async () => {
      resolveDefer(stateResult({ arc: arc({ triage: 'deferred' }) }));
      await deferring;
    });
    expect(mockDeferTriage).toHaveBeenCalledWith(mockToken);
    expect(result.current.triageDeferred).toBe(true);
  });

  it('a failed not now still leaves the card closed for now', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc({ triage: 'pending' }) }));
    mockDeferTriage.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.triageVisible).toBe(true));

    await act(async () => {
      await expect(result.current.deferTriage()).resolves.toBeUndefined();
    });

    expect(result.current.triageVisible).toBe(false);
  });

  it('reads the re-weigh marks and clears the ones a settle covered', async () => {
    mockState.mockResolvedValue(stateResult({ arc: null, rescore_habit_ids: [4, 5] }));
    mockSettleRescore.mockResolvedValue(stateResult({ arc: null, rescore_habit_ids: [5] }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.rescoreHabitIds).toEqual([4, 5]));

    await act(async () => {
      await result.current.settleRescore([4]);
    });

    expect(mockSettleRescore).toHaveBeenCalledWith([4], mockToken);
    expect(result.current.rescoreHabitIds).toEqual([5]);
  });

  it('a state with no marks reads as none to weigh', async () => {
    mockState.mockResolvedValue(stateResult({ arc: null }));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(mockState).toHaveBeenCalled());
    expect(result.current.rescoreHabitIds).toEqual([]);
  });

  it('recommit calls the api and updates releasedHabits from the response', async () => {
    mockState.mockResolvedValue(
      stateResult({
        eligible: true,
        arc: arc(),
        released_habits: [releasedHabit({ habit_id: 3, recommitted: false })],
      }),
    );
    mockRecommit.mockResolvedValue([releasedHabit({ habit_id: 3, recommitted: true })]);
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.releasedHabits).toHaveLength(1));

    await act(async () => {
      await result.current.recommit([3]);
    });

    expect(mockRecommit).toHaveBeenCalledWith([3], mockToken);
    expect(result.current.releasedHabits).toEqual([
      releasedHabit({ habit_id: 3, recommitted: true }),
    ]);
  });

  it('recommit stays silent when the api rejects, never throwing an unhandled rejection', async () => {
    // A rejected recommit (called as a fire-and-forget `void recommit(...)`)
    // must resolve gently and leave the
    // resting list untouched rather than surfacing an unhandled rejection.
    mockState.mockResolvedValue(
      stateResult({
        eligible: true,
        arc: arc(),
        released_habits: [releasedHabit({ habit_id: 3, recommitted: false })],
      }),
    );
    mockRecommit.mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.releasedHabits).toHaveLength(1));

    await act(async () => {
      await expect(result.current.recommit([3])).resolves.toBeUndefined();
    });

    expect(mockRecommit).toHaveBeenCalledWith([3], mockToken);
    expect(result.current.releasedHabits).toEqual([
      releasedHabit({ habit_id: 3, recommitted: false }),
    ]);
  });

  it('seeds releasedHabits from the loaded state on mount', async () => {
    mockState.mockResolvedValue(
      stateResult({
        eligible: true,
        arc: arc(),
        released_habits: [releasedHabit({ habit_id: 9, name: 'Journaling' })],
      }),
    );
    const { result } = renderHook(() => useMettaReturn());
    await waitFor(() => expect(result.current.arc).not.toBeNull());

    expect(result.current.releasedHabits).toEqual([
      releasedHabit({ habit_id: 9, name: 'Journaling' }),
    ]);
  });
});

describe('useMettaReturn read options (#3142)', () => {
  it('reads nothing while disabled, and reads once enabled', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc() }));
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMettaReturn({ enabled }),
      { initialProps: { enabled: false } },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockState).not.toHaveBeenCalled();
    expect(result.current.arc).toBeNull();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.arc).not.toBeNull());
    expect(mockState).toHaveBeenCalledTimes(1);
  });

  it('re-reads the state when the refresh key moves', async () => {
    mockState.mockResolvedValue(stateResult({ arc: arc() }));
    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: number }) => useMettaReturn({ refreshKey }),
      { initialProps: { refreshKey: 0 } },
    );
    await waitFor(() => expect(result.current.arc).not.toBeNull());
    expect(mockState).toHaveBeenCalledTimes(1);

    // Left elsewhere (the Notification Center): the next read has no arc.
    mockState.mockResolvedValue(stateResult({ arc: null }));
    rerender({ refreshKey: 1 });
    await waitFor(() => expect(result.current.arc).toBeNull());
    expect(mockState).toHaveBeenCalledTimes(2);
  });
});
