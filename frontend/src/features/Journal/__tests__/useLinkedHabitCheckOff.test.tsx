/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, renderHook } from '@testing-library/react-native';
import React from 'react';

import { useLinkedHabitCheckOff } from '../useLinkedHabitCheckOff';
import type { WritingSessionLaunch } from '../useQuickLaunchedSession';
import { useQuickLaunchedSession } from '../useQuickLaunchedSession';
import type { WritingSessionResult } from '../writingSession';
import WritingSessionSurface from '../WritingSessionSurface';

import type { PracticeSessionCreate, UiFlags } from '@/api';
import { beginAuthSession } from '@/api/sessionToken';
import type { EngineDeps, IntervalHandle } from '@/features/Practice/engine/types';
import { MS_PER_MINUTE } from '@/features/Practice/engine/types';
import { setActiveUser } from '@/storage/userScope';
import { useWritingHabitLinkStore } from '@/store/useWritingHabitLinkStore';

const mockPracticeCreate = jest.fn<(_body: PracticeSessionCreate) => Promise<unknown>>();
const mockFlagsGet = jest.fn<(_token?: string) => Promise<UiFlags>>();
const mockFlagsUpdate = jest.fn<(_flags: Partial<UiFlags>, _token?: string) => Promise<UiFlags>>();
const mockCheckOff = jest.fn<(_request: Record<string, unknown>) => Promise<void>>();

const tokenFor = (session: string): string =>
  `e30.${Buffer.from(JSON.stringify({ sub: '1', exp: 4_000_000_000, jti: session })).toString('base64url')}.sig`;
let mockToken = tokenFor('first');

jest.mock('@/api', () => ({
  practiceSessions: {
    create: (body: unknown) => mockPracticeCreate(body as PracticeSessionCreate),
  },
  uiFlags: {
    get: (token?: string) => mockFlagsGet(token),
    update: (next: Partial<UiFlags>, token?: string) => mockFlagsUpdate(next, token),
  },
}));

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    token: mockToken,
    authStatus: 'authenticated',
    userTimezone: 'America/Chicago',
  }),
}));

jest.mock('../writingHabitCheckOff', () => ({
  checkOffLinkedHabit: (request: Record<string, unknown>) => mockCheckOff(request),
}));

const LINKED_HABIT_ID = 42;
const TICK_MS = 100;
const T0 = 1_700_000_000_000;
const LAUNCH_MINUTES = 30;
const SELECTION_ID = 77;

const flags = (habitId: number | null): UiFlags => ({
  has_seen_welcome: true,
  energy_scaffolding_archived: false,
  screen_chooser_pending: false,
  course_last_stage: null,
  writing_session_habit_id: habitId,
});

const RESULT: WritingSessionResult = {
  plannedMinutes: 20,
  elapsedMs: 20 * MS_PER_MINUTE,
  elapsedMinutes: 20,
  reachedFullDuration: true,
};

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

beforeEach(() => {
  setActiveUser(1);
  mockToken = tokenFor('first');
  jest.clearAllMocks();
  useWritingHabitLinkStore.getState().reset();
  mockFlagsGet.mockResolvedValue(flags(null));
  mockCheckOff.mockResolvedValue(undefined);
  mockPracticeCreate.mockResolvedValue({ id: 1 });
});

describe('useLinkedHabitCheckOff', () => {
  it('reads the link from the server on mount, with the session token', async () => {
    renderHook(() => useLinkedHabitCheckOff(jest.fn()));
    await flush();

    expect(mockFlagsGet).toHaveBeenCalledWith(tokenFor('first'));
  });

  it('always hands the session to the handler it wraps', async () => {
    const inner = jest.fn();
    const { result } = renderHook(() => useLinkedHabitCheckOff(inner));
    await flush();

    act(() => result.current(RESULT));

    expect(inner).toHaveBeenCalledWith(RESULT);
  });

  it('with no link, checks nothing off', async () => {
    const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
    await flush();

    act(() => result.current(RESULT));

    expect(mockCheckOff).not.toHaveBeenCalled();
  });

  it('with a link, checks that habit off in the account zone', async () => {
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
    const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
    await flush();

    act(() => result.current(RESULT));

    expect(mockCheckOff).toHaveBeenCalledTimes(1);
    expect(mockCheckOff.mock.calls[0]?.[0]).toMatchObject({
      habitId: LINKED_HABIT_ID,
      result: RESULT,
      tz: 'America/Chicago',
    });
  });

  describe('a practice linked to a habit of its own (#4161)', () => {
    const PRACTICE_HABIT_ID = 7;
    const checkedOff = () => mockCheckOff.mock.calls.map(([request]) => request.habitId);

    it('checks off the practice’s habit when the writing timer has none', async () => {
      const { result } = renderHook(() =>
        useLinkedHabitCheckOff(jest.fn(), undefined, PRACTICE_HABIT_ID),
      );
      await flush();
      act(() => result.current(RESULT));
      expect(checkedOff()).toEqual([PRACTICE_HABIT_ID]);
    });

    it('checks it off once when the writing timer names the same habit', async () => {
      mockFlagsGet.mockResolvedValue(flags(PRACTICE_HABIT_ID));
      const { result } = renderHook(() =>
        useLinkedHabitCheckOff(jest.fn(), undefined, PRACTICE_HABIT_ID),
      );
      await flush();
      act(() => result.current(RESULT));
      expect(checkedOff()).toEqual([PRACTICE_HABIT_ID]);
    });

    it('checks off both when they differ, and the note names both', async () => {
      mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
      const onLogged = jest.fn();
      const { result } = renderHook(() =>
        useLinkedHabitCheckOff(jest.fn(), onLogged, PRACTICE_HABIT_ID),
      );
      await flush();
      act(() => result.current(RESULT));
      expect(checkedOff()).toEqual([PRACTICE_HABIT_ID, LINKED_HABIT_ID]);

      const say = (call: number, message: string): void =>
        (mockCheckOff.mock.calls[call]?.[0].onLogged as (_message: string) => void)(message);
      act(() => say(0, 'Logged to Pages'));
      act(() => say(1, 'Logged to Writing'));
      expect(onLogged).toHaveBeenLastCalledWith({
        result: RESULT,
        message: 'Logged to Pages\nLogged to Writing',
      });
    });
  });

  describe('a session that ends before the link is known', () => {
    const held = (): {
      read: Promise<UiFlags>;
      answer: (_flags: UiFlags) => void;
      fail: () => void;
    } => {
      let answer!: (_flags: UiFlags) => void;
      let fail!: () => void;
      const read = new Promise<UiFlags>((resolve, reject) => {
        answer = resolve;
        fail = () => reject(new Error('aborted'));
      });
      return { read, answer, fail };
    };

    it('waits for the read on the wire, then checks the linked habit off once', async () => {
      const mountRead = held();
      mockFlagsGet.mockReturnValueOnce(mountRead.read);
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();

      act(() => result.current(RESULT));
      expect(mockCheckOff).not.toHaveBeenCalled();
      await act(async () => {
        mountRead.answer(flags(LINKED_HABIT_ID));
        await mountRead.read;
      });
      await flush();

      expect(mockFlagsGet).toHaveBeenCalledTimes(1);
      expect(mockCheckOff).toHaveBeenCalledTimes(1);
      expect(mockCheckOff.mock.calls[0]?.[0]).toMatchObject({
        habitId: LINKED_HABIT_ID,
        result: RESULT,
      });
    });

    it('asks again when the read on the wire fails as the session ends', async () => {
      const mountRead = held();
      mockFlagsGet.mockReturnValueOnce(mountRead.read).mockResolvedValue(flags(LINKED_HABIT_ID));
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();

      act(() => result.current(RESULT));
      await act(async () => {
        mountRead.fail();
        await mountRead.read.catch(() => undefined);
      });
      await flush();
      await flush();

      expect(mockFlagsGet).toHaveBeenCalledTimes(2);
      expect(mockCheckOff).toHaveBeenCalledTimes(1);
      expect(mockCheckOff.mock.calls[0]?.[0]).toMatchObject({ habitId: LINKED_HABIT_ID });
    });

    it('asks again when the mount read had already failed', async () => {
      mockFlagsGet
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue(flags(LINKED_HABIT_ID));
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();
      expect(useWritingHabitLinkStore.getState().hydrated).toBe(false);

      act(() => result.current(RESULT));
      await flush();
      await flush();

      expect(mockFlagsGet).toHaveBeenCalledTimes(2);
      expect(mockCheckOff).toHaveBeenCalledTimes(1);
    });

    it('checks nothing off when the server answers that no habit is linked', async () => {
      const mountRead = held();
      mockFlagsGet.mockReturnValueOnce(mountRead.read);
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();

      act(() => result.current(RESULT));
      await act(async () => {
        mountRead.answer(flags(null));
        await mountRead.read;
      });
      await flush();

      expect(mockCheckOff).not.toHaveBeenCalled();
    });

    it('checks nothing off, and stops asking, when the second read fails too', async () => {
      mockFlagsGet.mockRejectedValue(new Error('offline'));
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();

      act(() => result.current(RESULT));
      await flush();
      await flush();
      await flush();

      expect(mockFlagsGet).toHaveBeenCalledTimes(2);
      expect(mockCheckOff).not.toHaveBeenCalled();
    });

    it('leaves it alone when the writer picks a habit after it ended (the pick is for the next one)', async () => {
      let answer!: (_flags: UiFlags) => void;
      mockFlagsGet.mockReturnValue(
        new Promise<UiFlags>((resolve) => {
          answer = resolve;
        }),
      );
      mockFlagsUpdate.mockResolvedValue(flags(LINKED_HABIT_ID));
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();
      act(() => result.current(RESULT));

      await act(async () => {
        await useWritingHabitLinkStore.getState().setLink(LINKED_HABIT_ID);
      });
      await act(async () => {
        answer(flags(null));
      });
      await flush();
      expect(mockCheckOff).not.toHaveBeenCalled();

      act(() => result.current({ ...RESULT }));
      expect(mockCheckOff).toHaveBeenCalledTimes(1);
    });

    it('counts it when the pick was already on its way as the session ended', async () => {
      mockFlagsGet.mockRejectedValueOnce(new Error('timed out'));
      let answerRead!: (_flags: UiFlags) => void;
      let answerPick!: (_flags: UiFlags) => void;
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();
      mockFlagsGet.mockReturnValue(
        new Promise<UiFlags>((resolve) => {
          answerRead = resolve;
        }),
      );
      mockFlagsUpdate.mockReturnValue(
        new Promise<UiFlags>((resolve) => {
          answerPick = resolve;
        }),
      );
      const pick = useWritingHabitLinkStore.getState().setLink(LINKED_HABIT_ID);
      act(() => result.current(RESULT));
      await act(async () => {
        answerPick(flags(LINKED_HABIT_ID));
        await pick;
        answerRead(flags(LINKED_HABIT_ID));
      });
      await flush();

      expect(mockCheckOff).toHaveBeenCalledTimes(1);
    });

    it('drops the session when the account changes before the link is known', async () => {
      const mountRead = held();
      mockFlagsGet.mockReturnValueOnce(mountRead.read).mockResolvedValue(flags(LINKED_HABIT_ID));
      const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
      await flush();

      act(() => result.current(RESULT));
      setActiveUser(2);
      await act(async () => {
        mountRead.answer(flags(LINKED_HABIT_ID));
        await mountRead.read;
      });
      await flush();
      await flush();

      expect(mockCheckOff).not.toHaveBeenCalled();
      setActiveUser(1);
    });
  });

  it.each([false, true])(
    'keeps logging authority but delivers a held view notice only while mounted (unmount: %s)',
    async (leavePage) => {
      mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockCheckOff.mockImplementationOnce(async (request) => {
        await held;
        if ((request.isCurrent as () => boolean)())
          (request.onLogged as (_message: string) => void)('Logged 20 minutes to Journaling');
      });
      const onLogged = jest.fn();
      const screen = renderHook(() => useLinkedHabitCheckOff(jest.fn(), onLogged), {
        wrapper: ({ children }) => <React.StrictMode>{children}</React.StrictMode>,
      });
      await flush();
      act(() => screen.result.current(RESULT));
      const isCurrent = mockCheckOff.mock.calls[0]![0].isCurrent as () => boolean;
      if (leavePage) screen.unmount();
      expect(isCurrent()).toBe(true);
      await act(async () => {
        release();
        await held;
      });
      expect(mockCheckOff).toHaveBeenCalledTimes(1);
      expect(onLogged).toHaveBeenCalledTimes(leavePage ? 0 : 1);
      if (!leavePage)
        expect(onLogged).toHaveBeenCalledWith({
          result: RESULT,
          message: 'Logged 20 minutes to Journaling',
        });
    },
  );

  it('does not revive queued work when the link changes away and back', async () => {
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
    const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
    await flush();
    act(() => result.current(RESULT));
    const isCurrent = mockCheckOff.mock.calls[0]![0].isCurrent as () => boolean;
    expect(isCurrent()).toBe(true);
    act(() => {
      useWritingHabitLinkStore.setState({ habitId: 43 });
      useWritingHabitLinkStore.setState({ habitId: LINKED_HABIT_ID });
    });
    expect(isCurrent()).toBe(false);
  });

  it('lands a held check-off exactly once across a proactive same-account renewal', async () => {
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const onLogged = jest.fn();
    mockCheckOff.mockImplementationOnce(async (request) => {
      await held;
      if ((request.isCurrent as () => boolean)())
        (request.onLogged as (_message: string) => void)('Logged once');
    });
    const screen = renderHook(() => useLinkedHabitCheckOff(jest.fn(), onLogged));
    await flush();
    act(() => screen.result.current(RESULT));

    mockToken = tokenFor('renewed');
    screen.rerender({});
    await act(async () => {
      release();
      await held;
    });

    expect(mockCheckOff).toHaveBeenCalledTimes(1);
    expect(onLogged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['same-owner reauthentication', () => beginAuthSession()],
    ['sign-out', () => setActiveUser(null)],
    ['account switch', () => setActiveUser(2)],
    [
      'A → B → A',
      () => {
        setActiveUser(2);
        setActiveUser(1);
      },
    ],
  ])('drops a held check-off after %s', async (_name, endSession) => {
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const onLogged = jest.fn();
    mockCheckOff.mockImplementationOnce(async (request) => {
      await held;
      if ((request.isCurrent as () => boolean)())
        (request.onLogged as (_message: string) => void)('Must stay dropped');
    });
    const screen = renderHook(() => useLinkedHabitCheckOff(jest.fn(), onLogged));
    await flush();
    act(() => screen.result.current(RESULT));

    endSession();
    await act(async () => {
      release();
      await held;
    });

    expect(onLogged).not.toHaveBeenCalled();
    setActiveUser(1);
  });

  it('does not dispatch an old render’s session after the account changes away and back', async () => {
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
    const { result } = renderHook(() => useLinkedHabitCheckOff(jest.fn()));
    await flush();
    const oldHandler = result.current;
    setActiveUser(2);
    setActiveUser(1);
    act(() => oldHandler(RESULT));
    expect(mockCheckOff).not.toHaveBeenCalled();
  });
});

const deps: EngineDeps = {
  now: () => Date.now(),
  setIntervalMs: (cb: () => void, ms: number): IntervalHandle => setInterval(cb, ms),
  clearIntervalMs: (handle: IntervalHandle): void => {
    clearInterval(handle);
  },
};

/** The page as ``EntryWritingSurfaces`` assembles it: practice record, then check-off. */
function Page({ launch }: { launch?: WritingSessionLaunch }): React.JSX.Element {
  const session = useQuickLaunchedSession(launch);
  const onSession = useLinkedHabitCheckOff(session.onSession, undefined, launch?.linkedHabitId);
  return (
    <WritingSessionSurface
      initialMinutes={session.initialMinutes}
      autoStart={session.autoStart}
      onSession={onSession}
      deps={deps}
    />
  );
}

describe('useLinkedHabitCheckOff — composed with the page’s own session handler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
    mockFlagsGet.mockResolvedValue(flags(LINKED_HABIT_ID));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('a quick-launched page records the practice AND checks the habit off', async () => {
    render(<Page launch={{ minutes: LAUNCH_MINUTES, userPracticeId: SELECTION_ID }} />);
    await flush();

    jest.setSystemTime(T0 + LAUNCH_MINUTES * MS_PER_MINUTE);
    act(() => {
      jest.advanceTimersByTime(TICK_MS);
    });

    expect(mockPracticeCreate).toHaveBeenCalledTimes(1);
    expect(mockCheckOff).toHaveBeenCalledTimes(1);
    expect(mockCheckOff.mock.calls[0]?.[0]).toMatchObject({
      habitId: LINKED_HABIT_ID,
      result: expect.objectContaining({ elapsedMs: LAUNCH_MINUTES * MS_PER_MINUTE }),
    });
  });

  it('an ordinary page stopped early still checks the habit off, and records no practice', async () => {
    const { getByTestId } = render(<Page />);
    await flush();

    fireEvent.press(getByTestId('writing-timer-start'));
    jest.setSystemTime(T0 + 5 * MS_PER_MINUTE);
    fireEvent.press(getByTestId('writing-timer-stop'));

    expect(mockPracticeCreate).not.toHaveBeenCalled();
    expect(mockCheckOff).toHaveBeenCalledTimes(1);
    expect(mockCheckOff.mock.calls[0]?.[0]).toMatchObject({
      result: expect.objectContaining({ elapsedMs: 5 * MS_PER_MINUTE }),
    });
  });
});
