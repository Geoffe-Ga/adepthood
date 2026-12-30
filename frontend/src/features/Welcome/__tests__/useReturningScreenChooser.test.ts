import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { useReturningScreenChooser } from '../useReturningScreenChooser';

import type { DepthPreferences } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

jest.mock('@/api', () => ({
  depthPreferences: { get: jest.fn(), update: jest.fn() },
}));

jest.mock('@/storage/depthPreferencesStorage', () => ({
  loadCachedDepthPreferences: jest.fn(() => Promise.resolve(null)),
  saveCachedDepthPreferences: jest.fn(() => Promise.resolve()),
  clearCachedDepthPreferences: jest.fn(() => Promise.resolve()),
}));

const mockApi = jest.requireMock('@/api') as {
  depthPreferences: { get: jest.Mock<(token?: string) => Promise<DepthPreferences>> };
};

const COURSE_OFF: DepthPreferences = {
  enable_habits: true,
  enable_practices: true,
  enable_course: false,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  useDepthPreferencesStore.getState().reset();
});

describe('useReturningScreenChooser', () => {
  it('skips without reading anything when the account has already seen the chooser', () => {
    const { result } = renderHook(() => useReturningScreenChooser('tok', false));

    expect(result.current).toBe('skip');
    expect(mockApi.depthPreferences.get).not.toHaveBeenCalled();
  });

  it('skips when there is no session token to read with', () => {
    const { result } = renderHook(() => useReturningScreenChooser(null, true));

    expect(result.current).toBe('skip');
  });

  it('waits for the account’s choices, then shows the chooser seeded with them', async () => {
    let answer!: (_prefs: DepthPreferences) => void;
    mockApi.depthPreferences.get.mockReturnValueOnce(
      new Promise<DepthPreferences>((resolve) => {
        answer = resolve;
      }),
    );
    const { result } = renderHook(() => useReturningScreenChooser('tok', true));
    expect(result.current).toBe('pending');

    await act(async () => {
      answer(COURSE_OFF);
    });

    expect(result.current).toBe('show');
    expect(useDepthPreferencesStore.getState().enable_course).toBe(false);
    expect(mockApi.depthPreferences.get).toHaveBeenCalledWith('tok');
  });

  it('skips this session when the choices cannot be read', async () => {
    mockApi.depthPreferences.get.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useReturningScreenChooser('tok', true));

    await waitFor(() => expect(result.current).toBe('skip'));
  });

  it('stays skipped when a later read succeeds, so the shell is never swapped out', async () => {
    mockApi.depthPreferences.get.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useReturningScreenChooser('tok', true));
    await waitFor(() => expect(result.current).toBe('skip'));

    mockApi.depthPreferences.get.mockResolvedValueOnce(COURSE_OFF);
    await act(async () => {
      await useDepthPreferencesStore.getState().load('tok');
    });

    expect(result.current).toBe('skip');
  });
});
