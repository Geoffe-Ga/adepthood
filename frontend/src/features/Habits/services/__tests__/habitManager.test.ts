import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { waitFor } from '@testing-library/react-native';
import { validate as uuidValidate } from 'uuid';

let mockHabitDemoMode = false;

jest.mock('../../../../config', () => ({
  get HABIT_DEMO_MODE() {
    return mockHabitDemoMode;
  },
}));

// Keep the real ``toLocalHabit`` mapper (the load path now delegates to it and
// these tests assert its tier/notification sanitizing) while stubbing only the
// network namespaces habitManager calls.
jest.mock('../../../../api', () => ({
  ...jest.requireActual<typeof ApiModule>('../../../../api'),
  habits: {
    listAll: jest.fn(() => Promise.resolve([])),
    create: jest.fn(() => Promise.resolve({})),
    update: jest.fn(() => Promise.resolve({})),
    delete: jest.fn(() => Promise.resolve({})),
    updateGoalUnits: jest.fn(() => Promise.resolve([])),
  },
  goalCompletions: {
    create: jest.fn(() => Promise.resolve({})),
  },
  goals: {
    update: jest.fn(() => Promise.resolve({})),
  },
  goalGroups: {
    list: jest.fn(() => Promise.resolve([])),
  },
  // The program-start seam (#3097): by default the server accepts the picked
  // day and echoes it back as the local midnight it stored.
  stages: {
    setProgramStart: jest.fn((day: string) =>
      Promise.resolve({
        program_started_at: `${day}T12:00:00Z`,
        calendar_stage: 1,
        calendar_week: 1,
        current_stage: 1,
        cycle_number: 1,
        program_start_window: { earliest: '2025-01-01', latest: '2026-12-31' },
      }),
    ),
    // The pass seam (#3728): by default the server opens the pass on the
    // picked day and echoes it back as the anchor in force.
    openPass: jest.fn((day: string) =>
      Promise.resolve({
        program_started_at: `${day}T12:00:00Z`,
        calendar_stage: 1,
        calendar_week: 1,
        current_stage: 1,
        cycle_number: 2,
        program_start_window: null,
        days_until_start: 0,
        pending_pass_starts_on: null,
        pass_start_window: { earliest: '2025-01-01', latest: '2027-12-31' },
      }),
    ),
    programCalendar: jest.fn(() => Promise.reject(new Error('not stubbed'))),
    listAll: jest.fn(() => Promise.resolve([])),
  },
}));

jest.mock('../../../../storage/habitStorage', () => {
  const loadPending = jest.fn(() => Promise.resolve([]));
  const clearPending = jest.fn(() => Promise.resolve(undefined));
  const replacePending = jest.fn((_entries: unknown[]) => Promise.resolve(undefined));
  return {
    capturePendingCheckInScope: jest.requireActual<typeof HabitStorageModule>(
      '../../../../storage/habitStorage',
    ).capturePendingCheckInScope,
    saveHabits: jest.fn(() => Promise.resolve(undefined)),
    loadHabits: jest.fn(() => Promise.resolve(null)),
    savePendingCheckIn: jest.fn(() => Promise.resolve(undefined)),
    loadPendingCheckIns: loadPending,
    clearPendingCheckIns: clearPending,
    replacePendingCheckIns: replacePending,
    // These older policy tests assert the resulting queue. Translate selective
    // removal into that result; replayRace tests exercise real storage races.
    removePendingCheckIns: jest.fn(async (completed: unknown[]) => {
      const pending = (await loadPending.mock.results.at(-1)?.value) as unknown[];
      const remaining = [...pending];
      for (const entry of completed) {
        const index = remaining.findIndex((item) => JSON.stringify(item) === JSON.stringify(entry));
        if (index >= 0) remaining.splice(index, 1);
      }
      if (remaining.length === 0) await clearPending();
      else await replacePending(remaining);
    }),
    recordDroppedCheckIn: jest.fn(() => Promise.resolve(undefined)),
    loadDroppedCheckIns: jest.fn(() => Promise.resolve([])),
    clearDroppedCheckIns: jest.fn(() => Promise.resolve(undefined)),
  };
});

// A stateful in-memory stand-in for the replay head's out-of-band retry record
// (#2473). Stateful rather than a bare ``jest.fn`` so a test can seed the record
// one replay pass would have left and read back what the next pass wrote.
let mockReplayState: unknown = null;

jest.mock('../../../../storage/checkInReplayState', () => ({
  loadCheckInReplayState: jest.fn(() => Promise.resolve(mockReplayState)),
  saveCheckInReplayState: jest.fn((state: unknown) => {
    mockReplayState = state;
    return Promise.resolve(undefined);
  }),
  clearCheckInReplayState: jest.fn(() => {
    mockReplayState = null;
    return Promise.resolve(undefined);
  }),
}));

jest.mock('../../hooks/useHabitNotifications', () => ({
  updateHabitNotifications: jest.fn(() => Promise.resolve([])),
  cancelForHabit: jest.fn(() => Promise.resolve(undefined)),
}));

jest.mock('expo-notifications', () => ({
  SchedulableTriggerInputTypes: { DAILY: 'daily', WEEKLY: 'weekly' },
}));

jest.mock('react-native', () => ({
  Alert: { alert: jest.fn() },
  // ``select`` as well as ``OS``: these suites replace ``react-native``
  // wholesale, and the navigation context the habit hooks now read goes
  // through it. A stub missing a real API is a gap in the stub.
  Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
  StyleSheet: { create: (s: Record<string, unknown>) => s },
}));

import type * as ApiModule from '../../../../api';
import type { CheckInResult } from '../../../../api';
import {
  ApiError,
  ApiTimeoutError,
  ApiValidationError,
  habits as habitsApi,
  goalCompletions as goalCompletionsApi,
  goalGroups as goalGroupsApi,
  goals as goalsApi,
  stages as stagesApi,
} from '../../../../api';
import { beginAuthSession } from '../../../../api/sessionToken';
import { parseISODate, toISODate } from '../../../../components/DatePicker';
import {
  PASS_START_NOT_SAVED_COPY,
  PROGRAM_START_PENDING_COPY,
} from '../../../../features/Program/programAnchor';
import type * as HabitStorageModule from '../../../../storage/habitStorage';
import {
  saveHabits,
  loadHabits,
  clearDroppedCheckIns,
  loadDroppedCheckIns,
  loadPendingCheckIns,
  clearPendingCheckIns,
  recordDroppedCheckIn,
  replacePendingCheckIns,
} from '../../../../storage/habitStorage';
import { loadPendingProgramStart } from '../../../../storage/pendingProgramStart';
import { setActiveUser } from '../../../../storage/userScope';
import type { DroppedCheckInState } from '../../../../store/useDroppedCheckInStore';
import { useHabitStore } from '../../../../store/useHabitStore';
import { programStage, programWeek, useProgramStore } from '../../../../store/useProgramStore';
import { useWritingHabitLinkStore } from '../../../../store/useWritingHabitLinkStore';
import { dayKeyInTZ } from '../../../../utils/dateUtils';
import { buildMergePlan, buildReviewRows } from '../../components/onboardingReview';
import { HABIT_DEFAULTS } from '../../HabitDefaults';
import type { Goal, Habit, HabitMergePlan, OnboardingHabit } from '../../Habits.types';
import {
  buildPagedHabits,
  calculateHabitStartDate,
  calculateTodaysProgress,
  carryoverSlot,
  countCarryover,
  stageAtIndex,
} from '../../HabitUtils';
import { cancelForHabit } from '../../hooks/useHabitNotifications';
import {
  applyGoalUpdate,
  HABIT_ORDER_NOT_SAVED_COPY,
  HABIT_ROWS_NOT_MOVED_COPY,
  habitManager,
  PASS_HABITS_NOT_MOVED_COPY,
} from '../habitManager';
import { habitSyncScopeKey } from '../habitSyncScope';
import { MAX_CHECK_IN_REPLAY_ATTEMPTS, MIN_POISON_AGE_MS, checkInIdentity } from '../replayPolicy';

const makeHabit = (overrides: Partial<Habit> = {}): Habit => ({
  id: 1,
  stage: 'Beige',
  name: 'Test Habit',
  icon: '\u{1F9D8}',
  streak: 0,
  energy_cost: 1,
  energy_return: 2,
  start_date: new Date('2025-01-01'),
  goals: [
    {
      id: 1,
      title: 'Low',
      tier: 'low',
      target: 1,
      target_unit: 'units',
      frequency: 1,
      frequency_unit: 'per_day',
      is_additive: true,
    },
    {
      id: 2,
      title: 'Clear',
      tier: 'clear',
      target: 2,
      target_unit: 'units',
      frequency: 1,
      frequency_unit: 'per_day',
      is_additive: true,
    },
    {
      id: 3,
      title: 'Stretch',
      tier: 'stretch',
      target: 3,
      target_unit: 'units',
      frequency: 1,
      frequency_unit: 'per_day',
      is_additive: true,
    },
  ],
  completions: [],
  revealed: true,
  ...overrides,
});

// A frozen stand-in for the ``-Date.now()`` placeholder ``buildAddedHabit``
// mints, so the synthetic-id cases never drift with the clock.
const SYNTHETIC_HABIT_ID = -1_756_000_000_000;

// Ids well outside the demo seed's 1..10 habit / 1..30 goal ranges, so an
// assertion on them cannot pass by coincidence.
const SERVER_HABIT_ID = 42;
const SERVER_GOAL_IDS = [91, 92, 93];

/** A demo placeholder tile: a positive, truthy, entirely fabricated id. */
const makeDemoHabit = (overrides: Partial<Habit> = {}): Habit =>
  makeHabit({ isDemoSeed: true, ...overrides });

/** A pre-sync added habit: negative habit id, negative goal ids, minted on this device. */
const makeSyntheticHabit = (overrides: Partial<Habit> = {}): Habit =>
  makeHabit({
    id: SYNTHETIC_HABIT_ID,
    hasClientMintedIds: true,
    goals: makeHabit().goals.map((g, i) => ({ ...g, id: SYNTHETIC_HABIT_ID - i - 1 })),
    ...overrides,
  });

// Deliberately inside the 1..10 habit / 1..30 goal range the server also uses,
// so no assertion can pass by the id merely looking fabricated.
const SCAFFOLD_HABIT_ID = 3;
const SCAFFOLD_GOAL_IDS = [7, 8, 9];

/** An onboarding scaffold row: positive ids in the server's own range, minted on this device. */
const makeScaffoldHabit = (overrides: Partial<Habit> = {}): Habit =>
  makeHabit({
    id: SCAFFOLD_HABIT_ID,
    name: 'Scaffold',
    hasClientMintedIds: true,
    goals: makeHabit().goals.map((g, i) => ({ ...g, id: SCAFFOLD_GOAL_IDS[i]! })),
    ...overrides,
  });

/** A row the server really issued ids for. */
const makeServerHabit = (overrides: Partial<Habit> = {}): Habit =>
  makeHabit({
    id: SERVER_HABIT_ID,
    name: 'Real',
    goals: makeHabit().goals.map((g, i) => ({ ...g, id: SERVER_GOAL_IDS[i]! })),
    ...overrides,
  });

/** Goal ids in the order they were POSTed, so a test can pin both count and value. */
const postedGoalIds = (): number[] =>
  (goalCompletionsApi.create as jest.Mock).mock.calls.map(
    (call) => (call[0] as { goal_id: number }).goal_id,
  );

/**
 * The habit list of the most recent cache write. "Nothing was written" and "an
 * empty list was written" are the same invariant, so an uncalled saveHabits
 * reads as an empty payload.
 */
const lastPersisted = (): Habit[] => {
  const call = (saveHabits as jest.Mock).mock.calls.at(-1);
  if (!call) return [];
  return call[0] as Habit[];
};

interface DroppedStore {
  getState: () => DroppedCheckInState;
}

// Required lazily so a missing store module fails only the tests that read it.
const droppedStore = (): DroppedStore =>
  (
    require('../../../../store/useDroppedCheckInStore') as {
      useDroppedCheckInStore: DroppedStore;
    }
  ).useDroppedCheckInStore;

// Fixed so the program-clock assertions never drift with the calendar.
const FIXED_TODAY = new Date(2026, 5, 1);
const DEVICE_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// The demo seed as it looks once AsyncStorage hands it back on a later launch.
const CACHED_DEMO_TILES: Habit[] = HABIT_DEFAULTS.map((habit): Habit => ({
  ...habit,
  revealed: true,
  completions: [],
  isDemoSeed: true,
}));

/** Server-default goal shape returned by the post-recovery re-fetch (#286 tests). */
const freshServerGoal = (id: number, title: string, tier: string, target: number) => ({
  id,
  title,
  tier,
  target,
  target_unit: 'units',
  frequency: 1,
  frequency_unit: 'per_day',
  is_additive: true,
});

const resetStore = () => {
  useHabitStore.setState({ habits: [], loading: false, error: null, serverSync: null });
  // ``buildAddedHabit`` now reads the program anchor, so an anchor derived by an
  // earlier test would leak forward and make every add test order-dependent.
  // Set directly: a storage hydrate is a no-op once a server anchor is adopted.
  useProgramStore.setState({
    programStartDay: null,
    programStartDate: null,
    anchorSource: null,
    programStartWindow: null,
    programStartLocked: false,
  });
};

beforeEach(() => {
  mockHabitDemoMode = false;
  resetStore();
  jest.clearAllMocks();
});

describe('habitManager', () => {
  describe('refreshHabits (#2861)', () => {
    it('resolves true when the server list was read', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await expect(habitManager.refreshHabits('UTC')).resolves.toBe(true);
    });

    it('resolves false when the read failed, even though a cache kept the list on screen', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await expect(habitManager.refreshHabits('UTC')).resolves.toBe(false);
      expect(useHabitStore.getState().error).toBeNull();
    });

    it('records an authoritative read for the live account and session (#3328)', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.refreshHabits('UTC');

      expect(useHabitStore.getState().serverSync).toEqual({
        scope: habitSyncScopeKey(),
        status: 'ok',
      });
    });

    it('records a failed read even when a cache kept the list on screen (#3328)', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await habitManager.refreshHabits('UTC');
      errorSpy.mockRestore();

      expect(useHabitStore.getState().serverSync).toEqual({
        scope: habitSyncScopeKey(),
        status: 'failed',
      });
    });

    it('clears a failed read while the retry is in flight, and keeps a confirmed one (#3328)', async () => {
      const scope = habitSyncScopeKey();
      const held = () => {
        let release!: (_rows: never) => void;
        const promise = new Promise<never>((resolve) => {
          release = resolve;
        });
        (habitsApi.listAll as jest.Mock).mockReturnValueOnce(promise);
        return () => release([] as never);
      };
      (loadHabits as jest.Mock)
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce(null as never);
      useHabitStore.getState().setServerSync({ scope, status: 'failed' });

      const releaseRetry = held();
      const retry = habitManager.refreshHabits('UTC');
      expect(useHabitStore.getState().serverSync).toBeNull();
      releaseRetry();
      await retry;
      expect(useHabitStore.getState().serverSync).toEqual({ scope, status: 'ok' });

      const releaseRefetch = held();
      const refetch = habitManager.refreshHabits('UTC');
      expect(useHabitStore.getState().serverSync).toEqual({ scope, status: 'ok' });
      releaseRefetch();
      await refetch;
    });

    it('does not let a later failed refetch unconfirm a read this session confirmed (#3328)', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const scope = habitSyncScopeKey();
      useHabitStore.getState().setServerSync({ scope, status: 'ok' });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await habitManager.refreshHabits('UTC');
      errorSpy.mockRestore();

      expect(useHabitStore.getState().serverSync).toEqual({ scope, status: 'ok' });
    });

    it('records nothing for a read the account changed under (#3328)', async () => {
      let release!: (_rows: never) => void;
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockReturnValueOnce(
        new Promise<never>((resolve) => {
          release = resolve;
        }),
      );
      const load = habitManager.refreshHabits('UTC');
      await waitFor(() => expect(habitsApi.listAll).toHaveBeenCalledTimes(1));
      beginAuthSession();
      release([] as never);
      await load;
      expect(useHabitStore.getState().serverSync).toBeNull();
    });
  });

  describe('loadHabits', () => {
    it('keeps a successful empty API response truthful when there is no cache', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().loading).toBe(false);
      expect(useHabitStore.getState().habits).toEqual([]);
      expect(useHabitStore.getState().error).toBeNull();
    });

    it('does not install demo history after an API failure outside explicit demo mode', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits).toEqual([]);
      expect(useHabitStore.getState().error).toMatch(/couldn't load your habits/i);
      errorSpy.mockRestore();
    });

    it('installs unlocked demo fixtures only after a failure in explicit demo mode', async () => {
      // The locked-by-default rule targets real onboarding-seeded and
      // user-created habits. Explicit demo mode may show FALLBACK_HABITS after
      // the server is unreachable and no cache exists; locking them would
      // render the demo behind a wall of padlocks.
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      mockHabitDemoMode = true;
      await habitManager.loadHabits();

      const habits = useHabitStore.getState().habits;
      expect(habits.length).toBeGreaterThan(0);
      expect(habits.every((h) => h.isDemoSeed === true)).toBe(true);
      expect(habits.every((h) => h.revealed === true)).toBe(true);
      errorSpy.mockRestore();
    });

    it('mapApiHabits reads the revealed flag from the API response instead of hardcoding true', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 5,
          name: 'Stretch',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          revealed: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits[0]!.revealed).toBe(false);
    });

    it('does NOT seed FALLBACK_HABITS when the live store already has habits', async () => {
      // Cache empty + API empty + live store has habits → leave them alone.
      const userBuilt: Habit[] = [makeHabit({ id: 1, name: 'My Habit' })];
      useHabitStore.setState({ habits: userBuilt });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();

      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.name).toBe('My Habit');
    });

    it('does NOT seed FALLBACK_HABITS when the live store has habits and the API throws', async () => {
      // Symmetric guard for ``handleApiError`` — same invariant as above.
      const userBuilt: Habit[] = [makeHabit({ id: 1, name: 'My Habit' })];
      useHabitStore.setState({ habits: userBuilt });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('boom') as never);

      await habitManager.loadHabits();

      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.name).toBe('My Habit');
    });

    it('replays cached goal customizations after stuck-user recovery (#286)', async () => {
      // The cached clear goal carries a user customization (30 minutes)
      // that never reached the server before the stuck state began.
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, target: 30, target_unit: 'minutes' } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      // Only the customized goal is replayed — defaults that already match
      // the server are not re-PUT.
      expect(goalsApi.update).toHaveBeenCalledTimes(1);
      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ tier: 'clear', target: 30, target_unit: 'minutes' }),
      );
      // And the user sees their customization immediately, not the default.
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.target).toBe(30);
      expect(clear.target_unit).toBe('minutes');
    });

    it('replays days_of_week customizations after recovery (#426)', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, days_of_week: ['Mon', 'Wed'] } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ days_of_week: ['Mon', 'Wed'] }),
      );
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.days_of_week).toEqual(['Mon', 'Wed']);
    });

    it('restores a surviving goal-group association during replay (#425)', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, target: 30, goal_group_id: 5 } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (goalGroupsApi.list as jest.Mock).mockResolvedValueOnce([
        { id: 5, name: 'Morning Flow' },
      ] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ goal_group_id: 5 }),
      );
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.goal_group_id).toBe(5);
    });

    it('drops a goal-group id the server no longer knows (#425)', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, target: 30, goal_group_id: 7 } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (goalGroupsApi.list as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ goal_group_id: null }),
      );
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.goal_group_id ?? null).toBeNull();
    });

    it('replays goal fields even when the goal-group list is unavailable (#425)', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, target: 30, goal_group_id: 5 } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (goalGroupsApi.list as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      // The target customization still replays; the unverifiable
      // association is dropped rather than failing the recovery.
      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ target: 30, goal_group_id: null }),
      );
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.target).toBe(30);
    });

    it('one failed replay PUT does not abort the remaining goals (#286)', async () => {
      // Both clear AND stretch carry customizations; the clear PUT fails.
      // Best-effort-per-goal is the core design choice: stretch must still
      // replay, and the store must keep the server default for clear only.
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) => {
        if (g.tier === 'clear') return { ...g, target: 30, target_unit: 'minutes' };
        if (g.tier === 'stretch') return { ...g, target: 40, target_unit: 'minutes' };
        return g;
      });
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);
      (goalsApi.update as jest.Mock)
        .mockRejectedValueOnce(new Error('server hiccup') as never)
        .mockResolvedValueOnce({} as never);

      await habitManager.loadHabits();

      // The clear failure did not abort the stretch replay.
      expect(goalsApi.update).toHaveBeenCalledTimes(2);
      const goals = useHabitStore.getState().habits[0]!.goals;
      const clear = goals.find((g) => g.tier === 'clear')!;
      const stretch = goals.find((g) => g.tier === 'stretch')!;
      // Stretch (accepted) shows the customization; clear (rejected) keeps
      // the server default rather than lying about unsaved state.
      expect(stretch.target).toBe(40);
      expect(stretch.target_unit).toBe('minutes');
      expect(clear.target).toBe(2);
      expect(clear.target_unit).toBe('units');
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('recovers stuck users by pushing cached habits when the server has none', async () => {
      // Stuck-user state: the user's original onboarding sync silently
      // failed long ago (e.g. against the broken pre-#280 schema), so the
      // cache holds habits with synthetic ids while the server has zero
      // habits. Without recovery, every log POST 404s forever — the
      // server has nothing to match the synthetic ``goal_id`` against.
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      // First GET: empty (stuck state). Second GET (after recovery push):
      // the habit re-appears with its newly-assigned server id.
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      // The recovery push went out for the stuck habit.
      expect(habitsApi.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Pranayama' }));
      // And the store now reflects the server's real autoincrement id.
      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.id).toBe(99);
    });

    it('does NOT push cached habits when the server already has habits', async () => {
      // Sanity check: ordinary "API has my habits" path must not retrigger
      // the recovery push — that would create duplicates server-side.
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(habitsApi.create).not.toHaveBeenCalled();
    });

    it('uses cached habits when available and then replaces with API data', async () => {
      const cached: Habit[] = [makeHabit({ id: 99, name: 'Cached' })];
      (loadHabits as jest.Mock).mockResolvedValueOnce(cached as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 2,
          name: 'From API',
          icon: '\u{1F680}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          notification_times: null,
          notification_frequency: null,
          notification_days: null,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      const { habits, error } = useHabitStore.getState();
      expect(error).toBeNull();
      expect(habits).toHaveLength(1);
      expect(habits[0]!.name).toBe('From API');
      expect(saveHabits).toHaveBeenCalled();
    });

    it('re-anchors the universal program calendar to the earliest loaded habit start_date', async () => {
      // Returning user: cache empty, the master anchor was wiped on logout,
      // but the server still has the user's habits. The Habits screen derives
      // each tile from its own ``start_date`` so it keeps progressing, but
      // Map/Practice/Course/Journal read the program anchor — which only
      // ``onboardingSave`` ever set. Without a reload-time re-sync the anchor
      // stays null and those screens silently fall back to divergent values.
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 1,
          name: 'Survive',
          icon: '\u{1F9D8}',
          start_date: '2026-01-08',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
        {
          id: 2,
          name: 'Belong',
          icon: '\u{1F49C}',
          start_date: '2026-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Purple',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      const anchor = useProgramStore.getState().programStartDate;
      expect(anchor).not.toBeNull();
      expect(anchor!.getFullYear()).toBe(2026);
      expect(anchor!.getMonth()).toBe(0);
      expect(anchor!.getDate()).toBe(1);
    });

    it('does NOT anchor an explicitly enabled demo fallback to its fixture dates', async () => {
      // A demo build with no cache and an unreachable server may seed the
      // hard-coded demo tiles (2025 dates). Those are placeholders, not a real
      // program start, so the master anchor must stay null.
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockHabitDemoMode = true;
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits.length).toBeGreaterThan(0);
      expect(useProgramStore.getState().programStartDate).toBeNull();
      errorSpy.mockRestore();
    });

    it('clears a demo fallback when a repeat load gets a successful empty response', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockHabitDemoMode = true;
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock)
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock)
        .mockRejectedValueOnce(new Error('offline') as never)
        .mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();
      await habitManager.loadHabits();

      const anchor = useProgramStore.getState().programStartDate;
      expect(useHabitStore.getState().habits).toEqual([]);
      expect(anchor).toBeNull();
      expect(programStage(anchor, FIXED_TODAY)).toBeNull();
      expect(programWeek(anchor, FIXED_TODAY)).toBeNull();
      errorSpy.mockRestore();
    });

    it('does NOT anchor the program calendar to the demo seed on a repeat load after an API failure', async () => {
      // Same repeat-load hazard down the ``handleApiError`` seeding path.
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockHabitDemoMode = true;
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock)
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock)
        .mockRejectedValueOnce(new Error('boom') as never)
        .mockRejectedValueOnce(new Error('boom') as never);

      await habitManager.loadHabits();
      await habitManager.loadHabits();

      const anchor = useProgramStore.getState().programStartDate;
      expect(useHabitStore.getState().habits.length).toBeGreaterThan(0);
      expect(anchor).toBeNull();
      expect(programStage(anchor, FIXED_TODAY)).toBeNull();
      expect(programWeek(anchor, FIXED_TODAY)).toBeNull();
      errorSpy.mockRestore();
    });

    it('removes legacy demo tiles restored from cache outside demo mode', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock).mockResolvedValueOnce(CACHED_DEMO_TILES as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();

      const anchor = useProgramStore.getState().programStartDate;
      expect(useHabitStore.getState().habits).toEqual([]);
      expect(saveHabits).toHaveBeenCalledWith([]);
      expect(anchor).toBeNull();
      expect(programStage(anchor, FIXED_TODAY)).toBeNull();
      expect(programWeek(anchor, FIXED_TODAY)).toBeNull();
    });

    it('records an error message when the API fails and no cache exists', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('boom') as never);

      await habitManager.loadHabits();

      // Uses the shared error-message mapper in ``api/errorMessages`` —
      // unknown errors fall back to an actionable, connection-focused hint
      // rather than a generic "please try again" string.
      expect(useHabitStore.getState().error).toMatch(/couldn't load your habits/i);
    });

    it('replays the full queue and clears it when every check-in posts', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        { goal_id: 1, did_complete: true, timestamp: '2025-04-01T00:00:00Z' },
        { goal_id: 2, did_complete: true, timestamp: '2025-04-02T00:00:00Z' },
      ] as never);

      await habitManager.loadHabits();

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(2);
      expect(clearPendingCheckIns).toHaveBeenCalled();
      expect(replacePendingCheckIns).not.toHaveBeenCalled();
    });

    it('forwards a queued past-day timestamp as completed_on (#269, BUG-FE-HABIT-205)', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        { goal_id: 1, did_complete: true, timestamp: '2025-04-01T12:00:00Z' },
      ] as never);

      await habitManager.loadHabits('UTC');

      // The check-in queued on April 1 lands on April 1 — not on the
      // wall-clock day the device happened to reconnect.
      expect(goalCompletionsApi.create).toHaveBeenCalledWith({
        goal_id: 1,
        did_complete: true,
        completed_on: '2025-04-01',
      });
    });

    it('forwards a queued signed amount while older amount-less entries stay compatible', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        {
          goal_id: 1,
          did_complete: true,
          completed_units: -5,
          timestamp: new Date().toISOString(),
        },
        { goal_id: 2, did_complete: true, timestamp: new Date().toISOString() },
      ] as never);

      await habitManager.loadHabits('UTC');

      expect(goalCompletionsApi.create).toHaveBeenNthCalledWith(1, {
        goal_id: 1,
        did_complete: true,
        completed_on: undefined,
        completed_units: -5,
      });
      expect(goalCompletionsApi.create).toHaveBeenNthCalledWith(2, {
        goal_id: 2,
        did_complete: true,
        completed_on: undefined,
      });
    });

    it('reconciles an offline replay to the server day total', async () => {
      const timestamp = new Date().toISOString();
      (loadHabits as jest.Mock).mockResolvedValueOnce([
        makeServerHabit({
          completions: [{ id: 'optimistic', timestamp: new Date(timestamp), completed_units: 12 }],
        }),
      ] as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('still offline') as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        {
          goal_id: SERVER_GOAL_IDS[0],
          did_complete: true,
          completed_units: -5,
          timestamp,
        },
      ] as never);
      (goalCompletionsApi.create as jest.Mock).mockImplementationOnce(() =>
        Promise.resolve({
          streak: 3,
          milestones: [],
          reason_code: 'units_adjusted',
          day_units: 7,
        } satisfies CheckInResult),
      );

      await habitManager.loadHabits('UTC');

      const habit = useHabitStore.getState().habits[0]!;
      expect(habit.streak).toBe(3);
      expect(habit.completions).toHaveLength(1);
      expect(habit.completions![0]!.completed_units).toBe(7);
    });

    it('omits completed_on when the queued check-in is from today', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        { goal_id: 1, did_complete: true, timestamp: new Date().toISOString() },
      ] as never);

      await habitManager.loadHabits('UTC');

      // Same-day replays let the server stamp real wall-clock time —
      // mirrors the online path's genuine-backfill rule.
      expect(goalCompletionsApi.create).toHaveBeenCalledWith({
        goal_id: 1,
        did_complete: true,
        completed_on: undefined,
      });
    });

    it('tz-less internal re-fetches reuse the last known zone (#269)', async () => {
      (loadHabits as jest.Mock).mockResolvedValue([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValue([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        // 22:00 UTC is already April 2 in Pacific/Kiritimati (UTC+14),
        // so the expected day proves the remembered zone is used — the
        // device-zone fallback (UTC under jest) would say April 1.
        { goal_id: 9, did_complete: true, timestamp: '2025-04-01T22:00:00Z' },
      ] as never);

      await habitManager.loadHabits('Pacific/Kiritimati');
      await habitManager.loadHabits();

      expect(goalCompletionsApi.create).toHaveBeenCalledWith({
        goal_id: 9,
        did_complete: true,
        completed_on: '2025-04-02',
      });
    });

    it('keeps only the unprocessed suffix when replay fails mid-batch (BUG-FE-HABIT-205)', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        { goal_id: 1, did_complete: true, timestamp: '2025-04-01T00:00:00Z' },
        { goal_id: 2, did_complete: true, timestamp: '2025-04-02T00:00:00Z' },
        { goal_id: 3, did_complete: true, timestamp: '2025-04-03T00:00:00Z' },
      ] as never);
      // First call succeeds, second rejects. Without the fix, the
      // successful prefix stays queued and reposts on next replay,
      // duplicating the user's streak.
      (goalCompletionsApi.create as jest.Mock)
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new Error('still offline') as never);

      await habitManager.loadHabits();

      expect(clearPendingCheckIns).not.toHaveBeenCalled();
      expect(replacePendingCheckIns).toHaveBeenCalledWith([
        { goal_id: 2, did_complete: true, timestamp: '2025-04-02T00:00:00Z' },
        { goal_id: 3, did_complete: true, timestamp: '2025-04-03T00:00:00Z' },
      ]);
    });

    it('keeps cached habits and does not set an error when a real cache exists and the API fails', async () => {
      const cached: Habit[] = [makeHabit({ id: 5, name: 'From Cache' })];
      (loadHabits as jest.Mock).mockResolvedValueOnce(cached as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('boom') as never);

      await habitManager.loadHabits();

      const { habits, error } = useHabitStore.getState();
      expect(habits).toHaveLength(1);
      expect(habits[0]!.name).toBe('From Cache');
      expect(error).toBeNull();
    });

    it('does not replay cached goal targets when the post-recovery refetch fails', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, target: 30, target_unit: 'minutes' } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock)
        .mockResolvedValueOnce([] as never)
        .mockRejectedValueOnce(new Error('still down') as never);

      await habitManager.loadHabits();

      expect(habitsApi.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Pranayama' }));
      expect(goalsApi.update).not.toHaveBeenCalled();
      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.name).toBe('Pranayama');
    });

    it('replays a goal whose only difference from the server default is frequency', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, frequency: 2 } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(goalsApi.update).toHaveBeenCalledWith(992, expect.objectContaining({ frequency: 2 }));
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.frequency).toBe(2);
    });

    it('replays a goal whose only difference from the server default is is_additive', async () => {
      const cachedHabit = makeHabit({ id: 1, name: 'Pranayama' });
      cachedHabit.goals = cachedHabit.goals.map((g) =>
        g.tier === 'clear' ? { ...g, is_additive: false } : g,
      );
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedHabit] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Pranayama',
          icon: cachedHabit.icon,
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(goalsApi.update).toHaveBeenCalledWith(
        992,
        expect.objectContaining({ is_additive: false }),
      );
      const clear = useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'clear')!;
      expect(clear.is_additive).toBe(false);
    });

    it('skips a habit with an unparseable start_date when computing the program anchor', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 1,
          name: 'Broken Date',
          icon: '\u{1F9D8}',
          start_date: 'not-a-real-date',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
        {
          id: 2,
          name: 'Valid Date',
          icon: '\u{1F49C}',
          start_date: '2026-02-15',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Purple',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits('UTC');

      const anchor = useProgramStore.getState().programStartDate;
      expect(anchor).not.toBeNull();
      expect(anchor!.getFullYear()).toBe(2026);
      expect(anchor!.getMonth()).toBe(1);
      expect(anchor!.getDate()).toBe(15);
    });

    it('narrows an unknown goal tier to the safe "clear" default instead of leaking the raw string', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 6,
          name: 'Tier Test',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          revealed: true,
          goals: [
            {
              id: 1,
              title: 'Odd',
              tier: 'bogus',
              target: 1,
              target_unit: 'units',
              frequency: 1,
              frequency_unit: 'per_day',
              is_additive: true,
            },
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits[0]!.goals[0]!.tier).toBe('clear');
    });

    it('drops an unknown notification_frequency instead of casting it through', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 7,
          name: 'Notif Test',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          revealed: true,
          notification_frequency: 'sometimes' as never,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits[0]!.notificationFrequency).toBeUndefined();
    });

    it('carries a numeric sort_order from the API onto the stored habit', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 8,
          name: 'Ordered',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          revealed: true,
          sort_order: 3,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits[0]!.sort_order).toBe(3);
    });

    it('defaults sort_order to null when the API omits it', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 9,
          name: 'Unordered',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          revealed: true,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(useHabitStore.getState().habits[0]!.sort_order).toBeNull();
    });
  });

  describe('updateGoalUnits', () => {
    it('applies unit changes to every tier optimistically and PUTs once (#289)', () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      habitManager.updateGoalUnits(1, { target_unit: 'hours' });

      const goals = useHabitStore.getState().habits[0]!.goals;
      expect(goals.every((g) => g.target_unit === 'hours')).toBe(true);
      // ONE consolidated batch call — the atomic replacement for the
      // three-PUT fan-out whose partial failure split tiers server-side.
      expect(habitsApi.updateGoalUnits).toHaveBeenCalledTimes(1);
      expect(habitsApi.updateGoalUnits).toHaveBeenCalledWith(1, {
        target_unit: 'hours',
        frequency: 1,
        frequency_unit: 'per_day',
      });
      expect(saveHabits).toHaveBeenCalled();
    });

    it('rolls every tier back when the batch PUT rejects (#289)', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      (
        (habitsApi as unknown as { updateGoalUnits: jest.Mock }).updateGoalUnits as jest.Mock
      ).mockRejectedValueOnce(new Error('boom') as never);

      habitManager.updateGoalUnits(1, { target_unit: 'hours' });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const goals = useHabitStore.getState().habits[0]!.goals;
      // The single rollback restores the ORIGINAL units on every tier —
      // no mismatched split between local and server state.
      expect(goals.every((g) => g.target_unit === 'units')).toBe(true);
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      expect(Alert.alert).toHaveBeenCalled();
    });

    it('hands a rejection to the caller instead of an Alert when one is given (#3154)', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const refusal = new ApiError(422, 'linked_habit_unit_not_allowed');
      (
        (habitsApi as unknown as { updateGoalUnits: jest.Mock }).updateGoalUnits as jest.Mock
      ).mockRejectedValueOnce(refusal as never);
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      Alert.alert.mockClear();
      const onFailure = jest.fn();

      habitManager.updateGoalUnits(1, { target_unit: 'reps' }, onFailure);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(
        useHabitStore.getState().habits[0]!.goals.every((g) => g.target_unit === 'units'),
      ).toBe(true);
      expect(onFailure).toHaveBeenCalledWith(refusal);
      expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('does nothing when no habit matches the given id', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });

      habitManager.updateGoalUnits(999, { target_unit: 'hours' });

      const goals = useHabitStore.getState().habits[0]!.goals;
      expect(goals.every((g) => g.target_unit === 'units')).toBe(true);
      expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
      expect(saveHabits).not.toHaveBeenCalled();
    });

    it('skips the network call when a tier goal has no synthetic id', () => {
      const habit = makeHabit();
      habit.goals = habit.goals.map((g, i) => (i === 0 ? { ...g, id: undefined } : g));
      useHabitStore.setState({ habits: [habit] });

      habitManager.updateGoalUnits(1, { target_unit: 'hours' });

      const goals = useHabitStore.getState().habits[0]!.goals;
      expect(goals.every((g) => g.target_unit === 'hours')).toBe(true);
      expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
    });
  });

  describe('updateGoal', () => {
    it('enforces tier hierarchy for additive goals', () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      const updatedLow: Goal = {
        id: 1,
        title: 'Low',
        tier: 'low',
        target: 5,
        target_unit: 'units',
        frequency: 1,
        frequency_unit: 'per_day',
        is_additive: true,
      };

      habitManager.updateGoal(1, updatedLow);

      const { goals } = useHabitStore.getState().habits[0]!;
      const clear = goals.find((g) => g.tier === 'clear')!;
      const stretch = goals.find((g) => g.tier === 'stretch')!;
      expect(clear.target).toBeGreaterThanOrEqual(5);
      expect(stretch.target).toBeGreaterThanOrEqual(clear.target);
    });

    it('PUTs the goal change to /goals/{id} so edits survive the next load', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      const updatedLow: Goal = {
        id: 1,
        title: 'Low',
        tier: 'low',
        target: 7,
        target_unit: 'glasses',
        frequency: 1,
        frequency_unit: 'per_day',
        is_additive: true,
      };

      habitManager.updateGoal(1, updatedLow);
      await Promise.resolve();

      expect(goalsApi.update).toHaveBeenCalledWith(1, expect.objectContaining({ target: 7 }));
    });

    it('rolls the store back when the API rejects the goal update', async () => {
      const original = makeHabit();
      const baseline = [original];
      useHabitStore.setState({ habits: baseline });
      (goalsApi.update as jest.Mock).mockRejectedValueOnce(new Error('server down') as never);

      const edited: Goal = {
        ...original.goals.find((g) => g.tier === 'low')!,
        target: 99,
      };

      habitManager.updateGoal(1, edited);
      // Optimistic write lands first.
      expect(useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'low')!.target).toBe(
        99,
      );
      await Promise.resolve();
      await Promise.resolve();

      // Rollback restores the baseline target.
      expect(useHabitStore.getState().habits[0]!.goals.find((g) => g.tier === 'low')!.target).toBe(
        1,
      );
    });

    it('propagates is_additive to sibling tiers so a direction flip lands atomically', () => {
      // Updating ``low`` alone with ``is_additive=false`` must also flip
      // clear + stretch locally — otherwise ``normalizeGoalTiers`` would key
      // off ``low.is_additive`` and run the wrong clamp on subsequent fan-out
      // PUTs, leaving the store in a half-additive / half-subtractive state.
      useHabitStore.setState({ habits: [makeHabit()] });

      const flippedLow: Goal = {
        id: 1,
        title: 'Low',
        tier: 'low',
        target: 1,
        target_unit: 'units',
        frequency: 1,
        frequency_unit: 'per_day',
        is_additive: false,
      };

      habitManager.updateGoal(1, flippedLow);

      const { goals } = useHabitStore.getState().habits[0]!;
      for (const tier of ['low', 'clear', 'stretch'] as const) {
        const goal = goals.find((g) => g.tier === tier)!;
        expect(goal.is_additive).toBe(false);
      }
    });

    it('does not mutate the goal objects of its input array', () => {
      // The optimistic snapshot in ``updateGoal`` shares goal object refs with
      // the ``prev`` rollback array; an in-place normalize would silently
      // corrupt the tiers the user never edited before the PUT even resolves.
      const habit = makeHabit();
      const low = habit.goals.find((g) => g.tier === 'low')!;
      const stretch = habit.goals.find((g) => g.tier === 'stretch')!;

      const editedClear: Goal = {
        ...habit.goals.find((g) => g.tier === 'clear')!,
        target: 10,
        target_unit: 'minutes',
      };

      applyGoalUpdate([habit], 1, editedClear);

      expect(low.target_unit).toBe('units');
      expect(low.target).toBe(1);
      expect(stretch.target_unit).toBe('units');
      expect(stretch.target).toBe(3);
    });

    it('rolls every tier back to its pre-edit state when the PUT rejects', async () => {
      const original = makeHabit();
      useHabitStore.setState({ habits: [original] });
      (goalsApi.update as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      const editedClear: Goal = {
        ...original.goals.find((g) => g.tier === 'clear')!,
        target: 10,
        target_unit: 'minutes',
      };

      habitManager.updateGoal(1, editedClear);
      await Promise.resolve();
      await Promise.resolve();

      const { goals } = useHabitStore.getState().habits[0]!;
      const byTier = (tier: string): Goal => goals.find((g) => g.tier === tier)!;
      // Every tier — including the untouched low + stretch — restores to the
      // exact pre-edit snapshot, not the corrupted optimistic values.
      expect(byTier('low').target_unit).toBe('units');
      expect(byTier('low').target).toBe(1);
      expect(byTier('clear').target_unit).toBe('units');
      expect(byTier('clear').target).toBe(2);
      expect(byTier('stretch').target_unit).toBe('units');
      expect(byTier('stretch').target).toBe(3);
    });

    it('skips the network call for synthetic goals with no id', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      const synthetic: Goal = {
        // Intentionally omit ``id`` to mimic an unsynced cache entry.
        title: 'Low',
        tier: 'low',
        target: 7,
        target_unit: 'units',
        frequency: 1,
        frequency_unit: 'per_day',
        is_additive: true,
      } as unknown as Goal;

      habitManager.updateGoal(1, synthetic);
      await Promise.resolve();

      expect(goalsApi.update).not.toHaveBeenCalled();
    });
  });

  describe('updateHabit', () => {
    it('optimistically updates the store and syncs to the API', () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const updated = { ...makeHabit(), name: 'Renamed' };

      habitManager.updateHabit(updated);

      expect(useHabitStore.getState().habits[0]!.name).toBe('Renamed');
      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ name: 'Renamed' }),
      );
    });

    it('skips the API call when the habit has no id', () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const orphan = { ...makeHabit(), id: 0 };

      habitManager.updateHabit(orphan);

      expect(habitsApi.update).not.toHaveBeenCalled();
    });

    it('includes the revealed flag in the PUT payload so the lock state round-trips', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, revealed: true })] });
      const updated = { ...makeHabit(), revealed: false };

      habitManager.updateHabit(updated);

      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ revealed: false }),
      );
    });
  });

  describe('deleteHabit', () => {
    it('removes the habit from the store and syncs to the API', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 }), makeHabit({ id: 2 })] });

      habitManager.deleteHabit(1);

      const { habits } = useHabitStore.getState();
      expect(habits).toHaveLength(1);
      expect(habits[0]!.id).toBe(2);
      expect(habitsApi.delete).toHaveBeenCalledWith(1);
    });

    it('forgets the writing-timer link once the linked habit is deleted (#2861)', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 }), makeHabit({ id: 2 })] });
      useWritingHabitLinkStore.setState({ habitId: 1, hydrated: true });

      habitManager.deleteHabit(1);
      await new Promise((resolve) => setImmediate(resolve));

      expect(useWritingHabitLinkStore.getState().habitId).toBeNull();
    });

    it('keeps the writing-timer link when the delete is refused, as the server still has it', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });
      useWritingHabitLinkStore.setState({ habitId: 1, hydrated: true });
      (habitsApi.delete as jest.Mock).mockImplementationOnce(() =>
        Promise.reject(new Error('refused')),
      );

      habitManager.deleteHabit(1);
      await new Promise((resolve) => setImmediate(resolve));

      expect(useWritingHabitLinkStore.getState().habitId).toBe(1);
    });

    it('does not blame the connection when the server refused the delete', async () => {
      // The failure #2763 reported was a constraint violation: the request
      // left, arrived, and came back refused. Anything the client says about
      // the network here is not a guess -- ``formatApiError`` reaches a
      // caller's fallback only once it has ruled the network out -- and the
      // old copy sent the reporter to check their wifi over a 500.
      const previousHabits = [makeHabit({ id: 1, name: 'Long-standing' })];
      useHabitStore.setState({ habits: previousHabits });
      const refusal = Object.assign(new Error('Request failed with status 500: db'), {
        status: 500,
        detail: 'internal_server_error',
      });
      (habitsApi.delete as jest.Mock).mockImplementationOnce(() => Promise.reject(refusal));
      const { Alert } = require('react-native');

      habitManager.deleteHabit(1);
      await new Promise((resolve) => setImmediate(resolve));

      // The tile comes back -- that is the reported symptom, and it is correct.
      expect(useHabitStore.getState().habits).toEqual(previousHabits);

      const body = String((Alert.alert as jest.Mock).mock.calls.at(-1)?.[1] ?? '');
      expect(body).not.toMatch(/connection/i);
      expect(body).not.toMatch(/offline/i);
      // What the client does know, and what the user needs: nothing was lost.
      expect(body).toMatch(/back in your list/i);
      expect(body).toMatch(/history/i);
    });
  });

  describe('addHabit', () => {
    it('optimistically appends the habit before the API resolves', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Existing' })] });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.addHabit({ name: 'Brand New', icon: '🆕' });

      // Optimistic insert: present in the store before the API resolves.
      const optimistic = useHabitStore.getState().habits;
      expect(optimistic).toHaveLength(2);
      expect(optimistic[1]!.name).toBe('Brand New');
      expect(optimistic[1]!.icon).toBe('🆕');
      expect(optimistic[1]!.sort_order).toBe(1);

      resolveCreate?.();
      await inFlight;
    });

    it('cycles new habits through STAGE_ORDER for their aptitude color', async () => {
      useHabitStore.setState({ habits: [] });
      await habitManager.addHabit({ name: 'First', icon: '1️⃣' });
      const { habits } = useHabitStore.getState();
      expect(habits[habits.length - 1]!.stage).toBe('Beige');
    });

    it('buildAddedHabit defaults the new habit to locked', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Existing' })] });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.addHabit({ name: 'Brand New', icon: '🆕' });

      const optimistic = useHabitStore.getState().habits;
      expect(optimistic[1]!.revealed).toBe(false);

      resolveCreate?.();
      return inFlight;
    });

    it('posts the new habit to the server and reloads to pick up server ids', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });
      const serverHabit = {
        ...makeHabit({ id: 99, name: 'Brand New' }),
        start_date: '2026-05-10',
        milestone_notifications: false,
      };
      (habitsApi.listAll as jest.Mock).mockImplementationOnce(() => Promise.resolve([serverHabit]));

      await habitManager.addHabit({
        name: 'Brand New',
        icon: '🆕',
        energy_cost: 4,
        energy_return: 8,
      });

      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Brand New',
          icon: '🆕',
          energy_cost: 4,
          energy_return: 8,
        }),
      );
      // loadHabits ran, so the temporary negative id was replaced by id: 99.
      expect(useHabitStore.getState().habits[0]!.id).toBe(99);
    });

    it('rolls the store back and surfaces an error toast on API failure', async () => {
      const previousHabits = [makeHabit({ id: 1, name: 'Existing' })];
      useHabitStore.setState({ habits: previousHabits });
      (habitsApi.create as jest.Mock).mockImplementationOnce(() =>
        Promise.reject(new Error('offline')),
      );
      const { Alert } = require('react-native');

      await habitManager.addHabit({ name: 'Will Fail', icon: '🛑' });

      const { habits } = useHabitStore.getState();
      expect(habits).toHaveLength(1);
      expect(habits[0]!.name).toBe('Existing');
      expect(saveHabits).toHaveBeenLastCalledWith(previousHabits);
      expect(Alert.alert).toHaveBeenCalledWith(
        "Couldn't sync",
        expect.stringContaining("couldn't create that habit"),
      );
    });

    it('computes the program slot from the non-carryover count, not the raw store length', async () => {
      const prev = [
        makeHabit({ id: 1, name: 'Program One' }),
        makeHabit({ id: 2, name: 'Program Two' }),
        makeHabit({ id: 3, name: 'Program Three' }),
        makeHabit({ id: 4, name: 'Carry One', is_carryover: true }),
        makeHabit({ id: 5, name: 'Carry Two', is_carryover: true }),
      ];
      useHabitStore.setState({ habits: prev });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.addHabit({ name: 'Fourth Program', icon: '\u{1F331}' });

      const optimistic = useHabitStore.getState().habits;
      const added = optimistic[optimistic.length - 1]!;
      expect(added.sort_order).toBe(3);
      expect(added.sort_order).not.toBe(5);
      expect(added.stage).toBe(stageAtIndex(3));
      expect(added.stage).not.toBe(stageAtIndex(5));
      expect(added.is_carryover ?? false).toBe(false);

      resolveCreate?.();
      await inFlight;
    });

    it('a carryover add flags the habit and takes the next negative slot', async () => {
      const prev = [
        makeHabit({ id: 1, name: 'Program One' }),
        makeHabit({ id: 2, name: 'Program Two' }),
        makeHabit({ id: 3, name: 'Program Three' }),
        makeHabit({ id: 4, name: 'Carry One', is_carryover: true }),
        makeHabit({ id: 5, name: 'Carry Two', is_carryover: true }),
      ];
      useHabitStore.setState({ habits: prev });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.addHabit({ name: 'Morning Walk', icon: '\u{1F6B6}' }, true);

      const optimistic = useHabitStore.getState().habits;
      const added = optimistic[optimistic.length - 1]!;
      expect(added.is_carryover).toBe(true);
      expect(added.sort_order).toBe(countCarryover(prev));
      expect(added.sort_order).toBe(2);
      expect(added.stage).toBe(stageAtIndex(carryoverSlot(2)));

      resolveCreate?.();
      await inFlight;
    });

    it('posts a carryover payload with is_carryover true and an unshifted today start_date', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });

      await habitManager.addHabit({ name: 'Evening Read', icon: '\u{1F4DA}' }, true);

      const today = new Date().toISOString().slice(0, 10);
      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ is_carryover: true, start_date: today }),
      );
    });

    it('sends is_carryover false for a program add and preserves the flag on habit PUTs', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });

      await habitManager.addHabit({ name: 'Plain Add', icon: '\u{2728}' });

      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ is_carryover: false }),
      );

      habitManager.updateHabit(makeHabit({ id: 1, is_carryover: true }));

      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ is_carryover: true }),
      );
    });
  });

  describe('addHabit lays a program row on the cadence', () => {
    // The program's start, held deliberately AHEAD of today. The anchor half of
    // this defect only bites when a row stamped with the wall clock can undercut
    // a start date the user picked in the future, so a hard-coded past ISO would
    // let these tests rot into vacuity the moment the calendar walked past it.
    const DAYS_AHEAD = 30;
    const futureBeige = (): Date => {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() + DAYS_AHEAD);
      return d;
    };

    /** Echo a store row back in the shape ``mapApiHabits`` consumes, for the reload inside ``addHabit``. */
    const echoRow = (h: Habit) => ({
      id: h.id,
      name: h.name,
      icon: h.icon,
      start_date: h.start_date.toISOString().slice(0, 10),
      energy_cost: h.energy_cost,
      energy_return: h.energy_return,
      stage: h.stage,
      streak: 0,
      milestone_notifications: false,
      goals: [],
    });

    /** Hold ``habitsApi.create`` open so the optimistic row can be read before the round-trip resolves. */
    const holdCreateOpen = (): (() => void) => {
      let release: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (release = () => r({}))),
      );
      return () => release?.();
    };

    const lastHabit = (): Habit => {
      const { habits } = useHabitStore.getState();
      return habits[habits.length - 1]!;
    };

    const storedAnchor = (): Date => useProgramStore.getState().programStartDate!;

    it('stamps a program add on its own rung of the cadence, not the day it was added', async () => {
      useProgramStore.getState().hydrateProgramStartDate(futureBeige());
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Survive' })] });
      const release = holdCreateOpen();

      const inFlight = habitManager.addHabit({ name: 'Brand New', icon: '\u{1F195}' });

      const added = lastHabit();
      expect(added.sort_order).toBe(1);
      expect(dayKeyInTZ(added.start_date, DEVICE_TIMEZONE)).toBe(
        dayKeyInTZ(calculateHabitStartDate(storedAnchor(), 1), DEVICE_TIMEZONE),
      );

      release();
      await inFlight;
    });

    it('an add made before the program starts does not become the program’s beginning after a logout', async () => {
      useProgramStore.getState().hydrateProgramStartDate(futureBeige());
      const beige = storedAnchor();
      const existing = makeHabit({ id: 1, name: 'Survive', start_date: new Date(beige) });
      useHabitStore.setState({ habits: [existing] });
      (habitsApi.listAll as jest.Mock).mockImplementationOnce(() =>
        Promise.resolve([echoRow(existing), echoRow(lastHabit())]),
      );

      await habitManager.addHabit({ name: 'Brand New', icon: '\u{1F195}' });
      const roundTripped = useHabitStore.getState().habits.map(echoRow);

      // The logout wipe, then the next cold load that re-derives the anchor.
      useProgramStore.getState().hydrateProgramStartDate(null);
      (habitsApi.listAll as jest.Mock).mockImplementationOnce(() => Promise.resolve(roundTripped));
      await habitManager.loadHabits();

      expect(storedAnchor().getTime()).toBe(beige.getTime());
    });

    it('with no anchor stored the add lands after the rows that already exist', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      const beige = futureBeige();
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'Survive', start_date: new Date(beige) }),
          makeHabit({ id: 2, name: 'Purple', start_date: calculateHabitStartDate(beige, 1) }),
        ],
      });
      const release = holdCreateOpen();

      const inFlight = habitManager.addHabit({ name: 'Red', icon: '\u{1F534}' });

      const added = lastHabit();
      expect(added.start_date.getTime()).toBe(calculateHabitStartDate(beige, 2).getTime());
      // The fixed point that matters: the new row can never become a new, earlier
      // minimum, so the next derivation returns the same anchor it started from.
      expect(added.start_date.getTime()).toBeGreaterThan(beige.getTime());

      release();
      await inFlight;
    });

    // Characterization: green before the fix as well as after. The day-one case is
    // the one branch where the wall clock is still the right answer, because this
    // row is itself defining the ladder's first rung.
    it('the first habit on an empty, unanchored store still begins today', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      useHabitStore.setState({ habits: [] });

      await habitManager.addHabit({ name: 'Survive', icon: '\u{1F9D8}' });

      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ start_date: new Date().toISOString().slice(0, 10) }),
      );
    });

    // Characterization: green before the fix as well as after. It mirrors the pin
    // at 'posts a carryover payload with is_carryover true...' but WITH an anchor
    // stored, which is the branch the cadence change could have regressed.
    it('a carryover add is still stamped today and stays off the ladder', async () => {
      useProgramStore.getState().hydrateProgramStartDate(futureBeige());
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Survive' })] });

      await habitManager.addHabit({ name: 'Morning Walk', icon: '\u{1F6B6}' }, true);

      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({
          is_carryover: true,
          start_date: new Date().toISOString().slice(0, 10),
        }),
      );
    });

    it('a second-lap add saturates at the last rung, exactly as the reorder modal does', async () => {
      useProgramStore.getState().hydrateProgramStartDate(futureBeige());
      const beige = storedAnchor();
      useHabitStore.setState({
        habits: Array.from({ length: 10 }, (_, i) =>
          makeHabit({
            id: i + 1,
            name: `Program ${i}`,
            start_date: calculateHabitStartDate(beige, i),
          }),
        ),
      });
      const release = holdCreateOpen();

      const inFlight = habitManager.addHabit({ name: 'Eleventh', icon: '\u{1F51F}' });

      const added = lastHabit();
      expect(added.sort_order).toBe(10);
      // STAGE_DURATIONS_DAYS has exactly ten entries, so the ladder saturates past
      // the tenth rung while ``stageAtIndex`` keeps wrapping. Pinned deliberately,
      // not endorsed: this matches ``updateStartDates`` in ReorderHabitsModal, and
      // changing it means changing that function in the same breath.
      expect(dayKeyInTZ(added.start_date, DEVICE_TIMEZONE)).toBe(
        dayKeyInTZ(calculateHabitStartDate(beige, 10), DEVICE_TIMEZONE),
      );
      expect(calculateHabitStartDate(beige, 11).getTime()).toBe(
        calculateHabitStartDate(beige, 10).getTime(),
      );

      release();
      await inFlight;
    });
  });

  describe('saveHabitOrder', () => {
    it('replaces habits, stamps sort_order, persists, and syncs each row to the API', () => {
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      useHabitStore.setState({ habits: [h1, h2] });

      habitManager.saveHabitOrder([h2, h1]);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.name)).toEqual(['Second', 'First']);
      expect(stored.map((h) => h.sort_order)).toEqual([0, 1]);
      expect(saveHabits).toHaveBeenCalled();
      expect(habitsApi.update).toHaveBeenCalledWith(2, expect.objectContaining({ sort_order: 0 }));
      expect(habitsApi.update).toHaveBeenCalledWith(1, expect.objectContaining({ sort_order: 1 }));
    });

    it('resolves only once every reorder PUT has settled', async () => {
      // The defect: the fan-out was fire-and-forget, so the call handed control
      // back the instant the PUTs were dispatched. Anything the caller does on
      // completion -- closing the modal, telling the person it saved -- was
      // therefore done over writes still on the wire.
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      useHabitStore.setState({ habits: [h1, h2] });
      let releaseSlowPut = (): void => {};
      (habitsApi.update as jest.Mock)
        .mockImplementationOnce(() => Promise.resolve({}) as never)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseSlowPut = (): void => resolve({});
            }) as never,
        );

      let settled = false;
      const saving = habitManager.saveHabitOrder([h2, h1]).then(() => {
        settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));

      // One PUT has landed and the other has not: the act is not done.
      expect(settled).toBe(false);

      releaseSlowPut();
      await saving;

      expect(settled).toBe(true);
      expect(habitsApi.update).toHaveBeenCalledTimes(2);
    });

    it('resolves rather than rejecting once a refused reorder has been rolled back', async () => {
      // The promise reports SETTLEMENT, not success: the refusal is already
      // surfaced by the rollback's alert, so a caller awaiting the act to
      // dismiss its own surface must not have to guard the await to do it.
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      useHabitStore.setState({ habits: [h1, h2] });
      (habitsApi.update as jest.Mock)
        .mockImplementationOnce(() => Promise.reject(new Error('boom')) as never)
        .mockImplementationOnce(() => Promise.reject(new Error('boom')) as never);

      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      Alert.alert.mockClear();

      // ``false``: the rows did not land. The refusal is still surfaced here,
      // exactly once, so a caller with nothing to add only has to settle.
      await expect(habitManager.saveHabitOrder([h2, h1])).resolves.toBe(false);

      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['First', 'Second']);
      expect(Alert.alert).toHaveBeenCalledTimes(1);
      expect(String(Alert.alert.mock.calls[0]![1])).toContain(HABIT_ORDER_NOT_SAVED_COPY);
    });

    it('a re-lay that follows a saved anchor restores silently and reports false (#3707)', async () => {
      // The start date already moved this sitting, so "your previous order was
      // restored" would hide it. The caller says the one honest thing
      // (HABIT_ROWS_NOT_MOVED_COPY); this restores the rows and stays quiet.
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      useHabitStore.setState({ habits: [h1, h2] });
      (habitsApi.update as jest.Mock)
        .mockImplementationOnce(() => Promise.reject(new Error('boom')) as never)
        .mockImplementationOnce(() => Promise.reject(new Error('boom')) as never);
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      Alert.alert.mockClear();

      await expect(
        habitManager.saveHabitOrder([h2, h1], 'UTC', { anchorSaved: true }),
      ).resolves.toBe(false);

      expect(Alert.alert).not.toHaveBeenCalled();
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['First', 'Second']);
      expect(saveHabits).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 1, name: 'First' }),
        expect.objectContaining({ id: 2, name: 'Second' }),
      ]);
    });

    it('reports true once every row has landed, saved anchor or not (#3707)', async () => {
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      useHabitStore.setState({ habits: [h1, h2] });

      await expect(habitManager.saveHabitOrder([h2, h1])).resolves.toBe(true);
      await expect(
        habitManager.saveHabitOrder([h1, h2], 'UTC', { anchorSaved: true }),
      ).resolves.toBe(true);
    });

    it('resolves without a round trip when no row is server-backed', async () => {
      const d1 = makeHabit({ id: 1, name: 'First', isDemoSeed: true });
      const d2 = makeHabit({ id: 2, name: 'Second', isDemoSeed: true });
      useHabitStore.setState({ habits: [d1, d2] });

      await expect(habitManager.saveHabitOrder([d2, d1])).resolves.toBe(true);

      expect(habitsApi.update).not.toHaveBeenCalled();
    });

    it('rolls back exactly once when any single PUT fails (consolidated Promise.all rollback)', async () => {
      // Invariant: a partial-failure reorder must restore the pre-write
      // snapshot once and only once. Per-row ``.catch`` chains would
      // restore ``prev`` per failure and clobber sibling writes that
      // already landed in the store. Restoration covers both the store
      // AND the on-disk snapshot — a hot reload and a cold relaunch
      // must agree with the rolled-back state.
      const h1 = makeHabit({ id: 1, name: 'First' });
      const h2 = makeHabit({ id: 2, name: 'Second' });
      const original = [h1, h2];
      useHabitStore.setState({ habits: original });
      (habitsApi.update as jest.Mock)
        .mockImplementationOnce(() => Promise.resolve({}) as never)
        .mockImplementationOnce(() => Promise.reject(new Error('boom')) as never);

      habitManager.saveHabitOrder([h2, h1]);
      // Optimistic state lands first.
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['Second', 'First']);

      // Let the rejected Promise.all settle.
      await new Promise((resolve) => setImmediate(resolve));

      // Single in-memory rollback to the snapshot taken before the
      // optimistic write.
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['First', 'Second']);
      // AND the on-disk snapshot rolls back too, so a cold relaunch
      // sees the same order as the in-memory store.
      expect(saveHabits).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 1, name: 'First' }),
          expect.objectContaining({ id: 2, name: 'Second' }),
        ]),
      );
    });

    it('stamps and persists a demo-only reorder without PUTting the fabricated ids', () => {
      const d1 = makeHabit({ id: 1, name: 'First', isDemoSeed: true });
      const d2 = makeHabit({ id: 2, name: 'Second', isDemoSeed: true });
      useHabitStore.setState({ habits: [d1, d2] });

      habitManager.saveHabitOrder([d2, d1]);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.name)).toEqual(['Second', 'First']);
      expect(stored.map((h) => h.sort_order)).toEqual([0, 1]);
      expect(habitsApi.update).not.toHaveBeenCalled();
    });

    it('PUTs only the server-backed row while demo tiles still occupy their sort positions', () => {
      // id 42 sits outside the demo seed's 1..10 range, so the assertion cannot pass by coincidence.
      const d1 = makeHabit({ id: 1, name: 'First', isDemoSeed: true });
      const d2 = makeHabit({ id: 2, name: 'Second', isDemoSeed: true });
      const real = makeHabit({ id: 42, name: 'Real' });
      useHabitStore.setState({ habits: [d1, d2, real] });

      habitManager.saveHabitOrder([d2, real, d1]);

      expect(habitsApi.update).toHaveBeenCalledTimes(1);
      expect(habitsApi.update).toHaveBeenCalledWith(42, expect.objectContaining({ sort_order: 1 }));
    });
  });

  describe('saveHabitOrder restamps the stage the new position names', () => {
    it('gives the row that moved into first place the first stage', () => {
      const h1 = makeHabit({ id: 1, name: 'First', stage: 'Beige' });
      const h2 = makeHabit({ id: 2, name: 'Second', stage: 'Purple' });
      useHabitStore.setState({ habits: [h1, h2] });

      habitManager.saveHabitOrder([h2, h1]);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.stage)).toEqual(['Beige', 'Purple']);
      expect(habitsApi.update).toHaveBeenCalledWith(2, expect.objectContaining({ stage: 'Beige' }));
      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ stage: 'Purple' }),
      );
    });

    it('stamps a carryover row from its own mirrored lap rather than its list index', () => {
      const carried = makeHabit({ id: 1, name: 'Carried', is_carryover: true, stage: 'Beige' });
      const program = makeHabit({ id: 2, name: 'Program', stage: 'Purple' });
      useHabitStore.setState({ habits: [carried, program] });

      habitManager.saveHabitOrder([carried, program]);

      expect(useHabitStore.getState().habits.map((h) => h.stage)).toEqual(['Clear Light', 'Beige']);
    });
  });

  describe('insertHabitAt', () => {
    /** The mocked ``Alert.alert``, read late so ``clearMocks`` cannot hand back a stale spy. */
    const alertMock = (): jest.Mock =>
      (jest.requireMock('react-native') as { Alert: { alert: jest.Mock } }).Alert.alert;

    // ``clearMocks`` zeroes call counts but leaves implementations standing, so
    // an implementation installed here would follow the suite into every later
    // test. Put the module mock's own default back rather than trusting that.
    afterEach(() => {
      (habitsApi.listAll as jest.Mock).mockImplementation(() => Promise.resolve([]) as never);
      (habitsApi.create as jest.Mock).mockImplementation(() => Promise.resolve({}) as never);
      (habitsApi.update as jest.Mock).mockImplementation(() => Promise.resolve({}) as never);
      (habitsApi.delete as jest.Mock).mockImplementation(() => Promise.resolve({}) as never);
      (loadHabits as jest.Mock).mockImplementation(() => Promise.resolve(null) as never);
    });

    /** Echo the store back through the list endpoint so the reload is a no-op. */
    const echoStore = (): void => {
      (habitsApi.listAll as jest.Mock).mockImplementation(
        () =>
          Promise.resolve(
            useHabitStore.getState().habits.map((h) => ({
              ...h,
              start_date: h.start_date.toISOString().slice(0, 10),
              goals: [],
            })),
          ) as never,
      );
    };

    it('preserves the account-local ladder day through load, anchor recovery, and insert writes', async () => {
      // Reviewer regression: the server day is converted to an instant in the
      // account zone by ``toLocalHabit``. Re-normalising that instant at device
      // midnight moves the recovered anchor back a day when the device is in
      // America/Los_Angeles and the account is in Pacific/Kiritimati. The
      // insert path is both an add and a reorder write, so pin the actual POST
      // and PUT payloads rather than only inspecting intermediate Dates.
      const accountZone = 'Pacific/Kiritimati';
      (loadHabits as jest.Mock).mockResolvedValue(null as never);
      (habitsApi.listAll as jest.Mock)
        .mockResolvedValueOnce([
          {
            id: 1,
            name: 'Meditate',
            icon: '\u{1F9D8}',
            start_date: '2026-06-15',
            energy_cost: 1,
            energy_return: 2,
            stage: 'Beige',
            streak: 0,
            milestone_notifications: false,
            goals: [],
          },
        ] as never)
        .mockResolvedValueOnce([] as never);

      await habitManager.loadHabits(accountZone);
      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 1, accountZone);

      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Journaling', start_date: '2026-07-06', sort_order: 1 }),
      );
      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ name: 'Meditate', start_date: '2026-06-15', sort_order: 0 }),
      );
    });

    it('places the new habit first and moves every other habit up one stage', async () => {
      echoStore();
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'Meditate', stage: 'Beige' }),
          makeHabit({ id: 2, name: 'Walk', stage: 'Purple' }),
          makeHabit({ id: 3, name: 'Read', stage: 'Red' }),
        ],
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.name)).toEqual(['Journaling', 'Meditate', 'Walk', 'Read']);
      expect(stored.map((h) => h.stage)).toEqual(['Beige', 'Purple', 'Red', 'Blue']);
      expect(stored.map((h) => h.sort_order)).toEqual([0, 1, 2, 3]);
    });

    it('creates the new habit locked, like every other new habit', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(useHabitStore.getState().habits[0]?.revealed).toBe(false);
    });

    it('numbers sort_order across a mixed list rather than restarting inside each partition', async () => {
      echoStore();
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'Carried', is_carryover: true, sort_order: 0 }),
          makeHabit({ id: 2, name: 'Meditate', sort_order: 0 }),
        ],
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.name)).toEqual(['Journaling', 'Carried', 'Meditate']);
      expect(stored.map((h) => h.sort_order)).toEqual([0, 1, 2]);
      // The carryover row keeps its own mirrored lap; only the program rows walk the gradient.
      expect(stored.map((h) => h.stage)).toEqual(['Beige', 'Clear Light', 'Purple']);
    });

    it('wraps an eleventh habit back to Beige rather than overflowing past Clear Light', async () => {
      echoStore();
      useHabitStore.setState({
        habits: Array.from({ length: 10 }, (_, i) => makeHabit({ id: i + 1, name: `H${i + 1}` })),
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 10);

      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(11);
      expect(stored[10]?.name).toBe('Journaling');
      expect(stored[10]?.stage).toBe('Beige');
    });

    it('POSTs the new habit and PUTs each displaced row exactly once', async () => {
      echoStore();
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, name: 'Meditate' }), makeHabit({ id: 2, name: 'Walk' })],
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(habitsApi.create).toHaveBeenCalledTimes(1);
      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Journaling', sort_order: 0, stage: 'Beige' }),
      );
      expect(habitsApi.update).toHaveBeenCalledTimes(2);
      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ sort_order: 1, stage: 'Purple' }),
      );
      expect(habitsApi.update).toHaveBeenCalledWith(
        2,
        expect.objectContaining({ sort_order: 2, stage: 'Red' }),
      );
    });

    it('never PUTs a row whose id was minted on this device', async () => {
      echoStore();
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'Demo', isDemoSeed: true }),
          makeHabit({ id: 42, name: 'Real' }),
        ],
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(habitsApi.update).toHaveBeenCalledTimes(1);
      expect(habitsApi.update).toHaveBeenCalledWith(42, expect.objectContaining({ sort_order: 2 }));
    });

    it('rolls back to the previous order exactly once when two of the PUTs fail', async () => {
      // The discriminator against a per-row ``revertOnFailure`` chain: two
      // failures under one ``Promise.all`` must produce one restore and one
      // alert, not one of each per rejection.
      echoStore();
      const original = [
        makeHabit({ id: 1, name: 'Meditate', stage: 'Beige' }),
        makeHabit({ id: 2, name: 'Walk', stage: 'Purple' }),
      ];
      useHabitStore.setState({ habits: original });
      (habitsApi.update as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('boom')) as never,
      );

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.name)).toEqual(['Meditate', 'Walk']);
      expect(stored.map((h) => h.stage)).toEqual(['Beige', 'Purple']);
      expect(alertMock()).toHaveBeenCalledTimes(1);
      expect(saveHabits).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 1, name: 'Meditate', stage: 'Beige' }),
          expect.objectContaining({ id: 2, name: 'Walk', stage: 'Purple' }),
        ]),
      );
    });

    it('rolls back once and displaces nobody when the new habit itself cannot be created', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate', stage: 'Beige' })] });
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => Promise.reject(new Error('nope')) as never,
      );

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(habitsApi.update).not.toHaveBeenCalled();
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['Meditate']);
      expect(alertMock()).toHaveBeenCalledTimes(1);
    });

    /**
     * The id the server hands back for the newly-created row. Deliberately not
     * 1 or 2 — the ids of the rows already in the store — so a compensating
     * DELETE aimed at the wrong habit cannot satisfy the assertion.
     */
    const CREATED_HABIT_ID = 77;

    /** Answer the list endpoint with rows the store does not currently hold. */
    const serverHolds = (...rows: Habit[]): void => {
      (habitsApi.listAll as jest.Mock).mockImplementation(
        () =>
          Promise.resolve(
            rows.map((h) => ({
              ...h,
              start_date: h.start_date.toISOString().slice(0, 10),
              goals: [],
            })),
          ) as never,
      );
    };

    /** POST answers with a real server id; every displacing PUT is refused. */
    const halfFailedInsert = (): void => {
      (habitsApi.create as jest.Mock).mockImplementation(
        () => Promise.resolve({ id: CREATED_HABIT_ID }) as never,
      );
      (habitsApi.update as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('boom')) as never,
      );
    };

    it('insertHabitAtWithId names the server id of the habit it kept (#2861)', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      (habitsApi.create as jest.Mock).mockImplementation(
        () => Promise.resolve({ id: CREATED_HABIT_ID }) as never,
      );

      const outcome = await habitManager.insertHabitAtWithId(
        { name: 'Journaling', icon: '\u{1F4D3}' },
        0,
      );

      expect(outcome).toEqual({ kept: true, habitId: CREATED_HABIT_ID });
    });

    it('creates a timer-linked habit with its chosen goals and unlocked state atomically', async () => {
      echoStore();
      const goals = {
        target_unit: 'minutes',
        frequency: 1,
        frequency_unit: 'per_day',
        low: 10,
        clear: 20,
        stretch: 45,
      };
      const input = { name: 'Journaling', icon: '\u{1F4D3}', goals, revealed: true };
      await habitManager.insertHabitAtWithId(input, 0, 'UTC');
      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ goals, revealed: true }),
      );
      expect(habitsApi.create).toHaveBeenCalledTimes(1);
      expect(goalsApi.update).not.toHaveBeenCalled();
    });

    it('insertHabitAtWithId names no id when the habit was taken back off', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      halfFailedInsert();

      const outcome = await habitManager.insertHabitAtWithId(
        { name: 'Journaling', icon: '\u{1F4D3}' },
        0,
      );

      expect(outcome).toEqual({ kept: false, habitId: null });
    });

    it('insertHabitAtWithId still names the id when the habit stayed, out of place', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      halfFailedInsert();
      (habitsApi.delete as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('nope')) as never,
      );
      serverHolds(
        makeHabit({ id: 1, name: 'Meditate' }),
        makeHabit({ id: CREATED_HABIT_ID, name: 'Journaling' }),
      );

      const outcome = await habitManager.insertHabitAtWithId(
        { name: 'Journaling', icon: '\u{1F4D3}' },
        0,
      );

      expect(outcome).toEqual({ kept: true, habitId: CREATED_HABIT_ID });
    });

    it('takes the habit it just created back off the server when a displacing PUT fails', async () => {
      // #2729: the create landed and a PUT did not, so rolling the STORE back
      // to ``prev`` left a habit the writer never confirmed sitting on the
      // server, ready to reappear at the next cold load.
      echoStore();
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, name: 'Meditate' }), makeHabit({ id: 2, name: 'Walk' })],
      });
      halfFailedInsert();

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      // Non-vacuity: the row has to have been created before its absence can
      // mean anything, and the DELETE has to name THAT row.
      expect(habitsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Journaling', sort_order: 0 }),
      );
      expect(habitsApi.delete).toHaveBeenCalledTimes(1);
      expect(habitsApi.delete).toHaveBeenCalledWith(CREATED_HABIT_ID);
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual(['Meditate', 'Walk']);
    });

    it('tells the writer the habit is not in their list, and claims nothing about the rest', async () => {
      // The old sentence said "Your habits are as they were", which was true of
      // the device and false of the server: some of the displacing PUTs may
      // have landed before one was refused. Written out by hand rather than
      // imported, so a copy change that breaks the promise fails here.
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      halfFailedInsert();

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(alertMock()).toHaveBeenCalledTimes(1);
      expect(alertMock()).toHaveBeenCalledWith(
        "Couldn't sync",
        "We couldn't save that habit in the place you chose, so it isn't in your list. " +
          'Try adding it again when you are ready.',
      );
    });

    it('says the habit was saved out of place when it cannot be taken back off', async () => {
      // The compensating DELETE has its own failure path, and it must still end
      // in a true sentence rather than in the "nothing changed" reassurance.
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      halfFailedInsert();
      (habitsApi.delete as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('nope')) as never,
      );
      // What the server really holds once the DELETE has been refused: the row
      // the writer never confirmed, appended rather than placed where they
      // asked. The re-read has to reach this, not echo the rolled-back store.
      serverHolds(
        makeHabit({ id: 1, name: 'Meditate' }),
        makeHabit({ id: CREATED_HABIT_ID, name: 'Journaling' }),
      );

      const saved = await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(alertMock()).toHaveBeenCalledWith(
        "Couldn't sync",
        'That habit was saved, but not in the place you chose — and we could not take it ' +
          'back off. It will be in your Habits list once the list refreshes, somewhere other ' +
          'than the spot you picked. Move or delete it there rather than adding it again.',
      );
      // "once the list refreshes it will be there" is a promise, so the refresh
      // has to actually happen and the row it names has to arrive.
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual([
        'Meditate',
        'Journaling',
      ]);
      // The row IS on the server, so the offer must not invite a second add.
      expect(saved).toBe(true);
    });

    it('fails closed when the create answered with no id to aim the DELETE at', async () => {
      // A POST that resolved put a row up there whether or not the body carried
      // an id back. With no id there is nothing to compensate with, so the
      // writer must get the honest sentence rather than the reassuring one.
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      (habitsApi.create as jest.Mock).mockImplementation(() => Promise.resolve({}) as never);
      (habitsApi.update as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('boom')) as never,
      );

      const saved = await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(habitsApi.delete).not.toHaveBeenCalled();
      expect(saved).toBe(true);
      expect(alertMock()).toHaveBeenCalledWith(
        "Couldn't sync",
        'That habit was saved, but not in the place you chose — and we could not take it ' +
          'back off. It will be in your Habits list once the list refreshes, somewhere other ' +
          'than the spot you picked. Move or delete it there rather than adding it again.',
      );
    });

    it('does not report a failed write when only the confirming re-fetch fails', async () => {
      // #2729 defect 2: create and every PUT landed. A re-fetch that then blows
      // up says nothing about the write, so it must neither roll the store back
      // nor undo the habit.
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      (habitsApi.listAll as jest.Mock).mockImplementation(
        () => Promise.reject(new Error('confirmation read failed')) as never,
      );

      const saved = await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(saved).toBe(true);
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual([
        'Journaling',
        'Meditate',
      ]);
      expect(habitsApi.delete).not.toHaveBeenCalled();
      expect(alertMock()).toHaveBeenCalledWith(
        "Couldn't sync",
        'Your habit is saved in the place you chose. We could not refresh your list from the ' +
          'server afterwards, so what you see may be out of date — pull down to refresh.',
      );
    });

    it('dates the new habit by the rung it lands on, not the rung an append would have given it', async () => {
      echoStore();
      const anchor = new Date();
      anchor.setUTCHours(0, 0, 0, 0);
      anchor.setUTCDate(anchor.getUTCDate() + 30);
      useProgramStore.getState().hydrateProgramStartDate(anchor);
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'Meditate', start_date: new Date(anchor) }),
          makeHabit({ id: 2, name: 'Walk' }),
          makeHabit({ id: 3, name: 'Read' }),
        ],
      });
      let optimistic: Habit | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(() => {
        optimistic = useHabitStore.getState().habits[0];
        return Promise.resolve({}) as never;
      });

      await habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(optimistic?.name).toBe('Journaling');
      expect(dayKeyInTZ(optimistic!.start_date, DEVICE_TIMEZONE)).toBe(
        dayKeyInTZ(calculateHabitStartDate(anchor, 0), DEVICE_TIMEZONE),
      );
    });

    it('tells the caller the habit is on the server, so an offer can say so', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });

      await expect(
        habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0),
      ).resolves.toBe(true);
    });

    it('tells the caller when the write rolled back, so nothing claims a habit that is gone', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => Promise.reject(new Error('nope')) as never,
      );

      await expect(
        habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0),
      ).resolves.toBe(false);
    });

    it('shows the new habit before the server has answered', async () => {
      echoStore();
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Meditate' })] });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.insertHabitAt({ name: 'Journaling', icon: '\u{1F4D3}' }, 0);

      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual([
        'Journaling',
        'Meditate',
      ]);
      expect(saveHabits).toHaveBeenCalled();

      resolveCreate?.();
      await inFlight;
    });
  });

  describe('logUnit primitives (apply / commit / rollback)', () => {
    it('prepareLogUnit + applyLogUnitContext appends a completion and returns the updated habit', () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC');
      expect(ctx).not.toBeNull();
      habitManager.applyLogUnitContext(ctx!);

      expect(ctx!.next[0]!.completions).toHaveLength(1);
      expect(ctx!.next[0]!.completions![0]!.local_day).toBe(dayKeyInTZ(new Date(), 'UTC'));
      expect(useHabitStore.getState().habits[0]!.completions).toHaveLength(1);
      expect(uuidValidate(ctx!.operationId)).toBe(true);
    });

    it('commitLogUnitContext POSTs the goal completion to the API', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;
      habitManager.applyLogUnitContext(ctx);

      await habitManager.commitLogUnitContext(ctx);

      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        {
          goal_id: ctx.currentGoal.id,
          did_complete: true,
          completed_units: 1,
        },
        { idempotencyKey: `log-unit:${ctx.operationId}` },
      );
    });

    it('marks measured timer units without changing the stable retry identity', async () => {
      useHabitStore.setState({ habits: [makeServerHabit()] });
      const ctx = habitManager.prepareLogUnit(SERVER_HABIT_ID, 10, 'UTC')!;
      await habitManager.commitLogUnitContext(ctx, { viaTimer: true });
      await habitManager.commitLogUnitContext(ctx, { viaTimer: true });
      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(2);
      for (const call of (goalCompletionsApi.create as jest.Mock).mock.calls) {
        expect(call).toEqual([
          expect.objectContaining({ completed_units: 10, via_timer: true }),
          { idempotencyKey: `log-unit:${ctx.operationId}` },
        ]);
      }
    });

    it('preserves practice-link provenance when posting measured habit units', async () => {
      useHabitStore.setState({ habits: [makeServerHabit()] });
      const ctx = habitManager.prepareLogUnit(SERVER_HABIT_ID, 10, 'UTC')!;
      await habitManager.commitLogUnitContext(ctx, { viaTimer: true, source: 'practice_link' });
      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ completed_units: 10, via_timer: true, source: 'practice_link' }),
        { idempotencyKey: `log-unit:${ctx.operationId}` },
      );
    });

    it('cancels a timer log that loses its owner while waiting behind an earlier commit', async () => {
      useHabitStore.setState({ habits: [makeServerHabit()] });
      let releaseFirst: ((_result: CheckInResult) => void) | undefined;
      (goalCompletionsApi.create as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<CheckInResult>((resolve) => {
            releaseFirst = resolve;
          }),
      );
      const first = habitManager.prepareLogUnit(SERVER_HABIT_ID, 10, 'UTC')!;
      const second = habitManager.prepareLogUnit(SERVER_HABIT_ID, 10, 'UTC')!;
      const firstCommit = habitManager.commitLogUnitContext(first);
      let current = true;
      const secondCommit = habitManager.commitLogUnitContext(second, {
        viaTimer: true,
        isCurrent: () => current,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(1);
      current = false;
      releaseFirst!({ streak: 0, milestones: [], reason_code: 'units_adjusted', day_units: 10 });
      await firstCommit;
      await expect(secondCommit).resolves.toBeNull();
      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(1);
    });

    it('commitLogUnitContext sends the signed amount the person typed', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const ctx = habitManager.prepareLogUnit(1, -10, 'UTC')!;

      await habitManager.commitLogUnitContext(ctx);

      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ completed_units: -10 }),
        expect.objectContaining({ idempotencyKey: `log-unit:${ctx.operationId}` }),
      );
    });

    it('posts a correction against the tier that held the pre-correction total', async () => {
      const goals = makeHabit().goals.map((goal) => ({ ...goal, target: goal.target * 5 }));
      useHabitStore.setState({
        habits: [
          makeHabit({
            goals,
            completions: [{ id: 'logged', timestamp: new Date(), completed_units: 15 }],
          }),
        ],
      });

      const ctx = habitManager.prepareLogUnit(1, -99, 'UTC')!;
      await habitManager.commitLogUnitContext(ctx);

      expect(ctx.newProgress).toBe(0);
      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ goal_id: 3, completed_units: -99 }),
        expect.objectContaining({ idempotencyKey: `log-unit:${ctx.operationId}` }),
      );
    });

    it('commitLogUnitContext represents an explicit zero as a miss', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const ctx = habitManager.prepareLogUnit(1, 0, 'UTC')!;

      await habitManager.commitLogUnitContext(ctx);

      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        expect.objectContaining({ did_complete: false, completed_units: 0 }),
        expect.objectContaining({ idempotencyKey: `log-unit:${ctx.operationId}` }),
      );
    });

    it('serializes rapid logs for one habit/day so responses cannot reconcile out of order', async () => {
      const goals = makeHabit().goals.map((goal) => ({ ...goal, target: goal.target * 100 }));
      useHabitStore.setState({ habits: [makeHabit({ goals })] });
      let resolveFirst: ((result: CheckInResult) => void) | undefined;
      (goalCompletionsApi.create as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise<CheckInResult>((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockImplementationOnce(() =>
          Promise.resolve({
            streak: 1,
            milestones: [],
            reason_code: 'units_adjusted',
            day_units: 15,
          } satisfies CheckInResult),
        );

      const first = habitManager.prepareLogUnit(1, 10, 'UTC')!;
      habitManager.applyLogUnitContext(first);
      const second = habitManager.prepareLogUnit(1, 5, 'UTC')!;
      habitManager.applyLogUnitContext(second);

      const firstCommit = habitManager.commitLogUnitContext(first);
      const secondCommit = habitManager.commitLogUnitContext(second);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(1);
      resolveFirst?.({
        streak: 1,
        milestones: [],
        reason_code: 'streak_incremented',
        day_units: 10,
      });
      await expect(firstCommit).resolves.toEqual(expect.objectContaining({ day_units: 10 }));
      await expect(secondCommit).resolves.toEqual(expect.objectContaining({ day_units: 15 }));
      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(2);
    });

    it.each([
      { laterAmount: 1, expectedTotal: 11, operation: 'add' },
      { laterAmount: -1, expectedTotal: 9, operation: 'subtract' },
    ])(
      'keeps a later optimistic $operation visible when the preceding set-sized correction confirms',
      ({ laterAmount, expectedTotal }) => {
        const goals = makeHabit().goals.map((goal) => ({ ...goal, target: goal.target * 100 }));
        useHabitStore.setState({ habits: [makeHabit({ goals })] });

        const setToTen = habitManager.prepareLogUnit(1, 10, 'UTC')!;
        habitManager.applyLogUnitContext(setToTen);
        const laterLog = habitManager.prepareLogUnit(1, laterAmount, 'UTC')!;
        habitManager.applyLogUnitContext(laterLog);

        habitManager.reconcileLogUnitContext(setToTen, {
          streak: 1,
          milestones: [],
          reason_code: 'streak_incremented',
          day_units: 10,
        });

        expect(calculateTodaysProgress(useHabitStore.getState().habits[0]!, 'UTC')).toBe(
          expectedTotal,
        );

        habitManager.reconcileLogUnitContext(laterLog, {
          streak: 1,
          milestones: [],
          reason_code: 'units_adjusted',
          day_units: expectedTotal,
        });
        expect(calculateTodaysProgress(useHabitStore.getState().habits[0]!, 'UTC')).toBe(
          expectedTotal,
        );
      },
    );

    it('prepareLogUnit records completedOn when backfilling a past day', () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC', yesterday)!;

      expect(ctx.completedOn).toBe(dayKeyInTZ(yesterday, 'UTC'));
    });

    it('prepareLogUnit leaves completedOn undefined when the date is today', () => {
      useHabitStore.setState({ habits: [makeHabit()] });

      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC', new Date())!;

      expect(ctx.completedOn).toBeUndefined();
    });

    it('commitLogUnitContext forwards completed_on for a backfilled day', async () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC', yesterday)!;

      await habitManager.commitLogUnitContext(ctx);

      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        {
          goal_id: ctx.currentGoal.id,
          did_complete: true,
          completed_on: dayKeyInTZ(yesterday, 'UTC'),
          completed_units: 1,
        },
        { idempotencyKey: `log-unit:${ctx.operationId}` },
      );
    });

    it('reconciles every optimistic row for the day to the authoritative habit total', () => {
      const now = new Date();
      useHabitStore.setState({
        habits: [
          makeHabit({
            streak: 2,
            completions: [
              { id: 'low', timestamp: now, completed_units: 10 },
              { id: 'clear', timestamp: now, completed_units: 5 },
            ],
          }),
        ],
      });
      const ctx = habitManager.prepareLogUnit(1, -5, 'UTC', now)!;
      habitManager.applyLogUnitContext(ctx);

      habitManager.reconcileLogUnitContext(ctx, {
        streak: 2,
        milestones: [],
        reason_code: 'units_adjusted',
        day_units: 10,
      });

      const habit = useHabitStore.getState().habits[0]!;
      const todayRows = habit.completions!.filter(
        (entry) => dayKeyInTZ(entry.timestamp, 'UTC') === dayKeyInTZ(now, 'UTC'),
      );
      expect(todayRows).toHaveLength(1);
      expect(todayRows[0]!.local_day).toBe(dayKeyInTZ(now, 'UTC'));
      expect(todayRows.reduce((sum, entry) => sum + entry.completed_units, 0)).toBe(10);
      expect(habit.streak).toBe(2);
    });

    it('buildLogUnitToast returns a milestone config when a tier is reached', () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx);

      expect(toast).not.toBeNull();
      expect(toast!.message).toMatch(/Low Goal met/i);
    });

    it('buildLogUnitToast returns a confirmation toast when no milestone fires', () => {
      // Without this, ``logUnit`` could complete with no visible feedback at
      // all when the user added units that did not cross a tier threshold —
      // matching the user-reported "logging units is doing nothing" symptom.
      // The progress-bar redraw is too subtle to register as feedback on
      // mobile, so every successful log now surfaces an explicit toast.
      useHabitStore.setState({
        habits: [
          makeHabit({
            completions: [{ id: 'pre', timestamp: new Date(), completed_units: 5 }],
          }),
        ],
      });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx);

      expect(toast).not.toBeNull();
      expect(toast!.message).toMatch(/logged/i);
    });

    it('buildLogUnitToast names a crossed run milestone on its own line', () => {
      useHabitStore.setState({ habits: [makeHabit({ name: 'Morning pages' })] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx, {
        streak: 21,
        milestones: [{ threshold: 21, kind: 'streak_milestone' }],
        reason_code: 'ok',
        day_units: 1,
      });

      expect(toast.message.split('\n')).toEqual([
        expect.stringMatching(/Low Goal met/),
        'Twenty-one days. One full stage of Morning pages.',
      ]);
    });

    it('buildLogUnitToast adds no line when the run is only beginning', () => {
      useHabitStore.setState({ habits: [makeHabit()] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx, {
        streak: 1,
        milestones: [{ threshold: 1, kind: 'streak_started' }],
        reason_code: 'ok',
        day_units: 1,
      });

      expect(toast.message).not.toContain('\n');
    });

    it('buildLogUnitToast names a negative correction and its unit', () => {
      const goals = makeHabit().goals.map((goal) => ({ ...goal, target_unit: 'g' }));
      useHabitStore.setState({ habits: [makeHabit({ name: 'Protein', goals })] });
      const ctx = habitManager.prepareLogUnit(1, -10, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx, {
        streak: 1,
        milestones: [],
        reason_code: 'units_adjusted',
        day_units: 5,
      });

      expect(toast.message).toBe('Subtracted 10 g from Protein');
    });

    it('buildLogUnitToast explains when a correction clamps today to zero', () => {
      const goals = makeHabit().goals.map((goal) => ({ ...goal, target_unit: 'g' }));
      useHabitStore.setState({ habits: [makeHabit({ name: 'Protein', goals })] });
      const ctx = habitManager.prepareLogUnit(1, -99, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx, {
        streak: 0,
        milestones: [],
        reason_code: 'units_adjusted',
        day_units: 0,
      });

      expect(toast.message).toBe('Protein is back to 0 g today');
    });

    it('rollbackLogUnitContext restores both the store AND the persisted snapshot', () => {
      const habit = makeHabit();
      const prev = [habit];
      useHabitStore.setState({ habits: prev });

      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;
      habitManager.applyLogUnitContext(ctx);
      expect(useHabitStore.getState().habits[0]!.completions).toHaveLength(1);

      habitManager.rollbackLogUnitContext(ctx);

      // Store reverted.
      expect(useHabitStore.getState().habits[0]!.completions).toHaveLength(0);
      // Disk reverted — saveHabits called with the pre-apply snapshot, not
      // the optimistic next list. This is the BUG-FE-HABIT-001 regression
      // guard: before the fix, only the store reverted while AsyncStorage
      // held the optimistic state and rehydrated stale on next launch.
      expect(saveHabits).toHaveBeenLastCalledWith(prev);
    });

    it('prepareLogUnit returns null when no habit matches the id', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1 })] });

      const ctx = habitManager.prepareLogUnit(999, 1, 'UTC');

      expect(ctx).toBeNull();
    });

    // Regression: when the tz arg was hardcoded UTC, milestone toasts could
    // re-fire (or fire on the wrong baseline) when the user's local day
    // boundary disagreed with UTC's. Pinning the bucketing in two zones with
    // an inverted boundary proves the tz parameter actually reaches the
    // calc, not just the function signature.
    it('prepareLogUnit buckets oldProgress in the supplied IANA zone', () => {
      // Anchor "now" to 12:00 UTC so the relationship between the completion
      // (04:00 UTC same day) and the UTC/Anchorage "today" is deterministic
      // regardless of when CI runs. Without this anchor, runs in the early
      // UTC morning saw Anchorage's "today" match the completion's previous-day
      // bucket and flipped the assertion.
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-05-15T12:00:00.000Z'));
      try {
        const earlyUtc = new Date('2026-05-15T04:00:00.000Z');

        useHabitStore.setState({
          habits: [
            makeHabit({
              completions: [{ id: 'pre', timestamp: earlyUtc, completed_units: 1 }],
            }),
          ],
        });

        const utcCtx = habitManager.prepareLogUnit(1, 1, 'UTC')!;
        // In UTC, the prior completion is in today's bucket -> oldProgress = 1.
        expect(utcCtx.oldProgress).toBe(1);

        // Reset the store so the second prepareLogUnit sees the same baseline.
        useHabitStore.setState({
          habits: [
            makeHabit({
              completions: [{ id: 'pre', timestamp: earlyUtc, completed_units: 1 }],
            }),
          ],
        });

        const anchorageCtx = habitManager.prepareLogUnit(1, 1, 'America/Anchorage')!;
        // In Anchorage, the prior completion landed in yesterday's bucket ->
        // oldProgress = 0, so milestone detection treats this as a fresh start.
        expect(anchorageCtx.oldProgress).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('onboardingSave', () => {
    it('builds goal tiers and calls the API for each habit', async () => {
      const newHabits: OnboardingHabit[] = [
        {
          id: 'a',
          name: 'Meditate',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date('2025-01-01'),
        },
      ];
      const showToast = jest.fn();

      await habitManager.onboardingSave(newHabits, showToast);

      expect(useHabitStore.getState().habits).toHaveLength(1);
      expect(useHabitStore.getState().habits[0]!.goals).toHaveLength(3);
      expect(habitsApi.create).toHaveBeenCalled();
      expect(showToast).toHaveBeenCalled();
    });

    it('buildOnboardingHabits defaults every habit to locked, regardless of stage', async () => {
      const newHabits: OnboardingHabit[] = [
        {
          id: 'a',
          name: 'Meditate',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date('2025-01-01'),
        },
        {
          id: 'b',
          name: 'Journal',
          icon: '\u{1F4D3}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Purple',
          start_date: new Date('2025-01-22'),
        },
      ];

      await habitManager.onboardingSave(newHabits, jest.fn());

      const habits = useHabitStore.getState().habits;
      expect(habits.every((h) => h.revealed === false)).toBe(true);
    });

    it('anchors the universal program calendar to the earliest habit start date', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      const newHabits: OnboardingHabit[] = [
        {
          id: 'b',
          name: 'Belong',
          icon: '\u{1F49C}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Purple',
          start_date: new Date('2026-01-22'),
        },
        {
          id: 'a',
          name: 'Survive',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date('2026-01-01'),
        },
      ];

      await habitManager.onboardingSave(newHabits, jest.fn());

      const anchor = useProgramStore.getState().programStartDate;
      // Normalised to local midnight by the store; compare the calendar day.
      expect(anchor).not.toBeNull();
      expect(anchor!.getFullYear()).toBe(2026);
      expect(anchor!.getMonth()).toBe(0);
      expect(anchor!.getDate()).toBe(1);
    });

    it('refreshes habits from the server after sync so local IDs match the wire', async () => {
      // Synthetic onboarding IDs would otherwise stay in the store while the
      // server has its real autoincrement IDs — every log POST then 404s.
      const newHabits: OnboardingHabit[] = [
        {
          id: 'a',
          name: 'Meditate',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date('2025-01-01'),
        },
      ];
      // Server returns the habit with a real autoincrement id (47), real
      // goal ids (101/102/103), and the same name we POSTed.
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 47,
          name: 'Meditate',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            {
              id: 101,
              habit_id: 47,
              title: 'Low',
              tier: 'low',
              target: 1,
              target_unit: 'units',
              frequency: 1,
              frequency_unit: 'per_day',
              is_additive: true,
            },
            {
              id: 102,
              habit_id: 47,
              title: 'Clear',
              tier: 'clear',
              target: 2,
              target_unit: 'units',
              frequency: 1,
              frequency_unit: 'per_day',
              is_additive: true,
            },
            {
              id: 103,
              habit_id: 47,
              title: 'Stretch',
              tier: 'stretch',
              target: 3,
              target_unit: 'units',
              frequency: 1,
              frequency_unit: 'per_day',
              is_additive: true,
            },
          ],
        },
      ] as never);

      await habitManager.onboardingSave(newHabits, jest.fn());

      // Store now reflects the server's IDs, not the synthetic ones.
      const stored = useHabitStore.getState().habits;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.id).toBe(47);
      expect(stored[0]!.goals.map((g) => g.id)).toEqual([101, 102, 103]);
    });
  });

  describe('onboardingSave merge', () => {
    const MEDITATE = 'Meditate';
    const EVENING_READ = 'Evening Read';
    const KEPT_HABIT_ID = 47;
    const KEPT_GOAL_IDS = [101, 102, 103];
    const CARRYOVER_ID = 51;
    const CARRYOVER_START = new Date('2020-03-04');
    const PICK_START = new Date('2026-01-01');

    /** A pick as the onboarding modal emits it: a chip key, never a habit id. */
    const pick = (overrides: Partial<OnboardingHabit> = {}): OnboardingHabit => ({
      id: 'a',
      name: MEDITATE,
      icon: '\u{1F9D8}',
      energy_cost: 1,
      energy_return: 3,
      stage: 'Purple',
      start_date: PICK_START,
      ...overrides,
    });

    /** A habit the server issued ids for, with history the merge must not wipe. */
    const keptHabit = (overrides: Partial<Habit> = {}): Habit =>
      makeServerHabit({
        id: KEPT_HABIT_ID,
        name: MEDITATE,
        stage: 'Beige',
        revealed: true,
        streak: 9,
        energy_cost: 1,
        energy_return: 3,
        completions: [{ timestamp: new Date('2025-02-01'), completed_units: 1 }],
        goals: makeHabit().goals.map((g, i) => ({ ...g, id: KEPT_GOAL_IDS[i]! })),
        ...overrides,
      });

    afterEach(() => {
      // ``jest.clearAllMocks`` clears recorded calls but keeps implementations
      // AND any unconsumed ``...Once`` queue, so a case that reprograms a
      // boundary has to reset it, not merely re-implement it. A single
      // ``mockRejectedValueOnce`` that no call reached would otherwise sit in
      // the queue and reject the first delete of some later, unrelated test.
      for (const boundary of [habitsApi.create, habitsApi.delete]) {
        const mock = boundary as jest.Mock;
        mock.mockReset();
        mock.mockImplementation(() => Promise.resolve({}));
      }
      useProgramStore.getState().hydrateProgramStartDate(null);
    });

    it('re-entering a habit the user already has PUTs the existing row instead of POSTing a name the server rejects', async () => {
      useHabitStore.setState({ habits: [keptHabit()] });

      const inFlight = habitManager.onboardingSave(
        [pick({ energy_cost: 4, energy_return: 2 })],
        jest.fn(),
      );
      // Read before awaiting: the scaffold used to replace the store for the
      // whole window between the optimistic write and the trailing reload.
      const beforeReload = useHabitStore.getState().habits[0]!;
      await inFlight;

      // The stage and start date are the two fields a kept habit does not
      // always take from the pick -- whether it does turns on having already
      // begun, which the two cases below assert either way.
      expect(habitsApi.update).toHaveBeenCalledWith(
        KEPT_HABIT_ID,
        expect.objectContaining({
          name: MEDITATE,
          energy_cost: 4,
          energy_return: 2,
          sort_order: 0,
          revealed: true,
        }),
      );
      expect(habitsApi.create).not.toHaveBeenCalled();
      expect(beforeReload.id).toBe(KEPT_HABIT_ID);
      expect(beforeReload.streak).toBe(9);
      expect(beforeReload.completions).toHaveLength(1);
      expect(beforeReload.goals.map((g) => g.id)).toEqual(KEPT_GOAL_IDS);
      expect(beforeReload.revealed).toBe(true);
      expect(beforeReload.hasClientMintedIds).not.toBe(true);
    });

    it('re-entering a carryover keeps it on the negative lap with its own start date', async () => {
      useHabitStore.setState({
        habits: [
          makeServerHabit({
            id: CARRYOVER_ID,
            name: EVENING_READ,
            stage: 'Beige',
            is_carryover: true,
            start_date: CARRYOVER_START,
          }),
        ],
      });

      await habitManager.onboardingSave([pick({ name: EVENING_READ, energy_cost: 4 })], jest.fn());

      expect(habitsApi.create).not.toHaveBeenCalled();
      expect(habitsApi.update).toHaveBeenCalledWith(
        CARRYOVER_ID,
        expect.objectContaining({
          is_carryover: true,
          start_date: '2020-03-04',
          stage: 'Beige',
          energy_cost: 4,
        }),
      );
      const negativeLap = buildPagedHabits(useHabitStore.getState().habits, -1, 10);
      expect(negativeLap.habits.map((h) => h.id)).toEqual([CARRYOVER_ID]);
    });

    it('retains an existing habit the picks never name instead of releasing it', async () => {
      useHabitStore.setState({
        habits: [keptHabit(), makeServerHabit({ id: 48, name: 'Walk', sort_order: 1 })],
      });

      await habitManager.onboardingSave([pick({ energy_cost: 4 })], jest.fn());

      expect(habitsApi.delete).not.toHaveBeenCalled();
      expect(cancelForHabit).not.toHaveBeenCalled();
      expect(useHabitStore.getState().habits.map((h) => h.id)).toEqual([KEPT_HABIT_ID, 48]);
      expect(habitsApi.update).toHaveBeenCalledTimes(1);
      expect(habitsApi.update).toHaveBeenCalledWith(
        KEPT_HABIT_ID,
        expect.objectContaining({ energy_cost: 4 }),
      );
    });

    it('issues no wire call at all when the picks change nothing', async () => {
      useHabitStore.setState({
        habits: [keptHabit({ sort_order: 0, stage: 'Purple', start_date: PICK_START })],
      });

      await habitManager.onboardingSave([pick({ energy_cost: 1, energy_return: 3 })], jest.fn());

      expect(habitsApi.update).not.toHaveBeenCalled();
      expect(habitsApi.create).not.toHaveBeenCalled();
      expect(habitsApi.delete).not.toHaveBeenCalled();
    });

    it('mints new ids above the rows it kept and never addresses a demo tile', async () => {
      useHabitStore.setState({
        habits: [makeDemoHabit({ id: 3, name: 'Sample' }), keptHabit()],
      });

      await habitManager.onboardingSave(
        [pick({ energy_cost: 4 }), pick({ id: 'b', name: 'Sample' })],
        jest.fn(),
      );

      // The demo tile shares its fabricated id with nobody's real row here, but
      // it is the id the guard exists for: it must reach neither PUT nor DELETE.
      expect(habitsApi.update).not.toHaveBeenCalledWith(3, expect.anything());
      expect(habitsApi.delete).not.toHaveBeenCalled();
      expect(habitsApi.create).toHaveBeenCalledTimes(1);
      const minted = useHabitStore.getState().habits.find((h) => h.name === 'Sample')!;
      expect(minted.id).toBeGreaterThan(KEPT_HABIT_ID);
      expect(minted.goals.every((g) => g.id! > KEPT_GOAL_IDS[2]!)).toBe(true);
      expect(minted.hasClientMintedIds).toBe(true);
    });

    it('awaits the DELETE of a released name before POSTing a new habit that reuses it', async () => {
      let deleteResolved = false;
      let createSawDeleteResolved: boolean | null = null;
      (habitsApi.delete as jest.Mock).mockImplementation(() =>
        Promise.resolve().then(() => {
          deleteResolved = true;
        }),
      );
      (habitsApi.create as jest.Mock).mockImplementation(() => {
        createSawDeleteResolved = deleteResolved;
        return Promise.resolve({});
      });
      useHabitStore.setState({ habits: [keptHabit()] });

      const plan: HabitMergePlan = [
        { kind: 'released', habitId: KEPT_HABIT_ID },
        { kind: 'new', habit: pick() },
      ];
      await habitManager.onboardingSave(plan, jest.fn());

      expect(habitsApi.delete).toHaveBeenCalledWith(KEPT_HABIT_ID);
      expect(createSawDeleteResolved).toBe(true);
      expect(cancelForHabit).toHaveBeenCalledWith(KEPT_HABIT_ID);
    });

    it('releasing a demo tile cancels its reminders locally and sends no DELETE', async () => {
      useHabitStore.setState({ habits: [makeDemoHabit({ id: 3, name: 'Sample' })] });

      await habitManager.onboardingSave([{ kind: 'released', habitId: 3 }], jest.fn());

      expect(habitsApi.delete).not.toHaveBeenCalled();
      expect(cancelForHabit).toHaveBeenCalledWith(3);
    });

    it('a failed release puts back only that habit and leaves the rest of the merge standing', async () => {
      (habitsApi.delete as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);
      useHabitStore.setState({
        habits: [
          keptHabit(),
          makeServerHabit({ id: 48, name: 'Walk' }),
          makeServerHabit({ id: 49, name: 'Stretch' }),
        ],
      });

      const plan: HabitMergePlan = [
        { kind: 'released', habitId: KEPT_HABIT_ID },
        { kind: 'released', habitId: 48 },
        { kind: 're-rated', habitId: 49, habit: pick({ name: 'Stretch', energy_cost: 4 }) },
      ];
      await habitManager.onboardingSave(plan, jest.fn());

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.id).sort((a, b) => a - b)).toEqual([KEPT_HABIT_ID, 49]);
      expect(stored.find((h) => h.id === 49)!.energy_cost).toBe(4);
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      expect(Alert.alert).toHaveBeenCalledTimes(1);
    });

    it('anchors the program to the picks, never to a carryover the pass brought along', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);
      useHabitStore.setState({
        habits: [
          makeServerHabit({
            id: CARRYOVER_ID,
            name: EVENING_READ,
            is_carryover: true,
            start_date: CARRYOVER_START,
          }),
        ],
      });

      await habitManager.onboardingSave(
        [
          pick({ name: EVENING_READ, start_date: new Date('2026-01-01') }),
          pick({ id: 'b', name: MEDITATE, start_date: new Date('2026-01-22') }),
        ],
        jest.fn(),
      );

      const anchor = useProgramStore.getState().programStartDate!;
      expect(anchor).not.toBeNull();
      expect(anchor.getFullYear()).toBe(2026);
      expect(anchor.getMonth()).toBe(0);
      expect(anchor.getDate()).toBe(1);
    });

    describe('the anchor a review pass writes', () => {
      // Driven through the review-step PRODUCER, not through bare picks. The
      // test above feeds picks the user typed, so its brought-along disposition
      // carries the date they just chose and the anchor is safe by accident.
      // The review step synthesises that pick from the row instead, and the
      // row's date is from before the program began at all -- which is the one
      // date the anchor must never be derived from, as the comment above the
      // derivation says in as many words.
      const BEFORE_THE_PROGRAM = new Date('2019-03-04');
      const STORED = new Date('2026-01-05');

      const carryoverStore = (): Habit[] => [
        makeServerHabit({
          id: CARRYOVER_ID,
          name: EVENING_READ,
          is_carryover: true,
          start_date: BEFORE_THE_PROGRAM,
        }),
      ];

      it('never derives it from the beginning of a habit brought along', async () => {
        useProgramStore.getState().hydrateProgramStartDate(STORED);
        const existing = carryoverStore();
        useHabitStore.setState({ habits: existing });

        const rows = buildReviewRows(existing);
        expect(rows[0]).toMatchObject({ keep: true, destination: 'bring-along' });
        const typed = pick({ id: 'new', name: MEDITATE, start_date: new Date('2026-02-09') });

        await habitManager.onboardingSave(buildMergePlan([typed], rows, existing), jest.fn());

        // The typed pick still wins over the stored anchor -- re-scaffolding to
        // a new date has to stay possible. What may not happen is the 2019 date
        // winning the min and pinning the program to a day seven years back.
        expect(useProgramStore.getState().programStartDate).toEqual(new Date('2026-02-09'));
      });

      it('leaves the stored one alone when every habit is brought along and none is typed', async () => {
        // The default path, end to end: a carryover row defaults to kept and
        // brought along, brought-along rows never enter the pool, so nothing in
        // this pass carries a date the user chose. There is no program date
        // here to find, and an absent one must not be invented.
        useProgramStore.getState().hydrateProgramStartDate(STORED);
        const existing = carryoverStore();
        useHabitStore.setState({ habits: existing });

        const rows = buildReviewRows(existing);
        await habitManager.onboardingSave(buildMergePlan([], rows, existing), jest.fn());

        expect(useProgramStore.getState().programStartDate).toEqual(STORED);
      });
    });

    it('walks a mixed pass through delete, update and create with exact call counts', async () => {
      useHabitStore.setState({
        habits: [
          keptHabit(),
          makeServerHabit({ id: 48, name: 'Walk' }),
          makeServerHabit({
            id: 49,
            name: EVENING_READ,
            is_carryover: true,
            start_date: CARRYOVER_START,
          }),
          makeServerHabit({ id: 50, name: 'Stretch' }),
        ],
      });

      const plan: HabitMergePlan = [
        { kind: 're-rated', habitId: KEPT_HABIT_ID, habit: pick({ energy_cost: 4 }) },
        { kind: 'brought-along', habitId: 49, habit: pick({ id: 'c', name: EVENING_READ }) },
        { kind: 'new', habit: pick({ id: 'd', name: 'Breathe' }) },
        { kind: 'released', habitId: 48 },
        { kind: 'retained', habitId: 50 },
      ];
      await habitManager.onboardingSave(plan, jest.fn());

      expect(habitsApi.delete).toHaveBeenCalledTimes(1);
      expect(habitsApi.delete).toHaveBeenCalledWith(48);
      expect(habitsApi.create).toHaveBeenCalledTimes(1);
      const updated = (habitsApi.update as jest.Mock).mock.calls.map((c) => c[0] as number);
      // 50 is retained, so only its position moves: it held no slot, which the
      // server sorts first, ahead of the habits this pass laid (#3768).
      expect(updated.sort((a, b) => a - b)).toEqual([KEPT_HABIT_ID, 49, 50]);
      expect(habitsApi.update).toHaveBeenCalledWith(
        50,
        expect.objectContaining({ name: 'Stretch', start_date: '2025-01-01', sort_order: 2 }),
      );
      expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual([
        MEDITATE,
        EVENING_READ,
        'Breathe',
        'Stretch',
      ]);
    });

    it('releases a habit named twice by one plan exactly once', async () => {
      // Without the de-duplication the second DELETE finds the row already
      // gone and rejects, the executor reads that as "this habit did not go",
      // and a habit the first call successfully deleted is put back.
      (habitsApi.delete as jest.Mock)
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new Error('habit_not_found') as never);
      useHabitStore.setState({
        habits: [keptHabit(), makeServerHabit({ id: 48, name: 'Walk' })],
      });

      const plan: HabitMergePlan = [
        { kind: 'released', habitId: KEPT_HABIT_ID },
        { kind: 'released', habitId: KEPT_HABIT_ID },
      ];
      await habitManager.onboardingSave(plan, jest.fn());

      expect(habitsApi.delete).toHaveBeenCalledTimes(1);
      expect(useHabitStore.getState().habits.map((h) => h.id)).toEqual([48]);
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('moves the program anchor to the dates on the picks even when every pick is a habit the user already had', async () => {
      // Characterisation, and a hazard worth naming. Saving a scaffolding pass
      // is an EXPLICIT anchor write -- it records a day the user chose, and it
      // outranks a stored one on purpose, because re-scaffolding to an EARLIER
      // date has to be possible. That rule is not this change's to revisit.
      //
      // What used to make it bite was upstream: the modal seeded its date
      // picker with today on every open, with no memory of the anchor already
      // stored, so a returning user who re-rated existing habits and never
      // touched the picker moved the whole program calendar without being
      // asked. The seed has since been fixed where it belonged -- the picker
      // now opens on the stored anchor, and today only when there is none --
      // and this rule was deliberately left standing rather than drifting with
      // it: a pick still outranks a stored anchor, because re-scaffolding to an
      // earlier date has to remain possible. The assertion below is what the
      // service does when a caller genuinely asks for a different date.
      useProgramStore.getState().hydrateProgramStartDate(new Date('2025-01-01'));
      useHabitStore.setState({ habits: [keptHabit()] });

      await habitManager.onboardingSave(
        [pick({ energy_cost: 4, start_date: new Date('2026-09-01') })],
        jest.fn(),
      );

      const anchor = useProgramStore.getState().programStartDate!;
      expect(anchor.getFullYear()).toBe(2026);
      expect(anchor.getMonth()).toBe(8);
      expect(anchor.getDate()).toBe(1);
    });

    it('a partial re-scaffold seats its picks first and keeps the others in order behind them', async () => {
      // The picks are laid from their index, so slots 0..2 are theirs (#3768):
      // stored behind Alpha, Bravo and Charlie they would land three rungs late
      // when their pass moves. The habits the pass never mentioned keep their
      // order among themselves.
      useHabitStore.setState({
        habits: [
          makeServerHabit({ id: 1, name: 'Alpha', sort_order: 0 }),
          makeServerHabit({ id: 2, name: 'Bravo', sort_order: 1 }),
          makeServerHabit({ id: 3, name: 'Charlie', sort_order: 2 }),
          makeServerHabit({ id: 4, name: 'Delta', sort_order: 3 }),
          makeServerHabit({ id: 5, name: 'Echo', sort_order: 4 }),
        ],
      });

      await habitManager.onboardingSave(
        [
          pick({ name: 'Delta', energy_cost: 4 }),
          pick({ id: 'b', name: 'Echo', energy_cost: 4 }),
          pick({ id: 'c', name: 'NewOne' }),
        ],
        jest.fn(),
      );

      const putIds = (habitsApi.update as jest.Mock).mock.calls.map((c) => c[0] as number);
      expect(putIds.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      const slots = new Map(useHabitStore.getState().habits.map((h) => [h.name, h.sort_order]));
      expect(Object.fromEntries(slots)).toEqual({
        Delta: 0,
        Echo: 1,
        NewOne: 2,
        Alpha: 3,
        Bravo: 4,
        Charlie: 5,
      });
    });

    it('a kept habit that has already begun keeps its beginning, ratings and all', async () => {
      // Moving a started habit's start_date forward is not a re-rating, it is a
      // reset -- and a silent one. The server returns a zero streak outright for
      // a start date in the future, and the modal's later slots are weeks out,
      // so an abstention habit with a long run and no log entries at all would
      // read as zero on the next load. The deliberate affordance for moving a
      // beginning already exists and clears the history that no longer applies.
      useHabitStore.setState({ habits: [keptHabit()] });

      await habitManager.onboardingSave(
        [pick({ energy_cost: 4, stage: 'Purple', start_date: new Date('2026-01-01') })],
        jest.fn(),
      );

      expect(habitsApi.update).toHaveBeenCalledWith(
        KEPT_HABIT_ID,
        expect.objectContaining({
          energy_cost: 4,
          start_date: '2025-01-01',
          stage: 'Beige',
        }),
      );
    });

    it('a kept habit that never began takes the new stage and staggered start date', async () => {
      useHabitStore.setState({
        habits: [keptHabit({ streak: 0, completions: [], stage: 'Beige' })],
      });

      await habitManager.onboardingSave(
        [pick({ energy_cost: 4, stage: 'Purple', start_date: new Date('2026-01-01') })],
        jest.fn(),
      );

      expect(habitsApi.update).toHaveBeenCalledWith(
        KEPT_HABIT_ID,
        expect.objectContaining({
          energy_cost: 4,
          start_date: '2026-01-01',
          stage: 'Purple',
        }),
      );
    });

    it('locks a habit it lays again and asks for it to open on its new day (#4079)', async () => {
      useHabitStore.setState({
        habits: [
          keptHabit({ streak: 0, completions: [], revealed: true }),
          makeServerHabit({ id: 48, name: 'Walk', streak: 3, revealed: true }),
        ],
      });

      await habitManager.onboardingSave(
        [pick(), pick({ id: 'b', name: 'Walk', energy_cost: 7 })],
        jest.fn(),
      );

      expect(habitsApi.update).toHaveBeenCalledWith(
        KEPT_HABIT_ID,
        expect.objectContaining({ revealed: false, offer_again: true }),
      );
      const begun = (habitsApi.update as jest.Mock).mock.calls.find((call) => call[0] === 48)!;
      expect(begun[1]).toEqual(expect.objectContaining({ revealed: true }));
      expect(begun[1]).not.toHaveProperty('offer_again');
    });

    it('leaves a lock set in habit settings a lock (#4079)', () => {
      const unlocked = keptHabit({ streak: 0, completions: [], revealed: true });
      useHabitStore.setState({ habits: [unlocked] });

      habitManager.updateHabit(
        { ...unlocked, revealed: false, start_date: new Date('2026-09-01') },
        'UTC',
      );

      const [, payload] = (habitsApi.update as jest.Mock).mock.calls[0]!;
      expect(payload).toEqual(expect.objectContaining({ revealed: false }));
      expect(payload).not.toHaveProperty('offer_again');
    });

    describe('the cache the trailing reload reads back', () => {
      /** The on-disk cache, echoed: what the merge persists is what the reload reads. */
      let cache: Habit[] | null = null;

      beforeEach(() => {
        cache = null;
        (loadHabits as jest.Mock).mockImplementation(() => Promise.resolve(cache));
        (saveHabits as jest.Mock).mockImplementation((...args: unknown[]) => {
          cache = args[0] as Habit[];
          return Promise.resolve(undefined);
        });
      });

      afterEach(() => {
        (loadHabits as jest.Mock).mockImplementation(() => Promise.resolve(null));
        (saveHabits as jest.Mock).mockImplementation(() => Promise.resolve(undefined));
      });

      it('a release-everything pass stays released across the reload', async () => {
        // The cache the previous session wrote. Without a persist of the merged
        // list, loadHabits' stuck-user recovery reads this back and re-POSTs
        // every habit the user just released.
        cache = [keptHabit()];
        useHabitStore.setState({ habits: [keptHabit()] });

        await habitManager.onboardingSave(
          [{ kind: 'released', habitId: KEPT_HABIT_ID }],
          jest.fn(),
        );

        expect(habitsApi.create).not.toHaveBeenCalled();
        expect(cache).toEqual([]);
        expect(useHabitStore.getState().habits).toEqual([]);
      });

      it('a retried offline first run does not stack a second copy of the same habit', async () => {
        // The scaffold rows persist now, so the retry sees them. They are the
        // user's own habits with only their ids provisional, so they are not
        // dropped as fabricated -- but the server cannot hold two habits under
        // one name, so neither may the store, or every retry adds a twin.
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        (habitsApi.create as jest.Mock).mockImplementation(() =>
          Promise.reject(new Error('offline')),
        );

        await habitManager.onboardingSave([pick()], jest.fn());
        await habitManager.onboardingSave([pick()], jest.fn());

        expect(useHabitStore.getState().habits.map((h) => h.name)).toEqual([MEDITATE]);
        expect(cache).toHaveLength(1);
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      });

      it('a first run whose creates all failed retries them through the stuck-user recovery', async () => {
        (habitsApi.create as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await habitManager.onboardingSave([pick()], jest.fn());

        expect(habitsApi.create).toHaveBeenCalledTimes(2);
        errorSpy.mockRestore();
      });
    });
  });

  describe('reveal helpers', () => {
    it('revealAllHabits flips every habit to revealed=true and PUTs each to the API', async () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, revealed: false }), makeHabit({ id: 2, revealed: false })],
      });

      habitManager.revealAllHabits();
      await Promise.resolve();

      expect(useHabitStore.getState().habits.every((h) => h.revealed === true)).toBe(true);
      expect(habitsApi.update).toHaveBeenCalledWith(1, expect.objectContaining({ revealed: true }));
      expect(habitsApi.update).toHaveBeenCalledWith(2, expect.objectContaining({ revealed: true }));
    });

    it('revealAllHabits rolls every habit back to its pre-unlock state when a PUT rejects', async () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, revealed: false }), makeHabit({ id: 2, revealed: false })],
      });
      (habitsApi.update as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      habitManager.revealAllHabits();
      await new Promise((resolve) => setImmediate(resolve));

      const habits = useHabitStore.getState().habits;
      expect(habits.every((h) => h.revealed === false)).toBe(true);
    });

    it('revealAllHabits unlocks demo tiles locally without PUTting their fabricated ids', async () => {
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, isDemoSeed: true, revealed: false }),
          makeHabit({ id: 2, isDemoSeed: true, revealed: false }),
        ],
      });

      habitManager.revealAllHabits();
      await Promise.resolve();

      expect(useHabitStore.getState().habits.map((h) => h.revealed)).toEqual([true, true]);
      expect(habitsApi.update).not.toHaveBeenCalled();
      const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
      expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('revealAllHabits PUTs only the server-backed row when demo tiles sit beside it', async () => {
      // id 42 sits outside the demo seed's 1..10 range, so the assertion cannot pass by coincidence.
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, isDemoSeed: true, revealed: false }),
          makeHabit({ id: 42, revealed: false }),
        ],
      });

      habitManager.revealAllHabits();
      await Promise.resolve();

      expect(habitsApi.update).toHaveBeenCalledTimes(1);
      expect(habitsApi.update).toHaveBeenCalledWith(
        42,
        expect.objectContaining({ revealed: true }),
      );
      expect(useHabitStore.getState().habits.map((h) => h.revealed)).toEqual([true, true]);
    });

    it('lockUntouchedHabits re-locks only habits with zero logged completions', () => {
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, revealed: true, completions: [] }),
          makeHabit({
            id: 2,
            revealed: true,
            completions: [{ id: 'c1', timestamp: new Date(), completed_units: 1 }],
          }),
        ],
      });

      habitManager.lockUntouchedHabits();

      const habits = useHabitStore.getState().habits;
      expect(habits[0]!.revealed).toBe(false);
      expect(habits[1]!.revealed).toBe(true);
    });

    it('lockUntouchedHabits leaves a zero-completion habit locked even with a past start_date', () => {
      // The old ``lockUnstartedHabits`` kept a past-start_date habit revealed;
      // the new re-lock affordance keys ONLY off completions, so a
      // never-touched habit re-locks regardless of its calendar date.
      useHabitStore.setState({
        habits: [
          makeHabit({
            id: 1,
            revealed: true,
            start_date: new Date(Date.now() - 1000 * 60 * 60 * 24),
            completions: [],
          }),
        ],
      });

      habitManager.lockUntouchedHabits();

      expect(useHabitStore.getState().habits[0]!.revealed).toBe(false);
    });

    it('unlockHabit reveals a single habit by id and PUTs it to the API', () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, revealed: false }), makeHabit({ id: 2, revealed: false })],
      });

      habitManager.unlockHabit(1);

      const habits = useHabitStore.getState().habits;
      expect(habits[0]!.revealed).toBe(true);
      expect(habits[1]!.revealed).toBe(false);
      expect(habitsApi.update).toHaveBeenCalledWith(1, expect.objectContaining({ revealed: true }));
    });

    it('unlockHabit rolls the store back when the API rejects', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, revealed: false })] });
      (habitsApi.update as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      habitManager.unlockHabit(1);
      await Promise.resolve();
      await Promise.resolve();

      expect(useHabitStore.getState().habits[0]!.revealed).toBe(false);
    });
  });

  describe('setEmojiForHabit', () => {
    it('updates the icon of the habit at the given index and syncs to the API', () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, icon: 'A' }), makeHabit({ id: 2, icon: 'B' })],
      });

      habitManager.setEmojiForHabit(1, '\u{2728}');

      expect(useHabitStore.getState().habits[1]!.icon).toBe('\u{2728}');
      expect(useHabitStore.getState().habits[0]!.icon).toBe('A');
      expect(habitsApi.update).toHaveBeenCalledWith(
        2,
        expect.objectContaining({ icon: '\u{2728}' }),
      );
    });

    it('does nothing when the index is out of range', () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, icon: 'A' })] });

      habitManager.setEmojiForHabit(7, '\u{2728}');

      expect(useHabitStore.getState().habits[0]!.icon).toBe('A');
      expect(habitsApi.update).not.toHaveBeenCalled();
    });

    it('rolls the icon back IN MEMORY AND ON DISK when the API rejects the PUT', async () => {
      // Invariant: an emoji edit is optimistic. The optimistic write
      // lands in BOTH the in-memory store and AsyncStorage (so a hot
      // reload reflects it). When the server rejects, the rollback
      // must restore BOTH surfaces — without the on-disk rollback, a
      // cold relaunch rehydrates the failed write and silently
      // diverges from the server. That's the same cold-rehydrate
      // failure mode this PR's emoji/order fixes set out to close.
      useHabitStore.setState({ habits: [makeHabit({ id: 1, icon: 'A' })] });
      (habitsApi.update as jest.Mock).mockImplementationOnce(
        () => Promise.reject(new Error('boom')) as never,
      );

      habitManager.setEmojiForHabit(0, '\u{2728}');
      // Optimistic write hits both the store and the disk snapshot.
      expect(useHabitStore.getState().habits[0]!.icon).toBe('\u{2728}');
      expect(saveHabits).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 1, icon: '\u{2728}' })]),
      );

      // Let the rejected catch handler run.
      await new Promise((resolve) => setImmediate(resolve));

      // In-memory rollback.
      expect(useHabitStore.getState().habits[0]!.icon).toBe('A');
      expect(habitsApi.update).toHaveBeenCalledTimes(1);
      // AND the on-disk snapshot rolls back to the original icon, so
      // a cold relaunch sees the same state the user does.
      expect(saveHabits).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 1, icon: 'A' })]),
      );
    });
  });

  describe('onboardingSave error handling', () => {
    it('logs and continues when a single habit fails to sync during onboarding', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      (habitsApi.create as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);
      const newHabits: OnboardingHabit[] = [
        {
          id: 'a',
          name: 'Meditate',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date('2025-01-01'),
        },
      ];

      await habitManager.onboardingSave(newHabits, jest.fn());

      expect(errorSpy).toHaveBeenCalledWith('habit_save_failed');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('Meditate');
      expect(useHabitStore.getState().habits).toHaveLength(1);
      errorSpy.mockRestore();
    });
  });

  describe('updateGoalUnits edge cases', () => {
    it('does nothing when the matched habit has no goals to read a reference from', () => {
      const emptyHabit = { ...makeHabit({ id: 5 }), goals: [] };
      useHabitStore.setState({ habits: [emptyHabit] });

      habitManager.updateGoalUnits(5, { target_unit: 'hours' });

      expect(useHabitStore.getState().habits[0]!.goals).toEqual([]);
      expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
      expect(saveHabits).not.toHaveBeenCalled();
    });
  });

  describe('saveHabitOrder with no server ids', () => {
    it('stamps sort_order and persists locally without calling the API when no habit has an id', () => {
      const local1 = { ...makeHabit({ id: 1 }), id: undefined } as unknown as Habit;
      const local2 = { ...makeHabit({ id: 2 }), id: undefined } as unknown as Habit;
      useHabitStore.setState({ habits: [local1, local2] });

      habitManager.saveHabitOrder([local2, local1]);

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.sort_order)).toEqual([0, 1]);
      expect(saveHabits).toHaveBeenCalled();
      expect(habitsApi.update).not.toHaveBeenCalled();
    });
  });

  describe('commitLogUnitContext with a synthetic (id-less) current goal', () => {
    it('rejects and skips the API call when the current goal has no server id', async () => {
      const habit = makeHabit();
      habit.goals = habit.goals.map((g) => (g.tier === 'low' ? { ...g, id: undefined } : g));
      useHabitStore.setState({ habits: [habit] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      await expect(habitManager.commitLogUnitContext(ctx)).rejects.toThrow();

      expect(goalCompletionsApi.create).not.toHaveBeenCalled();
    });
  });

  describe('buildLogUnitToast tier-specific milestone copy', () => {
    it('returns the Clear Goal milestone toast when the log crosses the clear threshold', () => {
      useHabitStore.setState({
        habits: [
          makeHabit({
            completions: [{ id: 'pre', timestamp: new Date(), completed_units: 1 }],
          }),
        ],
      });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx);

      expect(toast.message).toMatch(/Clear Goal met/i);
    });

    it('returns the Stretch Goal milestone toast when the log crosses the stretch threshold', () => {
      useHabitStore.setState({
        habits: [
          makeHabit({
            completions: [{ id: 'pre', timestamp: new Date(), completed_units: 2 }],
          }),
        ],
      });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx);

      expect(toast.message).toMatch(/Stretch Goal achieved/i);
    });

    it('celebrates a weekly tier when the log completes it across the week, not only today', () => {
      // Wednesday; one session already logged on Monday of the same ISO week.
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-03-11T12:00:00Z'));
      try {
        const weeklyHabit = makeHabit({
          completions: [
            {
              id: 'monday',
              timestamp: new Date('2026-03-09T12:00:00Z'),
              local_day: '2026-03-09',
              completed_units: 1,
            },
          ],
        });
        weeklyHabit.goals = weeklyHabit.goals.map((g) => ({ ...g, frequency_unit: 'per_week' }));
        useHabitStore.setState({ habits: [weeklyHabit] });
        const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

        const toast = habitManager.buildLogUnitToast(ctx);

        // Monday + today = 2 of the clear tier's 2 this week.
        expect(toast.message).toMatch(/Clear Goal met/i);
      } finally {
        jest.useRealTimers();
      }
    });

    it('celebrates a monthly tier when the log completes it across the month', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-03-20T12:00:00Z'));
      try {
        const monthlyHabit = makeHabit({
          completions: [
            {
              id: 'early-march',
              timestamp: new Date('2026-03-02T12:00:00Z'),
              local_day: '2026-03-02',
              completed_units: 1,
            },
            {
              id: 'last-month',
              timestamp: new Date('2026-02-27T12:00:00Z'),
              local_day: '2026-02-27',
              completed_units: 5,
            },
          ],
        });
        monthlyHabit.goals = monthlyHabit.goals.map((g) => ({ ...g, frequency_unit: 'per_month' }));
        useHabitStore.setState({ habits: [monthlyHabit] });
        const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

        const toast = habitManager.buildLogUnitToast(ctx);

        // 2 March sessions meet the clear tier; February's 5 do not count.
        expect(toast.message).toMatch(/Clear Goal met/i);
      } finally {
        jest.useRealTimers();
      }
    });

    it('falls back to the confirmation toast for a subtractive goal even when a threshold is crossed', () => {
      const subtractiveHabit = makeHabit();
      subtractiveHabit.goals = subtractiveHabit.goals.map((g) => ({ ...g, is_additive: false }));
      useHabitStore.setState({ habits: [subtractiveHabit] });
      const ctx = habitManager.prepareLogUnit(1, 1, 'UTC')!;

      const toast = habitManager.buildLogUnitToast(ctx);

      expect(toast.message).toMatch(/logged/i);
    });
  });

  describe('toApiPayload defensive start_date handling', () => {
    it('stringifies a non-Date start_date instead of crashing (defensive cast)', () => {
      const habit = { ...makeHabit(), start_date: '2025-06-01' } as unknown as Habit;
      useHabitStore.setState({ habits: [habit] });

      habitManager.updateHabit(habit);

      expect(habitsApi.update).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ start_date: '2025-06-01' }),
      );
    });
  });

  describe('replayPendingCheckIns with an explicit completed_on already queued', () => {
    it('forwards the explicit completed_on instead of re-deriving it from the timestamp', async () => {
      (loadHabits as jest.Mock).mockResolvedValueOnce([] as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce([
        {
          goal_id: 1,
          did_complete: true,
          timestamp: '2025-04-05T00:00:00Z',
          completed_on: '2025-03-01',
          completed_units: 4,
          operation_id: 'queued-operation-1',
        },
      ] as never);

      await habitManager.loadHabits('UTC');

      expect(goalCompletionsApi.create).toHaveBeenCalledWith(
        {
          goal_id: 1,
          did_complete: true,
          completed_on: '2025-03-01',
          completed_units: 4,
        },
        { idempotencyKey: 'log-unit:queued-operation-1' },
      );
    });
  });

  describe('syncProgramAnchorFromHabits idempotency', () => {
    it('does not re-set the program anchor when it already matches the earliest habit start date', async () => {
      const anchor = new Date('2026-01-01T00:00:00Z');
      useProgramStore.getState().hydrateProgramStartDate(anchor);
      // Spied on the action the sync actually reaches for, not on the store's
      // ``setState``: the store closes over its own setter at creation, so a
      // spy installed on the store object is never the function an action calls.
      const setAnchorSpy = jest.spyOn(useProgramStore.getState(), 'setProgramStartDate');
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 1,
          name: 'Survive',
          icon: '\u{1F9D8}',
          start_date: '2026-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [],
        },
      ] as never);

      await habitManager.loadHabits();

      expect(setAnchorSpy).not.toHaveBeenCalled();
      setAnchorSpy.mockRestore();
    });
  });

  describe('program anchor ignores carryover habits', () => {
    // A carryover habit is one the user brought along from before the program:
    // it is dated when they actually started it, so it records their own
    // history rather than the program's beginning. The universal anchor drives
    // Map, Practice, Course and Journal, so letting the oldest brought-along
    // row win drags every one of those screens backwards.
    const BEIGE = '2026-06-01';
    const BEFORE_BEIGE = '2026-01-15';
    const AFTER_BEIGE = '2026-09-01';
    // One stage later: where a reorder pass used to push the first program
    // habit when a carryover row took the picked date ahead of it.
    const SHIFTED_ONE_STAGE = '2026-06-22';

    /** A raw API row in the shape ``mapApiHabits`` consumes. */
    const apiRow = (id: number, name: string, startDate: string, carryover?: boolean) => ({
      id,
      name,
      icon: '\u{1F9D8}',
      start_date: startDate,
      energy_cost: 1,
      energy_return: 2,
      stage: 'Beige',
      streak: 0,
      milestone_notifications: false,
      goals: [],
      ...(carryover === undefined ? {} : { is_carryover: carryover }),
    });

    /** A cached row in the shape ``loadCachedHabits`` hands back. */
    const cachedRow = (id: number, startDate: string, carryover?: boolean): Habit =>
      makeHabit({
        id,
        start_date: new Date(startDate),
        ...(carryover === undefined ? {} : { is_carryover: carryover }),
      });

    const expectAnchorOn = (isoDate: string): void => {
      const anchor = useProgramStore.getState().programStartDate;
      const expected = new Date(isoDate);
      expect(anchor).not.toBeNull();
      expect(anchor!.getFullYear()).toBe(expected.getUTCFullYear());
      expect(anchor!.getMonth()).toBe(expected.getUTCMonth());
      expect(anchor!.getDate()).toBe(expected.getUTCDate());
    };

    const loadFromApi = async (rows: ReturnType<typeof apiRow>[]): Promise<void> => {
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce(rows as never);
      await habitManager.loadHabits();
    };

    it('keeps the anchor on a future Beige date when a carryover habit dated earlier loads', async () => {
      // The reachable bug: the picker's minimum is today, so a user who chose a
      // future Beige date and then brought a habit along today gets a row dated
      // before the anchor, and the next load re-anchors the whole program to it.
      useProgramStore.getState().hydrateProgramStartDate(new Date(BEIGE));

      await loadFromApi([
        apiRow(1, 'Survive', BEIGE),
        apiRow(2, 'Morning pages', BEFORE_BEIGE, true),
      ]);

      expectAnchorOn(BEIGE);
    });

    it('derives the anchor from the earliest program habit, not an earlier carryover habit', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);

      await loadFromApi([
        apiRow(1, 'Survive', BEIGE),
        apiRow(2, 'Morning pages', BEFORE_BEIGE, true),
      ]);

      expectAnchorOn(BEIGE);
    });

    it('finds no anchor at all in a store of nothing but carryover habits', async () => {
      // Absent anchor, so the self-heal is free to write: what stops it is the
      // exclusion emptying the set it derives from. A brought-along habit is
      // not a program date, so there is no program date here to find.
      useProgramStore.getState().hydrateProgramStartDate(null);

      await loadFromApi([
        apiRow(1, 'Morning pages', BEFORE_BEIGE, true),
        apiRow(2, 'Evening walk', BEFORE_BEIGE, true),
      ]);

      expect(useProgramStore.getState().programStartDate).toBeNull();
    });

    it('does not overwrite the date the user picked when the rows disagree with it', async () => {
      // The reorder-restamp aftermath, and the reason a derived anchor may not
      // outrank an explicit one. Rows already written by an older reorder pass
      // put the picked date on a carryover row and pushed the first program
      // habit a stage later. Excluding the carryover row leaves the derivation
      // reading one stage late -- so it must not be allowed to overwrite the
      // pick that is already stored.
      useProgramStore.getState().hydrateProgramStartDate(new Date(BEIGE));

      await loadFromApi([
        apiRow(1, 'Morning pages', BEIGE, true),
        apiRow(2, 'Survive', SHIFTED_ONE_STAGE),
      ]);

      expectAnchorOn(BEIGE);
    });

    it('ignores a cached carryover habit when the habits fetch fails', async () => {
      // The offline entry point: the anchor is re-derived from whatever the
      // store holds, and on a failed fetch that is the on-disk cache, which
      // carries the carryover flag through untouched.
      useProgramStore.getState().hydrateProgramStartDate(null);
      (loadHabits as jest.Mock).mockResolvedValueOnce([
        cachedRow(1, BEIGE),
        cachedRow(2, BEFORE_BEIGE, true),
      ] as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

      await habitManager.loadHabits();

      expectAnchorOn(BEIGE);
    });

    it('does not re-set the anchor when the only older habits are carryover habits', async () => {
      // Spied on the action the sync actually reaches for, not on the store's
      // ``setState``: the store closes over its own setter at creation, so a
      // spy installed on the store object is never the function an action calls.
      useProgramStore.getState().hydrateProgramStartDate(new Date(BEIGE));
      const setAnchorSpy = jest.spyOn(useProgramStore.getState(), 'setProgramStartDate');

      await loadFromApi([
        apiRow(1, 'Survive', BEIGE),
        apiRow(2, 'Morning pages', BEFORE_BEIGE, true),
      ]);

      expect(setAnchorSpy).not.toHaveBeenCalled();
      setAnchorSpy.mockRestore();
    });

    it('keeps a re-scaffolded Beige date through the reload that follows onboardingSave', async () => {
      useProgramStore.getState().hydrateProgramStartDate(new Date('2020-01-01'));
      const newHabits: OnboardingHabit[] = [
        {
          id: 'a',
          name: 'Survive',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date(BEIGE),
        },
      ];
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        apiRow(1, 'Survive', BEIGE),
        apiRow(2, 'Morning pages', BEFORE_BEIGE, true),
      ] as never);

      await habitManager.onboardingSave(newHabits);

      expectAnchorOn(BEIGE);
    });

    // Characterisation only: this passes without the exclusion, because a min
    // over both rows already returns the program one. It pins the ordering so a
    // later filter cannot start preferring the carryover row.
    it('is unperturbed by a carryover habit dated after the program habit', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);

      await loadFromApi([
        apiRow(1, 'Survive', BEIGE),
        apiRow(2, 'Morning pages', AFTER_BEIGE, true),
      ]);

      expectAnchorOn(BEIGE);
    });

    // Characterisation only. The inbound mapper passes the flag through with no
    // default, so every row written before carryover existed arrives with it
    // absent. Absent must keep anchoring, or the majority of real rows would
    // silently fall outside the anchor.
    it('still anchors to a habit whose carryover flag is absent rather than false', async () => {
      useProgramStore.getState().hydrateProgramStartDate(null);

      await loadFromApi([apiRow(1, 'Survive', BEIGE)]);

      expect(useHabitStore.getState().habits[0]!.is_carryover).toBeUndefined();
      expectAnchorOn(BEIGE);
    });

    // Characterisation only: pins the call shape the re-scaffold rewrite will
    // inherit. A chosen date wins even over an anchor that is already set --
    // there is no monotonic or already-set guard, and adding one would break
    // re-scaffolding to an earlier date.
    it('anchors onboardingSave to the chosen Beige date even when an anchor already exists', async () => {
      useProgramStore.getState().hydrateProgramStartDate(new Date('2020-01-01'));
      const newHabits: OnboardingHabit[] = [
        {
          id: 'b',
          name: 'Belong',
          icon: '\u{1F49C}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Purple',
          start_date: new Date('2026-06-22'),
        },
        {
          id: 'a',
          name: 'Survive',
          icon: '\u{1F9D8}',
          energy_cost: 1,
          energy_return: 3,
          stage: 'Beige',
          start_date: new Date(BEIGE),
        },
      ];

      await habitManager.onboardingSave(newHabits);

      expectAnchorOn(BEIGE);
    });
  });

  describe('demo-seed tiles never persist and never recover', () => {
    // The demo seed is an in-memory placeholder for a user with no server
    // habits. Once it reaches the AsyncStorage cache, the next launch reads it
    // back as real data and stuck-user recovery POSTs it, minting fabricated
    // server habits. It must never be written, and never be recovered.
    const seedDemoTiles = async (): Promise<void> => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockHabitDemoMode = true;
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);
      await habitManager.loadHabits();
      errorSpy.mockRestore();
    };

    /** Server row shape returned by the post-recovery re-fetch. */
    const serverHabit = (id: number, name: string) => ({
      id,
      name,
      icon: '\u{1F9D8}',
      start_date: '2025-01-01',
      energy_cost: 1,
      energy_return: 2,
      stage: 'Beige',
      streak: 0,
      milestone_notifications: false,
      goals: [
        freshServerGoal(991, 'Low', 'low', 1),
        freshServerGoal(992, 'Clear', 'clear', 2),
        freshServerGoal(993, 'Stretch', 'stretch', 3),
      ],
    });

    it('updateGoal on a demo tile writes no demo tile to the cache', async () => {
      await seedDemoTiles();
      const tile = useHabitStore.getState().habits[0]!;

      habitManager.updateGoal(tile.id, { ...tile.goals[0]!, target: 42 });

      expect(lastPersisted()).toEqual([]);
      // The write itself still happens: it heals a cache poisoned before the guard.
      expect(saveHabits).toHaveBeenCalledWith([]);
    });

    it('updateHabit on a demo tile writes no demo tile to the cache', async () => {
      await seedDemoTiles();
      const tile = useHabitStore.getState().habits[0]!;

      habitManager.updateHabit({ ...tile, name: 'Renamed' });
      // The notification reschedule persists asynchronously.
      await new Promise((resolve) => setImmediate(resolve));

      expect(lastPersisted()).toEqual([]);
      expect(saveHabits).toHaveBeenCalledWith([]);
    });

    it('the logUnit pipeline on a demo tile writes no demo tile to the cache', async () => {
      await seedDemoTiles();
      const tile = useHabitStore.getState().habits[0]!;

      const ctx = habitManager.prepareLogUnit(tile.id, 1, 'UTC')!;
      habitManager.applyLogUnitContext(ctx);

      expect(lastPersisted()).toEqual([]);
      expect(saveHabits).toHaveBeenCalledWith([]);
    });

    it('a mixed store persists the real habit and drops the demo tiles', () => {
      useHabitStore.setState({
        habits: [...CACHED_DEMO_TILES, makeHabit({ id: 42, name: 'Real' })],
      });
      const real = useHabitStore.getState().habits.find((h) => h.id === 42)!;

      habitManager.updateGoal(real.id, { ...real.goals[0]!, target: 30 });

      expect(lastPersisted().map((h) => h.name)).toEqual(['Real']);
    });

    it('does not recover demo tiles restored from an already-poisoned cache', async () => {
      // Caches written before this guard existed still hold demo tiles.
      (loadHabits as jest.Mock).mockResolvedValueOnce(CACHED_DEMO_TILES as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();

      expect(habitsApi.create).not.toHaveBeenCalled();
      expect(goalsApi.update).not.toHaveBeenCalled();
    });

    it('still recovers a genuinely stuck real habit cached beside demo tiles', async () => {
      const cachedReal = makeHabit({ id: 1, name: 'Real' });
      (loadHabits as jest.Mock).mockResolvedValueOnce([cachedReal, ...CACHED_DEMO_TILES] as never);
      (habitsApi.listAll as jest.Mock)
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([serverHabit(99, 'Real')] as never);

      await habitManager.loadHabits();

      expect(habitsApi.create).toHaveBeenCalledTimes(1);
      expect(habitsApi.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Real' }));
    });

    it('a demo tile touched before a relaunch never becomes a server habit', async () => {
      await seedDemoTiles();
      const tile = useHabitStore.getState().habits[0]!;
      habitManager.updateGoal(tile.id, { ...tile.goals[0]!, target: 42 });
      const written = lastPersisted();

      // The relaunch: a cold store rehydrating from exactly what was written.
      resetStore();
      (loadHabits as jest.Mock).mockResolvedValueOnce(written as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);

      await habitManager.loadHabits();

      expect(habitsApi.create).not.toHaveBeenCalled();
      expect(useHabitStore.getState().habits).toEqual([]);
    });
  });
  describe('non-server ids never reach the wire', () => {
    // Four id families share the store: demo placeholders (positive, demo-marked),
    // pre-sync added habits (negative), onboarding scaffold rows (positive, in the
    // server's own range), and genuinely server-backed rows.
    const DEMO_TILE_ID = 3;
    const NEW_ICON = '\u{1F525}';

    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    const demoTile = (overrides: Partial<Habit> = {}): Habit =>
      makeDemoHabit({ id: DEMO_TILE_ID, name: 'Sample', ...overrides });

    describe('deleteHabit', () => {
      it('removes a demo tile locally and cancels its reminders without a DELETE', () => {
        useHabitStore.setState({ habits: [demoTile()] });

        habitManager.deleteHabit(DEMO_TILE_ID);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits).toEqual([]);
        expect(cancelForHabit).toHaveBeenCalledWith(DEMO_TILE_ID);
      });

      it('removes a pre-sync added habit locally without a DELETE', () => {
        useHabitStore.setState({ habits: [makeSyntheticHabit()] });

        habitManager.deleteHabit(SYNTHETIC_HABIT_ID);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits).toEqual([]);
        expect(cancelForHabit).toHaveBeenCalledWith(SYNTHETIC_HABIT_ID);
      });

      it('removes a habit whose id is zero without a DELETE', () => {
        useHabitStore.setState({ habits: [makeHabit({ id: 0 })] });

        habitManager.deleteHabit(0);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits).toEqual([]);
        expect(cancelForHabit).toHaveBeenCalledWith(0);
      });

      it('DELETEs only the server-backed row when a demo tile sits beside it', () => {
        useHabitStore.setState({ habits: [demoTile(), makeServerHabit()] });

        habitManager.deleteHabit(SERVER_HABIT_ID);

        expect(habitsApi.delete).toHaveBeenCalledTimes(1);
        expect(habitsApi.delete).toHaveBeenCalledWith(SERVER_HABIT_ID);
        expect(useHabitStore.getState().habits.map((h) => h.id)).toEqual([DEMO_TILE_ID]);
      });

      it('cannot delete a real row through a demo tile seeded by an unreachable server', async () => {
        mockHabitDemoMode = true;
        (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
        (habitsApi.listAll as jest.Mock).mockRejectedValueOnce(new Error('offline') as never);

        await habitManager.loadHabits();

        const seeded = useHabitStore.getState().habits;
        expect(seeded).toHaveLength(10);
        expect(seeded.filter((h) => h.isDemoSeed === true)).toHaveLength(10);

        habitManager.deleteHabit(seeded[0]!.id);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits).toHaveLength(9);
      });
    });

    describe('updateHabit', () => {
      it('renames a demo tile locally without PUTting its fabricated id', async () => {
        const tile = demoTile();
        useHabitStore.setState({ habits: [tile] });

        habitManager.updateHabit({ ...tile, name: 'Renamed' });
        await settle();

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.name).toBe('Renamed');
      });

      it('renames a pre-sync added habit locally without PUTting its negative id', async () => {
        const synthetic = makeSyntheticHabit();
        useHabitStore.setState({ habits: [synthetic] });

        habitManager.updateHabit({ ...synthetic, name: 'Renamed' });
        await settle();

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.name).toBe('Renamed');
      });

      it('PUTs only the server-backed row when a demo tile sits beside it', async () => {
        const real = makeServerHabit();
        useHabitStore.setState({ habits: [demoTile(), real] });

        habitManager.updateHabit({ ...real, name: 'Renamed' });
        await settle();

        expect(habitsApi.update).toHaveBeenCalledTimes(1);
        expect(habitsApi.update).toHaveBeenCalledWith(
          SERVER_HABIT_ID,
          expect.objectContaining({ name: 'Renamed' }),
        );
      });
    });

    describe('setEmojiForHabit', () => {
      it('changes a demo tile icon locally without PUTting its fabricated id', () => {
        useHabitStore.setState({ habits: [demoTile()] });

        habitManager.setEmojiForHabit(0, NEW_ICON);

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.icon).toBe(NEW_ICON);
      });

      it('changes a pre-sync added habit icon locally without PUTting its negative id', () => {
        useHabitStore.setState({ habits: [makeSyntheticHabit()] });

        habitManager.setEmojiForHabit(0, NEW_ICON);

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.icon).toBe(NEW_ICON);
      });

      it('PUTs the new icon only for the server-backed row at that index', () => {
        useHabitStore.setState({ habits: [demoTile(), makeServerHabit()] });

        habitManager.setEmojiForHabit(1, NEW_ICON);

        expect(habitsApi.update).toHaveBeenCalledTimes(1);
        expect(habitsApi.update).toHaveBeenCalledWith(
          SERVER_HABIT_ID,
          expect.objectContaining({ icon: NEW_ICON }),
        );
      });
    });

    describe('updateGoalUnits', () => {
      const MINUTES = ['minutes', 'minutes', 'minutes'];

      it('applies new units to a demo tile locally without a batch PUT', () => {
        useHabitStore.setState({ habits: [demoTile()] });

        habitManager.updateGoalUnits(DEMO_TILE_ID, { target_unit: 'minutes' });

        expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals.map((g) => g.target_unit)).toEqual(
          MINUTES,
        );
      });

      it('applies new units to a pre-sync added habit locally without a batch PUT', () => {
        useHabitStore.setState({ habits: [makeSyntheticHabit()] });

        habitManager.updateGoalUnits(SYNTHETIC_HABIT_ID, { target_unit: 'minutes' });

        expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals.map((g) => g.target_unit)).toEqual(
          MINUTES,
        );
      });

      it('refuses a server-backed habit whose tier goals still carry negative ids', () => {
        const straggler = makeServerHabit({
          goals: makeHabit().goals.map((g, i) => ({ ...g, id: SYNTHETIC_HABIT_ID - i - 1 })),
        });
        useHabitStore.setState({ habits: [straggler] });

        habitManager.updateGoalUnits(SERVER_HABIT_ID, { target_unit: 'minutes' });

        expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals.map((g) => g.target_unit)).toEqual(
          MINUTES,
        );
      });

      it('PUTs the batch only for the server-backed row', () => {
        useHabitStore.setState({ habits: [demoTile(), makeServerHabit()] });

        habitManager.updateGoalUnits(SERVER_HABIT_ID, { target_unit: 'minutes' });

        expect(habitsApi.updateGoalUnits).toHaveBeenCalledTimes(1);
        expect(habitsApi.updateGoalUnits).toHaveBeenCalledWith(
          SERVER_HABIT_ID,
          expect.objectContaining({ target_unit: 'minutes' }),
        );
      });
    });

    describe('updateGoal', () => {
      const NEW_TARGET = 42;

      it('edits a demo tile goal locally without PUTting the goal', () => {
        const tile = demoTile();
        useHabitStore.setState({ habits: [tile] });

        habitManager.updateGoal(DEMO_TILE_ID, { ...tile.goals[0]!, target: NEW_TARGET });

        expect(goalsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals[0]!.target).toBe(NEW_TARGET);
      });

      it('edits a pre-sync added habit goal locally without PUTting the goal', () => {
        const synthetic = makeSyntheticHabit();
        useHabitStore.setState({ habits: [synthetic] });

        habitManager.updateGoal(SYNTHETIC_HABIT_ID, { ...synthetic.goals[0]!, target: NEW_TARGET });

        expect(goalsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals[0]!.target).toBe(NEW_TARGET);
      });

      it('PUTs the goal only when its parent habit is server-backed', () => {
        const real = makeServerHabit();
        useHabitStore.setState({ habits: [demoTile(), real] });

        habitManager.updateGoal(SERVER_HABIT_ID, { ...real.goals[0]!, target: NEW_TARGET });

        expect(goalsApi.update).toHaveBeenCalledTimes(1);
        expect(goalsApi.update).toHaveBeenCalledWith(
          SERVER_GOAL_IDS[0],
          expect.objectContaining({ target: NEW_TARGET }),
        );
      });
    });

    describe('commitLogUnitContext', () => {
      it('keeps a demo tile log local and posts no goal completion', async () => {
        useHabitStore.setState({ habits: [demoTile()] });
        const ctx = habitManager.prepareLogUnit(DEMO_TILE_ID, 1, 'UTC')!;
        habitManager.applyLogUnitContext(ctx);

        const result = await habitManager.commitLogUnitContext(ctx);

        expect(goalCompletionsApi.create).not.toHaveBeenCalled();
        expect(result).toBeNull();
        expect(useHabitStore.getState().habits[0]!.completions).toHaveLength(1);
      });

      it('rejects a pre-sync added habit log instead of posting its synthetic goal id', async () => {
        // The marker now drives the stale-scaffold resync the 404 used to.
        useHabitStore.setState({ habits: [makeSyntheticHabit()] });
        const ctx = habitManager.prepareLogUnit(SYNTHETIC_HABIT_ID, 1, 'UTC')!;
        habitManager.applyLogUnitContext(ctx);

        await expect(habitManager.commitLogUnitContext(ctx)).rejects.toThrow();

        expect(goalCompletionsApi.create).not.toHaveBeenCalled();
        expect(postedGoalIds()).toEqual([]);
      });

      it('posts the server goal id when a demo tile sits beside the real row', async () => {
        useHabitStore.setState({ habits: [demoTile(), makeServerHabit()] });
        const ctx = habitManager.prepareLogUnit(SERVER_HABIT_ID, 1, 'UTC')!;
        habitManager.applyLogUnitContext(ctx);

        await habitManager.commitLogUnitContext(ctx);

        expect(postedGoalIds()).toEqual([SERVER_GOAL_IDS[0]]);
      });

      it('posts the server goal id when a scaffold row sits beside the real row', async () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit(), makeServerHabit()] });
        const ctx = habitManager.prepareLogUnit(SERVER_HABIT_ID, 1, 'UTC')!;
        habitManager.applyLogUnitContext(ctx);

        await habitManager.commitLogUnitContext(ctx);

        expect(postedGoalIds()).toEqual([SERVER_GOAL_IDS[0]]);
      });
    });

    describe('syncRevealState', () => {
      it('unlocks a pre-sync added habit locally without PUTting its negative id', () => {
        useHabitStore.setState({ habits: [makeSyntheticHabit({ revealed: false })] });

        habitManager.revealAllHabits();

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.revealed).toBe(true);
      });

      it('still PUTs every row when the whole store is server-backed', () => {
        useHabitStore.setState({
          habits: [42, 43, 44].map((id) => makeServerHabit({ id, revealed: false })),
        });

        habitManager.revealAllHabits();

        expect(habitsApi.update).toHaveBeenCalledTimes(3);
        expect(useHabitStore.getState().habits.map((h) => h.revealed)).toEqual([true, true, true]);
      });
    });

    describe('saveHabitOrder', () => {
      it('reorders pre-sync added habits locally without PUTting their negative ids', () => {
        const first = makeSyntheticHabit({ name: 'First' });
        const second = makeSyntheticHabit({ id: SYNTHETIC_HABIT_ID - 100, name: 'Second' });
        useHabitStore.setState({ habits: [first, second] });

        habitManager.saveHabitOrder([second, first]);

        expect(habitsApi.update).not.toHaveBeenCalled();
        const stored = useHabitStore.getState().habits;
        expect(stored.map((h) => h.name)).toEqual(['Second', 'First']);
        expect(stored.map((h) => h.sort_order)).toEqual([0, 1]);
      });

      it('still PUTs every row of a reorder when the whole store is server-backed', () => {
        const rows = [42, 43, 44].map((id) => makeServerHabit({ id, name: `Real ${id}` }));
        useHabitStore.setState({ habits: rows });

        habitManager.saveHabitOrder([rows[2]!, rows[0]!, rows[1]!]);

        expect(habitsApi.update).toHaveBeenCalledTimes(3);
        expect(useHabitStore.getState().habits.map((h) => h.id)).toEqual([44, 42, 43]);
      });
    });

    describe('an onboarding scaffold row whose positive ids this device minted', () => {
      const MINUTES_UNIT = 'minutes';
      const ALL_MINUTES = [MINUTES_UNIT, MINUTES_UNIT, MINUTES_UNIT];
      const NEW_TARGET = 42;

      it("deletes locally and cancels its reminders without DELETEing the caller's real row", () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit()] });

        habitManager.deleteHabit(SCAFFOLD_HABIT_ID);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits).toEqual([]);
        expect(cancelForHabit).toHaveBeenCalledWith(SCAFFOLD_HABIT_ID);
      });

      it('DELETEs the server-backed sibling but never the scaffold row', () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit(), makeServerHabit()] });

        habitManager.deleteHabit(SCAFFOLD_HABIT_ID);

        expect(habitsApi.delete).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits.map((h) => h.id)).toEqual([SERVER_HABIT_ID]);

        habitManager.deleteHabit(SERVER_HABIT_ID);

        expect(habitsApi.delete).toHaveBeenCalledTimes(1);
        expect(habitsApi.delete).toHaveBeenCalledWith(SERVER_HABIT_ID);
      });

      it('renames locally without PUTting its device-minted id', async () => {
        const scaffold = makeScaffoldHabit();
        useHabitStore.setState({ habits: [scaffold] });

        habitManager.updateHabit({ ...scaffold, name: 'Renamed' });
        await settle();

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.name).toBe('Renamed');
      });

      it('changes its icon locally without PUTting its device-minted id', () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit()] });

        habitManager.setEmojiForHabit(0, NEW_ICON);

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.icon).toBe(NEW_ICON);
      });

      it('edits a goal locally without PUTting its device-minted goal id', () => {
        const scaffold = makeScaffoldHabit();
        useHabitStore.setState({ habits: [scaffold] });

        habitManager.updateGoal(SCAFFOLD_HABIT_ID, { ...scaffold.goals[0]!, target: NEW_TARGET });

        expect(goalsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals[0]!.target).toBe(NEW_TARGET);
      });

      it('applies new units locally without a batch PUT', () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit()] });

        habitManager.updateGoalUnits(SCAFFOLD_HABIT_ID, { target_unit: MINUTES_UNIT });

        expect(habitsApi.updateGoalUnits).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.goals.map((g) => g.target_unit)).toEqual(
          ALL_MINUTES,
        );
      });

      it('unlocks locally without PUTting its device-minted id', () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit({ revealed: false })] });

        habitManager.revealAllHabits();

        expect(habitsApi.update).not.toHaveBeenCalled();
        expect(useHabitStore.getState().habits[0]!.revealed).toBe(true);
      });

      it('reorders locally without PUTting its device-minted id', () => {
        const first = makeScaffoldHabit({ name: 'First' });
        const second = makeScaffoldHabit({ id: SCAFFOLD_HABIT_ID + 1, name: 'Second' });
        useHabitStore.setState({ habits: [first, second] });

        habitManager.saveHabitOrder([second, first]);

        expect(habitsApi.update).not.toHaveBeenCalled();
        const stored = useHabitStore.getState().habits;
        expect(stored.map((h) => h.name)).toEqual(['Second', 'First']);
        expect(stored.map((h) => h.sort_order)).toEqual([0, 1]);
      });

      it("rejects a unit log instead of posting it against the caller's real goal", async () => {
        useHabitStore.setState({ habits: [makeScaffoldHabit()] });
        const ctx = habitManager.prepareLogUnit(SCAFFOLD_HABIT_ID, 1, 'UTC')!;
        habitManager.applyLogUnitContext(ctx);

        await expect(habitManager.commitLogUnitContext(ctx)).rejects.toThrow();

        expect(goalCompletionsApi.create).not.toHaveBeenCalled();
        expect(postedGoalIds()).toEqual([]);
      });

      it('reaches the on-disk cache even though a demo tile beside it does not', () => {
        useHabitStore.setState({
          habits: [
            makeScaffoldHabit({ revealed: false }),
            makeDemoHabit({ id: 5, name: 'Sample' }),
          ],
        });

        habitManager.revealAllHabits();

        expect(lastPersisted().map((h) => h.name)).toEqual(['Scaffold']);
      });
    });
  });

  describe('client-minted id provenance', () => {
    const onboardingHabit = (id: string, name: string, stage: string): OnboardingHabit => ({
      id,
      name,
      icon: '\u{1F9D8}',
      energy_cost: 1,
      energy_return: 3,
      stage,
      start_date: new Date('2025-01-01'),
    });

    it('marks every onboarding scaffold row before the trailing reload lands', async () => {
      const inFlight = habitManager.onboardingSave(
        [onboardingHabit('a', 'Meditate', 'Beige'), onboardingHabit('b', 'Journal', 'Purple')],
        jest.fn(),
      );

      const scaffolded = useHabitStore.getState().habits;
      expect(scaffolded).toHaveLength(2);
      expect(scaffolded.every((h) => h.hasClientMintedIds === true)).toBe(true);

      await inFlight;
    });

    it('marks the optimistically appended row of an add still in flight', async () => {
      useHabitStore.setState({ habits: [makeHabit({ id: 1, name: 'Existing' })] });
      let resolveCreate: (() => void) | undefined;
      (habitsApi.create as jest.Mock).mockImplementationOnce(
        () => new Promise<unknown>((r) => (resolveCreate = () => r({}))),
      );

      const inFlight = habitManager.addHabit({ name: 'Brand New', icon: '\u{1F195}' });

      const optimistic = useHabitStore.getState().habits;
      expect(optimistic).toHaveLength(2);
      expect(optimistic[1]!.hasClientMintedIds).toBe(true);

      resolveCreate?.();
      await inFlight;
    });

    it('carries no marker across a refresh that returns real server rows', async () => {
      useHabitStore.setState({ habits: [makeScaffoldHabit()] });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([
        {
          id: 99,
          name: 'Scaffold',
          icon: '\u{1F9D8}',
          start_date: '2025-01-01',
          energy_cost: 1,
          energy_return: 2,
          stage: 'Beige',
          streak: 0,
          milestone_notifications: false,
          goals: [
            freshServerGoal(991, 'Low', 'low', 1),
            freshServerGoal(992, 'Clear', 'clear', 2),
            freshServerGoal(993, 'Stretch', 'stretch', 3),
          ],
        },
      ] as never);

      await habitManager.loadHabits();

      const stored = useHabitStore.getState().habits;
      expect(stored.map((h) => h.id)).toEqual([99]);
      expect(stored.every((h) => h.hasClientMintedIds === undefined)).toBe(true);
    });
  });

  describe('replayPendingCheckIns failure classification', () => {
    const queued = (goalId: number, day: string) => ({
      goal_id: goalId,
      did_complete: true,
      timestamp: `${day}T00:00:00Z`,
    });

    type QueuedCheckIn = ReturnType<typeof queued>;

    // Nothing in this store is demo-seed, so a demo-tile-only guard cannot satisfy these.
    const replay = async (pending: QueuedCheckIn[]): Promise<void> => {
      useHabitStore.setState({ habits: [makeHabit({ id: 7, name: 'Real' })] });
      (loadHabits as jest.Mock).mockResolvedValueOnce(null as never);
      (habitsApi.listAll as jest.Mock).mockResolvedValueOnce([] as never);
      (loadPendingCheckIns as jest.Mock).mockResolvedValueOnce(pending as never);
      await habitManager.loadHabits('UTC');
    };

    beforeEach(() => {
      // ``clearMocks`` drops calls but not a leftover ``Once`` queue, so reset it here.
      (goalCompletionsApi.create as jest.Mock).mockReset();
      (goalCompletionsApi.create as jest.Mock).mockResolvedValue({} as never);
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('drops a permanently rejected entry and keeps draining the queue behind it', async () => {
      (goalCompletionsApi.create as jest.Mock)
        .mockRejectedValueOnce(new ApiError(404, 'goal_not_found') as never)
        .mockResolvedValueOnce({} as never)
        .mockResolvedValueOnce({} as never);

      await replay([queued(77, '2025-04-01'), queued(88, '2025-04-02'), queued(99, '2025-04-03')]);

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(3);
      expect(postedGoalIds()).toEqual([77, 88, 99]);
      expect(clearPendingCheckIns).toHaveBeenCalled();
      expect(replacePendingCheckIns).not.toHaveBeenCalled();
    });

    it('posts a queued entry carrying a negative goal id and quarantines its rejection', async () => {
      // No current path can enqueue this id; the drain was given no new client-side filter.
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(404, 'goal_not_found') as never,
      );

      await replay([queued(SYNTHETIC_HABIT_ID - 1, '2025-04-01')]);

      expect(postedGoalIds()).toEqual([SYNTHETIC_HABIT_ID - 1]);
      expect(recordDroppedCheckIn).toHaveBeenCalledWith(
        expect.objectContaining({ goal_id: SYNTHETIC_HABIT_ID - 1, status: 404 }),
      );
      expect(clearPendingCheckIns).toHaveBeenCalled();
    });

    it('re-queues the unposted suffix when a real ApiError is transient (BUG-FE-HABIT-205)', async () => {
      const pending = [queued(1, '2025-04-01'), queued(2, '2025-04-02'), queued(3, '2025-04-03')];
      (goalCompletionsApi.create as jest.Mock)
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new ApiError(503, 'unavailable') as never);

      await replay(pending);

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(2);
      expect(clearPendingCheckIns).not.toHaveBeenCalled();
      expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[1]!, pending[2]!]);
    });

    it('treats a 401 as transient because auth rehydrates on the next launch', async () => {
      const pending = [queued(21, '2025-04-01'), queued(22, '2025-04-02')];
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(401, 'Not authenticated') as never,
      );

      await replay(pending);

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(1);
      expect(clearPendingCheckIns).not.toHaveBeenCalled();
      expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[0]!, pending[1]!]);
    });

    it('drops an ApiValidationError even when its status alone would read as transient', async () => {
      const pending = [queued(31, '2025-04-01'), queued(32, '2025-04-02')];
      (goalCompletionsApi.create as jest.Mock)
        .mockRejectedValueOnce(new ApiValidationError('/goal_completions/', 201, []) as never)
        .mockResolvedValueOnce({} as never);

      await replay(pending);

      expect(goalCompletionsApi.create).toHaveBeenCalledTimes(2);
      expect(postedGoalIds()).toEqual([31, 32]);
      expect(clearPendingCheckIns).toHaveBeenCalled();
      expect(replacePendingCheckIns).not.toHaveBeenCalled();
    });

    it('announces the dropped check-in with its fixed code and status without a goal id', async () => {
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(422, 'unprocessable') as never,
      );

      await replay([queued(4242, '2025-04-01')]);

      const warnMock = console.warn as unknown as jest.Mock;
      expect(warnMock).toHaveBeenCalledTimes(1);
      expect(warnMock).toHaveBeenCalledWith('checkin_rejected', { status: 422 });
      expect(JSON.stringify(warnMock.mock.calls)).not.toContain('4242');
    });

    it('clears an all-permanent queue instead of wedging it forever', async () => {
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(400, 'bad_request') as never,
      );

      await replay([queued(51, '2025-04-01')]);

      expect(clearPendingCheckIns).toHaveBeenCalled();
      expect(replacePendingCheckIns).not.toHaveBeenCalled();
    });

    const requeuedSuffix = (): QueuedCheckIn[] => {
      const calls = (replacePendingCheckIns as jest.Mock).mock.calls;
      expect(calls).toHaveLength(1);
      return calls[0]![0] as QueuedCheckIn[];
    };

    it('quarantines a dropped entry with its goal id and status', async () => {
      (goalCompletionsApi.create as jest.Mock)
        .mockRejectedValueOnce(new ApiError(404, 'goal_not_found') as never)
        .mockResolvedValueOnce({} as never)
        .mockResolvedValueOnce({} as never);

      await replay([queued(77, '2025-04-01'), queued(88, '2025-04-02'), queued(99, '2025-04-03')]);

      expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
      expect(recordDroppedCheckIn).toHaveBeenCalledWith(
        expect.objectContaining({
          goal_id: 77,
          status: 404,
          did_complete: true,
          timestamp: '2025-04-01T00:00:00Z',
        }),
      );
      expect(postedGoalIds()).toEqual([77, 88, 99]);
    });

    it('does not quarantine a 503 outage and re-queues the entry instead', async () => {
      const pending = [queued(101, '2025-04-01'), queued(102, '2025-04-02')];
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(503, 'unavailable') as never,
      );

      await replay(pending);

      expect(recordDroppedCheckIn).not.toHaveBeenCalled();
      const requeued = requeuedSuffix();
      expect(requeued).toHaveLength(2);
      expect(requeued.map((c) => c.goal_id)).toEqual([101, 102]);
    });

    it('does not quarantine an expired token and re-queues the entry instead', async () => {
      const pending = [queued(111, '2025-04-01'), queued(112, '2025-04-02')];
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(401, 'Not authenticated') as never,
      );

      await replay(pending);

      expect(recordDroppedCheckIn).not.toHaveBeenCalled();
      const requeued = requeuedSuffix();
      expect(requeued).toHaveLength(2);
      expect(requeued.map((c) => c.goal_id)).toEqual([111, 112]);
    });

    it('quarantines an ApiValidationError drop with the status the response carried', async () => {
      (goalCompletionsApi.create as jest.Mock)
        .mockRejectedValueOnce(new ApiValidationError('/goal_completions/', 201, []) as never)
        .mockResolvedValueOnce({} as never);

      await replay([queued(31, '2025-04-01'), queued(32, '2025-04-02')]);

      expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
      expect(recordDroppedCheckIn).toHaveBeenCalledWith(
        expect.objectContaining({ goal_id: 31, status: 201 }),
      );
    });

    it('both announces and quarantines the same dropped check-in', async () => {
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(422, 'unprocessable') as never,
      );

      await replay([queued(4242, '2025-04-01')]);

      const warnMock = console.warn as unknown as jest.Mock;
      expect(warnMock).toHaveBeenCalledTimes(1);
      expect(warnMock).toHaveBeenCalledWith('checkin_rejected', { status: 422 });
      expect(JSON.stringify(warnMock.mock.calls)).not.toContain('4242');
      expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
      expect(recordDroppedCheckIn).toHaveBeenCalledWith(
        expect.objectContaining({ goal_id: 4242, status: 422 }),
      );
    });

    it('preserves an explicit completed_on on the quarantined entry', async () => {
      const backdated = {
        goal_id: 55,
        did_complete: true,
        timestamp: '2025-04-05T00:00:00Z',
        completed_on: '2025-03-30',
      };
      (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
        new ApiError(409, 'conflict') as never,
      );

      await replay([backdated]);

      expect(recordDroppedCheckIn).toHaveBeenCalledWith(
        expect.objectContaining({ goal_id: 55, status: 409, completed_on: '2025-03-30' }),
      );
    });

    // The quarantine is only real to the user once it reaches the store the
    // notice subscribes to, so every replay pass republishes it.
    describe('quarantine hydration', () => {
      const droppedEntry = (goalId: number) => ({
        goal_id: goalId,
        did_complete: true,
        timestamp: '2025-04-01T00:00:00Z',
        status: 404,
        dropped_at: '2025-04-02T09:00:00Z',
      });

      beforeEach(() => {
        (loadDroppedCheckIns as jest.Mock).mockReset();
        (loadDroppedCheckIns as jest.Mock).mockResolvedValue([] as never);
        droppedStore().getState().reset();
      });

      it('publishes a check-in dropped in an earlier session when the queue is now empty', async () => {
        (loadDroppedCheckIns as jest.Mock).mockResolvedValue([droppedEntry(77)] as never);

        await replay([]);

        const { entries } = droppedStore().getState();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.goal_id).toBe(77);
      });

      it('publishes a check-in dropped during this same replay pass', async () => {
        (loadDroppedCheckIns as jest.Mock).mockResolvedValue([droppedEntry(88)] as never);
        (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
          new ApiError(404, 'goal_not_found') as never,
        );

        await replay([queued(88, '2025-04-01')]);

        const { entries } = droppedStore().getState();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.goal_id).toBe(88);
      });

      it('retracts a stale notice by publishing an empty list when nothing is quarantined', async () => {
        droppedStore()
          .getState()
          .setEntries([droppedEntry(99)]);
        expect(droppedStore().getState().entries).toHaveLength(1);

        await replay([queued(12, '2025-04-01')]);

        expect(droppedStore().getState().entries).toHaveLength(0);
      });

      it('still refreshes the quarantine when a transient failure aborted the drain', async () => {
        (loadDroppedCheckIns as jest.Mock).mockResolvedValue([droppedEntry(64)] as never);
        (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(
          new ApiError(503, 'unavailable') as never,
        );
        const pending = [queued(64, '2025-04-01')];

        await replay(pending);

        expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[0]!]);
        const { entries } = droppedStore().getState();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.goal_id).toBe(64);
      });
    });

    it('re-queues only the transiently failed suffix when a drop came before it', async () => {
      const pending = [
        queued(61, '2025-04-01'),
        queued(62, '2025-04-02'),
        queued(63, '2025-04-03'),
      ];
      (goalCompletionsApi.create as jest.Mock)
        .mockRejectedValueOnce(new ApiError(404, 'goal_not_found') as never)
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new ApiError(500, 'server_error') as never);

      await replay(pending);

      expect(clearPendingCheckIns).not.toHaveBeenCalled();
      expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[2]!]);
    });

    // #2473: an unclassified status that keeps recurring must not wedge the
    // queue forever, but neither an offline spell nor an outage may ever count
    // toward giving up on a check-in the user really made.
    describe('bounded give-up on a recurring unclassified rejection (#2473)', () => {
      const NOW = Date.parse('2025-06-01T12:00:00.000Z');
      const iso = (ms: number): string => new Date(ms).toISOString();

      interface SeededState {
        identity: string;
        attempts: number;
        first_rejected_at: string;
        last_status: number;
      }

      const seedState = (
        head: QueuedCheckIn,
        attempts: number,
        ageMs: number,
        lastStatus = 500,
      ): SeededState => {
        const state = {
          identity: checkInIdentity(head),
          attempts,
          first_rejected_at: iso(NOW - ageMs),
          last_status: lastStatus,
        };
        mockReplayState = state;
        return state;
      };

      const rejectOnce = (err: unknown): void => {
        (goalCompletionsApi.create as jest.Mock).mockRejectedValueOnce(err as never);
      };

      beforeEach(() => {
        mockReplayState = null;
        jest.spyOn(Date, 'now').mockReturnValue(NOW);
      });

      it('gives up on an unclassified rejection that has recurred past the attempt cap and age floor, quarantining it and draining the queue behind it', async () => {
        const head = queued(121, '2025-04-01');
        const pending = [head, queued(122, '2025-04-02')];
        seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, MIN_POISON_AGE_MS + 1);
        rejectOnce(new ApiError(500, 'server_error'));

        await replay(pending);

        expect(postedGoalIds()).toEqual([121, 122]);
        expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
        expect(recordDroppedCheckIn).toHaveBeenCalledWith(
          expect.objectContaining({
            goal_id: 121,
            status: 500,
            reason: 'gave_up',
            dropped_at: expect.any(String),
          }),
        );
        const warnMock = console.warn as unknown as jest.Mock;
        expect(warnMock).toHaveBeenCalledWith('checkin_gave_up', { status: 500 });
        expect(JSON.stringify(warnMock.mock.calls)).not.toContain('121');
        expect(clearPendingCheckIns).toHaveBeenCalled();
        expect(replacePendingCheckIns).not.toHaveBeenCalled();
        expect(mockReplayState).toBeNull();
      });

      // The whole record, not a subset: every field the quarantine carries is
      // the user's own check-in, and a field silently lost is a report the
      // user can no longer act on.
      const signedEntry = (goalId: number) => ({
        goal_id: goalId,
        did_complete: true,
        completed_units: 2,
        operation_id: `op-${goalId}`,
        timestamp: '2025-04-01T00:00:00Z',
        completed_on: '2025-04-01',
      });

      it('quarantines a given-up signed entry with every field it was queued with', async () => {
        const head = signedEntry(131);
        seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, MIN_POISON_AGE_MS);
        rejectOnce(new ApiError(500, 'server_error'));

        await replay([head]);

        expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
        expect((recordDroppedCheckIn as jest.Mock).mock.calls[0]![0]).toStrictEqual({
          ...head,
          status: 500,
          dropped_at: expect.any(String),
          reason: 'gave_up',
        });
      });

      it('quarantines a permanently rejected signed entry with every field it was queued with', async () => {
        const head = signedEntry(132);
        rejectOnce(new ApiError(404, 'goal_not_found'));

        await replay([head]);

        expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
        expect((recordDroppedCheckIn as jest.Mock).mock.calls[0]![0]).toStrictEqual({
          ...head,
          status: 404,
          dropped_at: expect.any(String),
          reason: 'rejected',
        });
      });

      it('forgets the given-up entry even when the drain then stops behind it', async () => {
        const head = queued(125, '2025-04-01');
        const pending = [head, queued(126, '2025-04-02')];
        seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, MIN_POISON_AGE_MS);
        rejectOnce(new ApiError(500, 'server_error'));
        rejectOnce(new ApiError(503, 'unavailable'));

        await replay(pending);

        expect(recordDroppedCheckIn).toHaveBeenCalledTimes(1);
        expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[1]!]);
        // The record named a check-in that has left the queue; it leaves too.
        expect(mockReplayState).toBeNull();
      });

      it.each([
        ['a fetch TypeError', () => new TypeError('Network request failed')],
        ['a client timeout', () => new ApiTimeoutError('/goal_completions/', 1000)],
        ['an offline fast-fail', () => new ApiError(0, 'network_error')],
      ])(
        'never counts or drops on %s, however many times replay runs',
        async (_label, makeError) => {
          const head = queued(131, '2025-04-01');
          const pending = [head, queued(132, '2025-04-02')];
          const seed = seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS, MIN_POISON_AGE_MS * 2);
          const REPLAY_PASSES = 3;

          for (let pass = 0; pass < REPLAY_PASSES; pass += 1) {
            rejectOnce(makeError());
            await replay(pending);
          }

          const calls = (replacePendingCheckIns as jest.Mock).mock.calls;
          expect(calls).toHaveLength(REPLAY_PASSES);
          for (const call of calls) expect(call[0]).toEqual(pending);
          expect(recordDroppedCheckIn).not.toHaveBeenCalled();
          expect(mockReplayState).toStrictEqual(seed);
        },
      );

      it.each([401, 408, 429, 502, 503, 504])(
        'treats a %i as an availability or auth signal that never counts',
        async (status) => {
          const head = queued(141, '2025-04-01');
          const pending = [head, queued(142, '2025-04-02')];
          const seed = seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS, MIN_POISON_AGE_MS * 2);
          rejectOnce(new ApiError(status, 'unavailable'));

          await replay(pending);

          expect(replacePendingCheckIns).toHaveBeenCalledWith(pending);
          expect(recordDroppedCheckIn).not.toHaveBeenCalled();
          expect(mockReplayState).toStrictEqual(seed);
        },
      );

      it('starts counting a legacy entry with no retry record without dropping it', async () => {
        const pending = [queued(151, '2025-04-01'), queued(152, '2025-04-02')];
        rejectOnce(new ApiError(451, 'unavailable_for_legal_reasons'));

        await replay(pending);

        expect(replacePendingCheckIns).toHaveBeenCalledWith([pending[0]!, pending[1]!]);
        expect(recordDroppedCheckIn).not.toHaveBeenCalled();
        expect(mockReplayState).toEqual({
          identity: checkInIdentity(pending[0]!),
          attempts: 1,
          first_rejected_at: iso(NOW),
          last_status: 451,
        });
      });

      it('keeps a head that reached the cap but is younger than the age floor', async () => {
        const head = queued(161, '2025-04-01');
        const pending = [head, queued(162, '2025-04-02')];
        const seed = seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, MIN_POISON_AGE_MS - 1);
        rejectOnce(new ApiError(500, 'server_error'));

        await replay(pending);

        expect(postedGoalIds()).toEqual([161]);
        expect(recordDroppedCheckIn).not.toHaveBeenCalled();
        expect(replacePendingCheckIns).toHaveBeenCalledWith(pending);
        expect(mockReplayState).toEqual({
          ...seed,
          attempts: MAX_CHECK_IN_REPLAY_ATTEMPTS,
          first_rejected_at: seed.first_rejected_at,
        });
      });

      it('keeps a head that is old enough but has failed only once before', async () => {
        const head = queued(171, '2025-04-01');
        const seed = seedState(head, 1, MIN_POISON_AGE_MS * 10);
        rejectOnce(new ApiError(500, 'server_error'));

        await replay([head]);

        expect(recordDroppedCheckIn).not.toHaveBeenCalled();
        expect(replacePendingCheckIns).toHaveBeenCalledWith([head]);
        expect(mockReplayState).toEqual({ ...seed, attempts: 2 });
      });

      it('restarts the count when the record names an entry that is no longer the head', async () => {
        const head = queued(181, '2025-04-01');
        seedState(queued(180, '2025-03-01'), MAX_CHECK_IN_REPLAY_ATTEMPTS, MIN_POISON_AGE_MS * 2);
        rejectOnce(new ApiError(500, 'server_error'));

        await replay([head]);

        expect(recordDroppedCheckIn).not.toHaveBeenCalled();
        expect(replacePendingCheckIns).toHaveBeenCalledWith([head]);
        expect(mockReplayState).toEqual({
          identity: checkInIdentity(head),
          attempts: 1,
          first_rejected_at: iso(NOW),
          last_status: 500,
        });
      });

      it.each([400, 403, 404, 409, 422])(
        'still drops a permanent %i on its first failure, as a plain rejection',
        async (status) => {
          const head = queued(191, '2025-04-01');
          seedState(head, 0, 0);
          rejectOnce(new ApiError(status, 'rejected'));

          await replay([head, queued(192, '2025-04-02')]);

          expect(postedGoalIds()).toEqual([191, 192]);
          expect(recordDroppedCheckIn).toHaveBeenCalledWith(
            expect.objectContaining({ goal_id: 191, status, reason: 'rejected' }),
          );
          expect(clearPendingCheckIns).toHaveBeenCalled();
        },
      );

      it('never sends the retry bookkeeping in the replayed request body', async () => {
        const head = { ...queued(201, '2025-04-01'), completed_on: '2025-04-01' };
        seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, 0);

        await replay([head]);

        const [body] = (goalCompletionsApi.create as jest.Mock).mock.calls[0] as unknown[];
        expect(body).toStrictEqual({
          goal_id: 201,
          did_complete: true,
          completed_on: '2025-04-01',
        });
        expect(mockReplayState).toBeNull();
      });

      it('publishes a given-up check-in to the notice store', async () => {
        const head = queued(211, '2025-04-01');
        seedState(head, MAX_CHECK_IN_REPLAY_ATTEMPTS - 1, MIN_POISON_AGE_MS);
        rejectOnce(new ApiError(500, 'server_error'));
        (loadDroppedCheckIns as jest.Mock).mockResolvedValueOnce([
          {
            ...head,
            status: 500,
            dropped_at: iso(NOW),
            reason: 'gave_up',
          },
        ] as never);
        droppedStore().getState().reset();

        await replay([head]);

        const { entries } = droppedStore().getState();
        expect(entries).toHaveLength(1);
        expect(entries[0]!.goal_id).toBe(211);
      });
    });
  });
});

describe('dismissDroppedCheckIns', () => {
  const quarantined = {
    goal_id: 31,
    did_complete: true,
    timestamp: '2025-04-01T00:00:00Z',
    status: 404,
    dropped_at: '2025-04-02T09:00:00Z',
  };

  beforeEach(() => {
    (clearDroppedCheckIns as jest.Mock).mockReset();
    (clearDroppedCheckIns as jest.Mock).mockResolvedValue(undefined as never);
    droppedStore().getState().reset();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('erases the on-device quarantine and retracts the notice', async () => {
    droppedStore().getState().setEntries([quarantined]);

    await habitManager.dismissDroppedCheckIns();

    expect(clearDroppedCheckIns).toHaveBeenCalledTimes(1);
    expect(droppedStore().getState().entries).toHaveLength(0);
  });

  it('leaves the notice standing when the quarantine could not be erased', async () => {
    (clearDroppedCheckIns as jest.Mock).mockRejectedValueOnce(new Error('disk full') as never);
    droppedStore().getState().setEntries([quarantined]);

    await expect(habitManager.dismissDroppedCheckIns()).resolves.toBeUndefined();

    const { entries } = droppedStore().getState();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.goal_id).toBe(31);
  });
});

/**
 * Record each created row's ``start_date`` as POSTed beside the same row in the
 * store at that moment, both as ``"<name> <YYYY-MM-DD>"`` read in ``zone``.
 */
const capturePosts = (zone: string) => {
  const seen: { posted: string; stored: string | undefined }[] = [];
  (habitsApi.create as jest.Mock).mockImplementation(((payload: {
    name: string;
    start_date: string;
  }) => {
    const row = useHabitStore.getState().habits.find((h) => h.name === payload.name);
    seen.push({
      posted: `${payload.name} ${payload.start_date}`,
      stored: row === undefined ? undefined : `${row.name} ${dayKeyInTZ(row.start_date, zone)}`,
    });
    return Promise.resolve({});
  }) as never);
  return seen;
};

describe("the program start date is the server's (#3097)", () => {
  const ZONE = 'America/New_York';
  const DAYS_BACK = 10;
  const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };

  const daysAgo = (days: number): Date => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d;
  };

  const pick = (start: Date, name = 'Meditate'): OnboardingHabit => ({
    id: name,
    name,
    icon: '\u{1F9D8}',
    energy_cost: 1,
    energy_return: 3,
    stage: 'Beige',
    start_date: start,
  });

  /** A promise the test settles by hand, so it decides when the PUT answers. */
  function deferred<T>() {
    let resolve!: (_value: T) => void;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  const flushMicrotasks = () => new Promise<void>((done) => setImmediate(done));

  const echo = (day: string) => ({
    program_started_at: `${day}T12:00:00Z`,
    calendar_stage: 1,
    calendar_week: 1,
    current_stage: 1,
    cycle_number: 1,
    program_start_window: { earliest: '2025-01-01', latest: '2026-12-31' },
  });

  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  it("onboardingSave sends the picked start date to PUT /stages/program-calendar and adopts the server's anchor", async () => {
    const PICKED = '2026-10-29';

    await habitManager.onboardingSave([pick(parseISODate(PICKED))], undefined, ZONE, PICKED);

    const put = stagesApi.setProgramStart as jest.Mock;
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe('2026-10-29');
    expect(useProgramStore.getState().programStartDay).toBe('2026-10-29');
    expect(useProgramStore.getState().anchorSource).toBe('server');
  });

  it('holds every habit write until the start date PUT has answered', async () => {
    const PICKED = '2026-10-29';
    const answer = deferred<unknown>();
    (stagesApi.setProgramStart as jest.Mock).mockReturnValueOnce(answer.promise as never);

    const saving = habitManager.onboardingSave(
      [pick(parseISODate(PICKED))],
      undefined,
      ZONE,
      PICKED,
    );
    await flushMicrotasks();

    expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);
    expect(habitsApi.create).not.toHaveBeenCalled();
    answer.resolve(echo(PICKED));
    await saving;
    expect(habitsApi.create).toHaveBeenCalled();
    expect(useProgramStore.getState().programStartDay).toBe(PICKED);
  });

  it('says a refusal before any habit is written, not after the modal has gone', async () => {
    const PICKED = '2026-10-29';
    const answer = deferred<unknown>();
    (stagesApi.setProgramStart as jest.Mock).mockReturnValueOnce(
      answer.promise.then(() => {
        throw new ApiError(422, 'program_start_in_future');
      }) as never,
    );

    const saving = habitManager.onboardingSave(
      [pick(parseISODate(PICKED))],
      undefined,
      ZONE,
      PICKED,
    );
    await flushMicrotasks();

    expect(Alert.alert).not.toHaveBeenCalled();
    expect(habitsApi.create).not.toHaveBeenCalled();
    answer.resolve(undefined);
    await saving;
    expect(Alert.alert).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringMatching(/further ahead/i),
    );
    expect(habitsApi.create).toHaveBeenCalled();
  });

  describe('the picked day is sent as picked, whatever the device zone', () => {
    // This suite's device clock is pinned to UTC (jest.config.js), which sits
    // EAST of America/Los_Angeles: the device midnight the picker builds for a
    // day is still the day before in that account zone -- the traveller's
    // geometry (a device in Tokyo on a New York account behaves the same way).
    const WEST_ZONE = 'America/Los_Angeles';
    const PICKED = '2026-10-29';

    it('PUTs the literal day the modal handed over', async () => {
      await habitManager.onboardingSave([pick(parseISODate(PICKED))], undefined, WEST_ZONE, PICKED);

      expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);
      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-10-29');
      expect(useProgramStore.getState().programStartDay).toBe('2026-10-29');
    });

    it('with no day handed over, reads the pick on the device calendar it was built on', async () => {
      await habitManager.onboardingSave([pick(parseISODate(PICKED))], undefined, WEST_ZONE);

      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-10-29');
    });

    it('a second pass that leaves the date alone sends no PUT, so the date never drifts', async () => {
      await habitManager.onboardingSave([pick(parseISODate(PICKED))], undefined, WEST_ZONE, PICKED);
      (stagesApi.setProgramStart as jest.Mock).mockClear();

      // The modal re-seeds its picker from the held anchor, as entryStateFor does.
      const reseeded = toISODate(useProgramStore.getState().programStartDate!);
      await habitManager.onboardingSave(
        [pick(parseISODate(reseeded), 'Journal')],
        undefined,
        WEST_ZONE,
        reseeded,
      );
      await habitManager.onboardingSave(
        [pick(parseISODate(reseeded), 'Stretch')],
        undefined,
        WEST_ZONE,
      );

      expect(reseeded).toBe('2026-10-29');
      expect(stagesApi.setProgramStart).not.toHaveBeenCalled();
      expect(useProgramStore.getState().programStartDay).toBe('2026-10-29');
    });

    it('an earlier habit whose beginning is kept still anchors the program, read in the account zone', async () => {
      const begun: OnboardingHabit = {
        ...pick(new Date('2026-10-20T07:00:00Z'), 'Begun'),
        keepsOwnBeginning: true,
      };

      await habitManager.onboardingSave(
        [begun, pick(parseISODate(PICKED))],
        undefined,
        WEST_ZONE,
        PICKED,
      );

      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-10-20');
    });

    it('a kept habit is read in an account zone EAST of the device, never on the device calendar', async () => {
      // Local midnight of 2026-10-20 in Tokyo is still 2026-10-19 on this UTC
      // device, so only an account-zone read gives the day the habit began.
      const begun: OnboardingHabit = {
        ...pick(new Date('2026-10-19T15:00:00Z'), 'Begun'),
        keepsOwnBeginning: true,
      };

      await habitManager.onboardingSave(
        [begun, pick(parseISODate(PICKED))],
        undefined,
        'Asia/Tokyo',
        PICKED,
      );

      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-10-20');
    });

    it('lays the new habit rows from the very day that is PUT (#3097 re-review)', async () => {
      const deviceStart = parseISODate(PICKED);

      await habitManager.onboardingSave(
        [
          pick(calculateHabitStartDate(deviceStart, 0), 'Meditate'),
          pick(calculateHabitStartDate(deviceStart, 1), 'Journal'),
        ],
        undefined,
        WEST_ZONE,
        PICKED,
      );

      const posted = (habitsApi.create as jest.Mock).mock.calls.map(
        (call) => (call[0] as { start_date: string }).start_date,
      );
      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-10-29');
      expect(posted).toEqual(['2026-10-29', '2026-11-19']);
    });
  });

  it("hands a refused PUT and an offline first pick to the caller's notice (#3728)", async () => {
    const notify = jest.fn();
    (stagesApi.setProgramStart as jest.Mock)
      .mockRejectedValueOnce(new ApiError(422, 'program_start_too_early') as never)
      .mockRejectedValueOnce(new TypeError('Failed to fetch') as never);

    await habitManager.onboardingSave(
      [pick(parseISODate('2026-10-29'))],
      undefined,
      ZONE,
      '2026-10-29',
      { notify },
    );
    useProgramStore.setState({ programStartDay: null, anchorSource: null });
    useHabitStore.setState({ habits: [] });
    await habitManager.onboardingSave(
      [pick(parseISODate('2026-10-30'))],
      undefined,
      ZONE,
      '2026-10-30',
      { notify },
    );

    expect(notify.mock.calls.map((call) => call[0])).toEqual([
      expect.stringMatching(/earliest/i),
      PROGRAM_START_PENDING_COPY,
    ]);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  describe('a refused PUT leaves the new habits on the running anchor (#3748)', () => {
    const HELD = '2026-10-20';
    const REFUSED = '2026-10-29';

    beforeEach(() => {
      useProgramStore
        .getState()
        .adoptServerProgramStart({ day: HELD, window: null, locked: false });
    });

    it('POSTs and stores the new rows laid from the held anchor, as if no day had been picked', async () => {
      (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
        new ApiError(422, 'program_start_in_future') as never,
      );
      const notify = jest.fn();
      const seen = capturePosts(ZONE);
      const deviceStart = parseISODate(REFUSED);

      await habitManager.onboardingSave(
        [
          pick(calculateHabitStartDate(deviceStart, 0), 'Meditate'),
          pick(calculateHabitStartDate(deviceStart, 1), 'Journal'),
        ],
        undefined,
        ZONE,
        REFUSED,
        { notify },
      );

      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe(REFUSED);
      expect(seen).toEqual([
        { posted: 'Meditate 2026-10-20', stored: 'Meditate 2026-10-20' },
        { posted: 'Journal 2026-11-10', stored: 'Journal 2026-11-10' },
      ]);
      expect(useProgramStore.getState().programStartDay).toBe(HELD);
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/further ahead/i));
    });

    it('leaves a habit whose beginning is kept on its own date', async () => {
      (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
        new ApiError(422, 'program_start_too_early') as never,
      );
      const seen = capturePosts(ZONE);
      const begun: OnboardingHabit = {
        ...pick(new Date('2026-10-25T04:00:00Z'), 'Begun'),
        keepsOwnBeginning: true,
      };

      await habitManager.onboardingSave(
        [begun, pick(parseISODate(REFUSED))],
        undefined,
        ZONE,
        REFUSED,
        { notify: jest.fn() },
      );

      expect(seen).toEqual([
        { posted: 'Begun 2026-10-25', stored: 'Begun 2026-10-25' },
        { posted: 'Meditate 2026-10-20', stored: 'Meditate 2026-10-20' },
      ]);
    });

    it('a PUT that is saved still lays the new rows from the picked day', async () => {
      const seen = capturePosts(ZONE);

      await habitManager.onboardingSave([pick(parseISODate(REFUSED))], undefined, ZONE, REFUSED);

      expect(seen).toEqual([{ posted: 'Meditate 2026-10-29', stored: 'Meditate 2026-10-29' }]);
    });
  });

  it('a refused pick still saves the habits, keeps the prior anchor and says so', async () => {
    useProgramStore.getState().setProgramStartDay('2026-01-05');
    (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
      new ApiError(422, 'program_start_in_future') as never,
    );

    await habitManager.onboardingSave([pick(daysAgo(DAYS_BACK))], undefined, ZONE);

    expect(habitsApi.create).toHaveBeenCalled();
    expect(useProgramStore.getState().programStartDay).toBe('2026-01-05');
    expect(Alert.alert).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringMatching(/further ahead/i),
    );
  });

  it('an offline pick keeps the prior anchor and says the date did not save', async () => {
    useProgramStore.getState().setProgramStartDay('2026-01-05');
    (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
      new TypeError('Failed to fetch') as never,
    );

    await habitManager.onboardingSave([pick(daysAgo(DAYS_BACK))], undefined, ZONE);

    expect(useProgramStore.getState().programStartDay).toBe('2026-01-05');
    expect(Alert.alert).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringMatching(/didn.t save/i),
    );
    await expect(loadPendingProgramStart()).resolves.toBeNull();
  });

  describe('a first pick made offline, with no earlier date to keep', () => {
    const PICKED = '2026-10-29';

    beforeEach(() => {
      (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
        new TypeError('Failed to fetch') as never,
      );
    });

    it('says the pick will be sent again, never that an earlier date stands', async () => {
      await habitManager.onboardingSave([pick(parseISODate(PICKED))], undefined, ZONE, PICKED);

      expect(Alert.alert).toHaveBeenCalledWith(expect.any(String), PROGRAM_START_PENDING_COPY);
      const said = (Alert.alert as jest.Mock).mock.calls.map((call) => String(call[1]));
      expect(said.some((copy) => /earlier start date/i.test(copy))).toBe(false);
    });

    it('holds the pick for the next session and counts from it meanwhile', async () => {
      await habitManager.onboardingSave(
        [pick(parseISODate(PICKED))],
        undefined,
        'America/Los_Angeles',
        PICKED,
      );

      await expect(loadPendingProgramStart()).resolves.toEqual({
        owner: null,
        day: PICKED,
        priorServerDay: null,
      });
      expect(useProgramStore.getState().programStartDay).toBe(PICKED);
      expect(useProgramStore.getState().anchorSource).toBe('local');
      expect(habitsApi.create).toHaveBeenCalled();
    });
  });

  describe('a first pick whose PUT outlives the session that made it (#3097 re-review)', () => {
    const PICKED = '2026-10-29';
    const OWNER = 41;
    const NEXT_ACCOUNT = 42;

    afterEach(() => {
      setActiveUser(null);
    });

    /** Start an onboarding save whose PUT hangs until ``fail`` drops the connection. */
    const startHangingSave = async () => {
      const answer = deferred<unknown>();
      (stagesApi.setProgramStart as jest.Mock).mockReturnValueOnce(
        answer.promise.then(() => {
          throw new TypeError('Failed to fetch');
        }) as never,
      );
      const saving = habitManager.onboardingSave(
        [pick(parseISODate(PICKED))],
        undefined,
        ZONE,
        PICKED,
      );
      await flushMicrotasks();
      expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);
      return { saving, fail: () => answer.resolve(undefined) };
    };

    const expectNothingLeftForTheNextSession = async () => {
      await expect(loadPendingProgramStart()).resolves.toBeNull();
      expect(useProgramStore.getState().programStartDay).toBeNull();
      expect(Alert.alert).not.toHaveBeenCalled();
      expect(habitsApi.create).not.toHaveBeenCalled();
    };

    it('a log-out while the PUT hangs holds nothing for whoever signs in next', async () => {
      const { saving, fail } = await startHangingSave();

      useProgramStore.getState().reset();
      beginAuthSession();
      fail();
      await saving;

      await expectNothingLeftForTheNextSession();
    });

    it('an account change while the PUT hangs holds nothing for the new account', async () => {
      setActiveUser(OWNER);
      const { saving, fail } = await startHangingSave();

      setActiveUser(NEXT_ACCOUNT);
      fail();
      await saving;

      await expectNothingLeftForTheNextSession();
    });

    it('the same session still holds its own pick, under its own account', async () => {
      setActiveUser(OWNER);
      const { saving, fail } = await startHangingSave();

      fail();
      await saving;

      await expect(loadPendingProgramStart()).resolves.toEqual({
        owner: OWNER,
        day: PICKED,
        priorServerDay: null,
      });
      expect(Alert.alert).toHaveBeenCalledWith(expect.any(String), PROGRAM_START_PENDING_COPY);
    });
  });

  it('sends no PUT once begin-again has fixed the date, and opens a pass instead (#3728)', async () => {
    useProgramStore.setState({ programStartLocked: true });

    await habitManager.onboardingSave([pick(daysAgo(DAYS_BACK))], undefined, ZONE);

    expect(stagesApi.setProgramStart).not.toHaveBeenCalled();
    expect(stagesApi.openPass).toHaveBeenCalledTimes(1);
    expect(habitsApi.create).toHaveBeenCalled();
  });

  describe('a scaffolding save that opens a pass (#3728)', () => {
    const RUNNING_DAY = '2026-09-13';
    const FUTURE_DAY = '2026-12-01';
    const openPass = () => stagesApi.openPass as jest.Mock;

    /** The echo of a future pick: the running pass keeps answering, the pick is held. */
    const pendingEcho = (pending: string) => ({
      program_started_at: `${RUNNING_DAY}T12:00:00Z`,
      calendar_stage: 4,
      calendar_week: 10,
      current_stage: 4,
      cycle_number: 1,
      program_start_window: { earliest: '2025-01-01', latest: '2027-12-31' },
      days_until_start: 0,
      pending_pass_starts_on: pending,
      pass_start_window: { earliest: RUNNING_DAY, latest: '2027-12-31' },
    });

    const holdRunningPass = () =>
      useProgramStore
        .getState()
        .adoptServerProgramStart({ day: RUNNING_DAY, window: null, locked: false });

    beforeEach(() => {
      holdRunningPass();
      useHabitStore.setState({
        habits: [
          makeServerHabit({ id: 7, name: 'Already here', start_date: new Date('2026-09-13') }),
        ],
      });
    });

    it('POSTs the picked day once, not the PUT, when habits already exist in the first cycle', async () => {
      openPass().mockResolvedValueOnce(pendingEcho(FUTURE_DAY) as never);

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(stagesApi.setProgramStart).not.toHaveBeenCalled();
      expect(openPass()).toHaveBeenCalledTimes(1);
      expect(openPass().mock.calls[0]![0]).toBe(FUTURE_DAY);
    });

    it('holds every habit write until the POST has answered', async () => {
      const answer = deferred<unknown>();
      openPass().mockReturnValueOnce(answer.promise as never);

      const saving = habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );
      await flushMicrotasks();

      expect(openPass()).toHaveBeenCalledTimes(1);
      expect(habitsApi.create).not.toHaveBeenCalled();
      answer.resolve(pendingEcho(FUTURE_DAY));
      await saving;
      expect(habitsApi.create).toHaveBeenCalled();
    });

    it('lays the new rows from the future day while every reader stays on the running pass', async () => {
      openPass().mockResolvedValueOnce(pendingEcho(FUTURE_DAY) as never);
      const deviceStart = parseISODate(FUTURE_DAY);

      await habitManager.onboardingSave(
        [
          pick(calculateHabitStartDate(deviceStart, 0), 'Meditate'),
          pick(calculateHabitStartDate(deviceStart, 1), 'Journal'),
        ],
        undefined,
        'UTC',
        FUTURE_DAY,
      );

      const posted = (habitsApi.create as jest.Mock).mock.calls.map(
        (call) => (call[0] as { start_date: string }).start_date,
      );
      expect(posted).toEqual([FUTURE_DAY, '2026-12-22']);
      expect(useProgramStore.getState().programStartDay).toBe(RUNNING_DAY);
      expect(useProgramStore.getState().pendingPassStartsOn).toBe(FUTURE_DAY);
    });

    it('sends the day as picked, whatever the device zone', async () => {
      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        'America/Los_Angeles',
        FUTURE_DAY,
      );

      expect(openPass().mock.calls[0]![0]).toBe(FUTURE_DAY);
    });

    it('sends the picked day, never an earlier kept habit, which would start before the pass', async () => {
      const begun: OnboardingHabit = {
        ...pick(new Date('2026-09-20T04:00:00Z'), 'Begun'),
        keepsOwnBeginning: true,
      };

      await habitManager.onboardingSave(
        [begun, pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(openPass().mock.calls[0]![0]).toBe(FUTURE_DAY);
    });

    it('opens a pass even on the day the server already holds: every save opens one', async () => {
      await habitManager.onboardingSave(
        [pick(parseISODate(RUNNING_DAY))],
        undefined,
        ZONE,
        RUNNING_DAY,
      );

      expect(openPass()).toHaveBeenCalledTimes(1);
    });

    it('opens a pass while one is pending, even with no habits, replacing the held day', async () => {
      useHabitStore.setState({ habits: [] });
      useProgramStore.setState({ pendingPassStartsOn: FUTURE_DAY });
      const REPLACED = '2026-12-08';

      await habitManager.onboardingSave([pick(parseISODate(REPLACED))], undefined, ZONE, REPLACED);

      expect(stagesApi.setProgramStart).not.toHaveBeenCalled();
      expect(openPass().mock.calls[0]![0]).toBe(REPLACED);
    });

    it('a refused pass still saves the habits, keeps the running pass and says why', async () => {
      openPass().mockRejectedValueOnce(
        new ApiError(422, 'pass_start_before_current_pass') as never,
      );

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(habitsApi.create).toHaveBeenCalled();
      expect(useProgramStore.getState().programStartDay).toBe(RUNNING_DAY);
      expect(Alert.alert).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringMatching(/before the pass you.re in/i),
      );
    });

    describe('a refused POST leaves the new habits on the running pass (#3748)', () => {
      const twoPicks = () => {
        const deviceStart = parseISODate(FUTURE_DAY);
        return [
          pick(calculateHabitStartDate(deviceStart, 0), 'Meditate'),
          pick(calculateHabitStartDate(deviceStart, 1), 'Journal'),
        ];
      };

      it('POSTs and stores the new rows laid from the running pass, as if no day had been picked', async () => {
        openPass().mockRejectedValueOnce(
          new ApiError(422, 'pass_start_before_current_pass') as never,
        );
        const notify = jest.fn();
        const seen = capturePosts(ZONE);

        await habitManager.onboardingSave(twoPicks(), undefined, ZONE, FUTURE_DAY, { notify });

        expect(openPass().mock.calls[0]![0]).toBe(FUTURE_DAY);
        expect(seen).toEqual([
          { posted: 'Meditate 2026-09-13', stored: 'Meditate 2026-09-13' },
          { posted: 'Journal 2026-10-04', stored: 'Journal 2026-10-04' },
        ]);
        expect(notify).toHaveBeenCalledWith(expect.stringMatching(/before the pass you.re in/i));
        expect(useProgramStore.getState().programStartDay).toBe(RUNNING_DAY);
      });

      it('leaves everything the kept rows hold but their slot as it was', async () => {
        openPass().mockRejectedValueOnce(
          new ApiError(422, 'pass_start_before_current_pass') as never,
        );
        const seen = capturePosts(ZONE);
        const before = useHabitStore.getState().habits.find((h) => h.id === 7)!;
        let keptAtCreate: Habit | undefined;
        (habitsApi.create as jest.Mock).mockImplementationOnce(((payload: {
          name: string;
          start_date: string;
        }) => {
          keptAtCreate = useHabitStore.getState().habits.find((h) => h.id === 7);
          seen.push({ posted: `${payload.name} ${payload.start_date}`, stored: undefined });
          return Promise.resolve({});
        }) as never);
        const begun: OnboardingHabit = {
          ...pick(new Date('2026-10-25T04:00:00Z'), 'Begun'),
          keepsOwnBeginning: true,
        };

        await habitManager.onboardingSave([begun, ...twoPicks()], undefined, ZONE, FUTURE_DAY, {
          notify: jest.fn(),
        });

        // Only its slot is written: behind the three habits this pass laid (#3768).
        expect(keptAtCreate).toEqual({ ...before, sort_order: 3 });
        expect(seen.map((entry) => entry.posted)).toEqual([
          'Begun 2026-10-25',
          'Meditate 2026-09-13',
          'Journal 2026-10-04',
        ]);
      });

      it('an offline POST keeps the picked day: the pass may yet open, and the person saves again', async () => {
        openPass().mockRejectedValueOnce(new TypeError('Failed to fetch') as never);
        const seen = capturePosts(ZONE);

        await habitManager.onboardingSave(twoPicks(), undefined, ZONE, FUTURE_DAY, {
          notify: jest.fn(),
        });

        expect(seen.map((entry) => entry.posted)).toEqual([
          'Meditate 2026-12-01',
          'Journal 2026-12-22',
        ]);
      });
    });

    it('an offline save says the pass did not open and holds nothing for replay', async () => {
      openPass().mockRejectedValueOnce(new TypeError('Failed to fetch') as never);

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(Alert.alert).toHaveBeenCalledWith(expect.any(String), PASS_START_NOT_SAVED_COPY);
      await expect(loadPendingProgramStart()).resolves.toBeNull();
      expect(useProgramStore.getState().programStartDay).toBe(RUNNING_DAY);
    });

    it("hands a refused pass to the caller's notice, not to Alert, which web never shows", async () => {
      openPass().mockRejectedValueOnce(
        new ApiError(422, 'pass_start_before_current_pass') as never,
      );
      const notify = jest.fn();

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
        { notify },
      );

      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/before the pass you.re in/i));
      expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('says nothing when the pass opens', async () => {
      const notify = jest.fn();

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
        { notify },
      );

      expect(notify).not.toHaveBeenCalled();
    });

    it('corrects a first pass that has not begun through the PUT, never a zero-day pass', async () => {
      const NOT_YET = '2026-12-01';
      useProgramStore
        .getState()
        .adoptServerProgramStart({ day: NOT_YET, window: null, locked: false });
      useProgramStore.setState({ daysUntilStart: 13 });

      await habitManager.onboardingSave([pick(parseISODate(NOT_YET))], undefined, ZONE, NOT_YET);
      await habitManager.onboardingSave(
        [pick(parseISODate('2026-12-08'), 'Journal')],
        undefined,
        ZONE,
        '2026-12-08',
      );

      expect(openPass()).not.toHaveBeenCalled();
      // The same day is no write at all; a different one moves the unbegun pass.
      expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);
      expect((stagesApi.setProgramStart as jest.Mock).mock.calls[0]![0]).toBe('2026-12-08');
    });

    it('a save that keeps every habit and adds none still opens the pass on the picked day', async () => {
      const carried = makeServerHabit({
        id: 8,
        name: 'Evening read',
        is_carryover: true,
        start_date: new Date('2019-03-04'),
      });
      useHabitStore.setState({ habits: [carried] });
      const rows = buildReviewRows([carried]);

      await habitManager.onboardingSave(
        buildMergePlan([], rows, [carried]),
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(openPass()).toHaveBeenCalledTimes(1);
      expect(openPass().mock.calls[0]![0]).toBe(FUTURE_DAY);
    });

    it('follows the decision the modal showed, not a fresh read of the store', async () => {
      // The store holds a server habit, but the modal offered pass 1's own
      // window: the save corrects pass 1, as the person was shown.
      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
        { opensPass: false },
      );
      expect(openPass()).not.toHaveBeenCalled();
      expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);

      useHabitStore.setState({ habits: [] });
      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY), 'Journal')],
        undefined,
        ZONE,
        FUTURE_DAY,
        { opensPass: true },
      );
      expect(openPass()).toHaveBeenCalledTimes(1);
    });

    it('a first save with no habits still corrects pass 1 through the PUT', async () => {
      useHabitStore.setState({ habits: [] });

      await habitManager.onboardingSave(
        [pick(parseISODate(FUTURE_DAY))],
        undefined,
        ZONE,
        FUTURE_DAY,
      );

      expect(openPass()).not.toHaveBeenCalled();
      expect(stagesApi.setProgramStart).toHaveBeenCalledTimes(1);
    });
  });

  it('sends no PUT when the pick is the anchor the server already holds', async () => {
    const HELD = '2026-10-29';
    useProgramStore.getState().adoptServerProgramStart({ day: HELD, window: null, locked: false });

    await habitManager.onboardingSave([pick(parseISODate(HELD))], undefined, ZONE, HELD);

    expect(stagesApi.setProgramStart).not.toHaveBeenCalled();
  });

  describe('changeProgramStart', () => {
    const DAY = '2026-03-02';

    it('PUTs the day and re-lays the program rows through the reorder commit, never a create', async () => {
      useHabitStore.setState({
        habits: [
          makeHabit({ id: 1, name: 'First', start_date: new Date('2026-05-01') }),
          makeHabit({ id: 2, name: 'Second', start_date: new Date('2026-05-22') }),
          makeHabit({
            id: 3,
            name: 'Before',
            is_carryover: true,
            start_date: new Date('2025-01-01'),
          }),
        ],
      });

      const outcome = await habitManager.changeProgramStart(DAY, 'UTC');

      expect(outcome).toEqual({ kind: 'saved' });
      expect(stagesApi.setProgramStart).toHaveBeenCalledWith(DAY, undefined);
      expect(habitsApi.create).not.toHaveBeenCalled();
      const byName = new Map(useHabitStore.getState().habits.map((h) => [h.name, h]));
      expect(dayKeyInTZ(byName.get('First')!.start_date, 'UTC')).toBe(DAY);
      expect(dayKeyInTZ(byName.get('Second')!.start_date, 'UTC')).toBe('2026-03-23');
      // A carryover row's date is its own history, not a rung on the ladder.
      expect(dayKeyInTZ(byName.get('Before')!.start_date, 'UTC')).toBe('2025-01-01');
      expect(habitsApi.update).toHaveBeenCalledTimes(3);
    });

    it('does not claim saved when the anchor moved but the habit rows could not follow', async () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, name: 'First', start_date: new Date('2026-05-01') })],
      });
      (habitsApi.update as jest.Mock).mockRejectedValueOnce(
        new TypeError('Failed to fetch') as never,
      );

      const outcome = await habitManager.changeProgramStart(DAY, 'UTC');

      expect(outcome).toEqual({ kind: 'rows_unsaved', message: HABIT_ROWS_NOT_MOVED_COPY });
      expect(HABIT_ROWS_NOT_MOVED_COPY).toMatch(/habits/i);
      // One message, from the screen that asked -- not a second "habit order" alert.
      expect(Alert.alert).not.toHaveBeenCalled();
      expect(useProgramStore.getState().programStartDay).toBe(DAY);
    });

    it('re-lays nothing when the server refuses', async () => {
      useHabitStore.setState({
        habits: [makeHabit({ id: 1, start_date: new Date('2026-05-01') })],
      });
      (stagesApi.setProgramStart as jest.Mock).mockRejectedValueOnce(
        new ApiError(409, 'program_start_fixed_after_first_cycle') as never,
      );

      const outcome = await habitManager.changeProgramStart(DAY, 'UTC');

      expect(outcome.kind).toBe('refused');
      expect(habitsApi.update).not.toHaveBeenCalled();
      expect(dayKeyInTZ(useHabitStore.getState().habits[0]!.start_date, 'UTC')).toBe('2026-05-01');
    });
  });
});

describe('the habits waiting for a rescheduled pending pass move with it (#3762)', () => {
  const ZONE = 'UTC';
  const { Alert } = jest.requireMock('react-native') as { Alert: { alert: jest.Mock } };
  const update = () => habitsApi.update as jest.Mock;
  const openPass = () => stagesApi.openPass as jest.Mock;
  const at = (day: string) => new Date(`${day}T00:00:00Z`);
  const startsByName = () =>
    Object.fromEntries(
      useHabitStore.getState().habits.map((h) => [h.name, dayKeyInTZ(h.start_date, ZONE)]),
    );
  /** Ids of the rows PUT so far, in order. */
  const putIds = () => update().mock.calls.map((call) => call[0]);
  /** Where the unlocked rows stand before any move: they never move. */
  const KEPT = { Running: '2026-09-13', 'Unlocked later': '2027-01-21' };

  beforeEach(() => {
    useHabitStore.setState({
      habits: [
        // Slot 0: unlocked, met every day -- it keeps its date.
        makeServerHabit({ id: 11, name: 'Running', start_date: at('2026-09-13'), revealed: true }),
        // Slots 1 and 2: locked, laid for the pending pass from Nov 19.
        makeServerHabit({
          id: 13,
          name: 'Waiting 1',
          start_date: at('2026-12-10'),
          revealed: false,
        }),
        makeServerHabit({
          id: 14,
          name: 'Waiting 2',
          start_date: at('2026-12-31'),
          revealed: false,
        }),
        // Slot 3: unlocked although dated after the pending day -- it stays put.
        makeServerHabit({
          id: 15,
          name: 'Unlocked later',
          start_date: at('2027-01-21'),
          revealed: true,
        }),
      ],
    });
  });

  describe('movePassHabits', () => {
    it('re-cascades the locked rows from a day 21 later at their slots, PUTs each once, and leaves unlocked rows', async () => {
      const moved = await habitManager.movePassHabits('2026-12-10', ZONE);

      expect(moved).toBe(true);
      expect(startsByName()).toEqual({
        ...KEPT,
        'Waiting 1': '2026-12-31',
        'Waiting 2': '2027-01-21',
      });
      expect(putIds()).toEqual([13, 14]);
      expect(update().mock.calls[0]![1]).toMatchObject({ start_date: '2026-12-31' });
      expect(habitsApi.create).not.toHaveBeenCalled();
    });

    it('re-cascades them from a day 7 earlier the same way', async () => {
      await habitManager.movePassHabits('2026-11-12', ZONE);

      expect(startsByName()).toEqual({
        ...KEPT,
        'Waiting 1': '2026-12-03',
        'Waiting 2': '2026-12-24',
      });
      expect(putIds()).toEqual([13, 14]);
    });

    it('puts every row back, silently, when a PUT fails', async () => {
      update().mockRejectedValueOnce(new TypeError('Failed to fetch') as never);

      const moved = await habitManager.movePassHabits('2026-12-10', ZONE);

      expect(moved).toBe(false);
      expect(startsByName()).toEqual({
        ...KEPT,
        'Waiting 1': '2026-12-10',
        'Waiting 2': '2026-12-31',
      });
      expect(Alert.alert).not.toHaveBeenCalled();
    });
  });

  describe('movePendingPass', () => {
    it('POSTs the new day, then writes the recalculated rows once', async () => {
      const order: string[] = [];
      openPass().mockImplementationOnce((day: unknown) => {
        order.push(`POST ${String(day)}`);
        return Promise.resolve({
          program_started_at: '2026-09-13T00:00:00Z',
          calendar_stage: 4,
          calendar_week: 10,
          current_stage: 4,
          cycle_number: 1,
          program_start_window: null,
          days_until_start: 0,
          pending_pass_starts_on: day,
          pass_start_window: { earliest: '2026-09-13', latest: '2027-12-31' },
        });
      });
      update().mockImplementation((id: unknown) => {
        order.push(`PUT ${String(id)}`);
        return Promise.resolve({});
      });

      const outcome = await habitManager.movePendingPass('2026-12-10', ZONE);

      expect(outcome).toEqual({ kind: 'saved' });
      expect(order).toEqual(['POST 2026-12-10', 'PUT 13', 'PUT 14']);
      expect(startsByName()['Waiting 1']).toBe('2026-12-31');
    });

    it('starts the pass now and re-cascades the locked rows from the chosen day', async () => {
      const outcome = await habitManager.movePendingPass('2026-11-15', ZONE);

      expect(outcome).toEqual({ kind: 'saved' });
      expect(openPass().mock.calls[0]![0]).toBe('2026-11-15');
      expect(startsByName()).toEqual({
        ...KEPT,
        'Waiting 1': '2026-12-06',
        'Waiting 2': '2026-12-27',
      });
    });

    it('writes no row when the server refuses the move', async () => {
      openPass().mockRejectedValueOnce(
        new ApiError(422, 'pass_start_before_current_pass') as never,
      );

      const outcome = await habitManager.movePendingPass('2026-12-10', ZONE);

      expect(outcome.kind).toBe('refused');
      expect(update()).not.toHaveBeenCalled();
      expect(startsByName()['Waiting 1']).toBe('2026-12-10');
    });

    it('writes no row when the move never reached the server', async () => {
      openPass().mockRejectedValueOnce(new TypeError('Failed to fetch') as never);

      const outcome = await habitManager.movePendingPass('2026-12-10', ZONE);

      expect(outcome.kind).toBe('unsaved');
      expect(update()).not.toHaveBeenCalled();
      expect(startsByName()['Waiting 1']).toBe('2026-12-10');
    });

    it('says the pass moved but its habits did not when the rows are refused', async () => {
      update().mockRejectedValueOnce(new TypeError('Failed to fetch') as never);

      const outcome = await habitManager.movePendingPass('2026-12-10', ZONE);

      expect(outcome).toEqual({ kind: 'rows_unsaved', message: PASS_HABITS_NOT_MOVED_COPY });
      expect(startsByName()['Waiting 1']).toBe('2026-12-10');
    });
  });
});
