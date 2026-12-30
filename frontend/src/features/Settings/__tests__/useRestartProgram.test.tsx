/* eslint-env jest */
/**
 * ``useRestartProgram`` (#3954): the Settings Restart asks once, restarts on
 * accept, and hands straight on to Energy Scaffolding when the habits ring is
 * kept, or to the Map when it is not. A refused restart keeps the confirm open
 * with its error and moves nowhere.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

import { RESTART_ERROR } from '@/features/Settings/restartProgramCopy';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));
jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ userTimezone: 'Pacific/Kiritimati' }),
}));

const mockRestartProgram = jest.fn<(_token: string, _tz: string | null) => Promise<void>>();
jest.mock('@/features/Map/services/stageService', () => ({
  stageService: {
    restartProgram: (token: string, tz: string | null) => mockRestartProgram(token, tz),
  },
}));

interface Session {
  token: string;
  owner: number;
  generation: number;
  session: number;
  current: () => boolean;
}
let mockSession: Session | null = null;
jest.mock('@/features/Course/courseSession', () => ({
  captureCourseSession: () => mockSession,
}));

let mockHabitsEnabled = true;
let mockMapEnabled = true;
jest.mock('@/store/useDepthPreferencesStore', () => ({
  useDepthPreferencesStore: {
    getState: () => ({
      enable_journal: true,
      enable_prompts: true,
      enable_habits: mockHabitsEnabled,
      enable_practices: true,
      enable_course: true,
      enable_map: mockMapEnabled,
    }),
  },
}));

const { useRestartProgram } = require('@/features/Settings/useRestartProgram');

function session(current = true): Session {
  return { token: 'tok', owner: 7, generation: 3, session: 11, current: () => current };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSession = session();
  mockHabitsEnabled = true;
  mockRestartProgram.mockResolvedValue(undefined);
});

describe('useRestartProgram (#3954)', () => {
  it('asking opens the confirm and restarts nothing', () => {
    const { result } = renderHook(() => useRestartProgram());
    expect(result.current.open).toBe(false);
    act(() => result.current.ask());
    expect(result.current.open).toBe(true);
    expect(mockRestartProgram).not.toHaveBeenCalled();
  });

  it('cancelling closes it with nothing sent', () => {
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());
    act(() => result.current.cancel());
    expect(result.current.open).toBe(false);
    expect(mockRestartProgram).not.toHaveBeenCalled();
  });

  it('accepting restarts in the account zone and opens Energy Scaffolding for this session', async () => {
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    await act(async () => {
      await result.current.confirm();
    });

    expect(mockRestartProgram).toHaveBeenCalledWith('tok', 'Pacific/Kiritimati');
    expect(result.current.open).toBe(false);
    expect(mockNavigate).toHaveBeenCalledWith('Tabs', {
      screen: 'Habits',
      params: {
        onboardingIntent: 'energy-scaffolding',
        onboardingOwner: 7,
        onboardingGeneration: 3,
        onboardingSession: 11,
      },
    });
  });

  it('with the habits ring declined it lands on the Map instead', async () => {
    mockHabitsEnabled = false;
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    await act(async () => {
      await result.current.confirm();
    });

    expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Map' });
  });

  it('with habits declined and the Map turned off it lands on the first screen kept (#4017)', async () => {
    mockHabitsEnabled = false;
    mockMapEnabled = false;
    try {
      const { result } = renderHook(() => useRestartProgram());
      act(() => result.current.ask());

      await act(async () => {
        await result.current.confirm();
      });

      expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Journal' });
    } finally {
      mockMapEnabled = true;
    }
  });

  it('a session that ended while it was on its way goes nowhere', async () => {
    mockSession = session(false);
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    await act(async () => {
      await result.current.confirm();
    });

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('a refused restart keeps the confirm open with its error and goes nowhere', async () => {
    mockRestartProgram.mockRejectedValueOnce(new Error('500'));
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    await act(async () => {
      await result.current.confirm();
    });

    expect(result.current.open).toBe(true);
    expect(result.current.pending).toBe(false);
    expect(result.current.error).toBe(RESTART_ERROR);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('with no signed-in session it says so and sends nothing', async () => {
    mockSession = null;
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    await act(async () => {
      await result.current.confirm();
    });

    expect(mockRestartProgram).not.toHaveBeenCalled();
    expect(result.current.error).toBe(RESTART_ERROR);
  });

  it('a second accept while one is on its way sends nothing more', async () => {
    let finish: () => void = () => undefined;
    mockRestartProgram.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());

    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.confirm();
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      await result.current.confirm();
    });
    await act(async () => {
      finish();
      await first;
    });

    expect(mockRestartProgram).toHaveBeenCalledTimes(1);
  });

  it('asking again clears a stale error', async () => {
    mockRestartProgram.mockRejectedValueOnce(new Error('500'));
    const { result } = renderHook(() => useRestartProgram());
    act(() => result.current.ask());
    await act(async () => {
      await result.current.confirm();
    });
    act(() => result.current.cancel());
    act(() => result.current.ask());
    expect(result.current.error).toBeNull();
  });
});
