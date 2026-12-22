/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NavigationContext } from '@react-navigation/native';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';

const ACCOUNT_A = 'x.eyJzdWIiOiIxIiwiZXhwIjo0MDAwMDAwMDAwfQ.y';
const ACCOUNT_B = 'x.eyJzdWIiOiIyIiwiZXhwIjo0MDAwMDAwMDAwfQ.y';
let mockToken: string = ACCOUNT_A;
interface Calendar {
  current_stage: number;
  program_started_at: string | null;
}
const STARTED: Calendar = { current_stage: 3, program_started_at: '2026-10-01T00:00:00Z' };
const mockCalendar = jest.fn<(_token?: string) => Promise<Calendar>>();
const mockProgress = jest.fn<(_stage: number, _token?: string) => Promise<CourseProgress>>();

jest.mock('@/api', () => ({
  captureSessionToken: () => mockToken,
  stages: { programCalendar: (token?: string) => mockCalendar(token) },
  course: { stageProgress: (stage: number, token?: string) => mockProgress(stage, token) },
}));
jest.mock('@/context/AuthContext', () => ({ useAuth: () => ({ token: mockToken }) }));

import { useReadingsSummary } from '../useReadingsSummary';

import type { CourseProgress } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { settle } from '@/testing/asyncSettle';
const progress = (read: number, total: number): CourseProgress => ({
  read_items: read,
  total_items: total,
  progress_percent: 0,
  next_unlock_day: null,
});

/** A screen the test can leave and come back to. */
function fakeScreen() {
  const listeners: Record<string, () => void> = {};
  const navigation = {
    isFocused: () => true,
    addListener: (event: string, listener: () => void) => {
      listeners[event] = listener;
      return () => undefined;
    },
  };
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <NavigationContext.Provider value={navigation as never}>{children}</NavigationContext.Provider>
  );
  const leaveAndReturn = () =>
    act(async () => {
      listeners.blur?.();
      listeners.focus?.();
    });
  return { wrapper, leaveAndReturn };
}

beforeEach(() => {
  mockToken = ACCOUNT_A;
  setActiveUser(1);
  mockCalendar.mockReset().mockResolvedValue(STARTED);
  mockProgress.mockReset().mockResolvedValue(progress(3, 12));
});
afterEach(() => {
  setActiveUser(null);
});

describe('useReadingsSummary', () => {
  it('counts the stage the server calls current', async () => {
    const { result } = renderHook(() => useReadingsSummary());
    expect(result.current).toEqual({ status: 'loading' });
    await settle();
    expect(mockCalendar).toHaveBeenCalledWith(ACCOUNT_A);
    expect(mockProgress).toHaveBeenCalledWith(3, ACCOUNT_A);
    expect(result.current).toEqual({
      status: 'ready',
      stageNumber: 3,
      readItems: 3,
      totalItems: 12,
    });
  });

  it('never sends the Course read that would start a program nobody began', async () => {
    mockCalendar.mockResolvedValue({ current_stage: 1, program_started_at: null });
    const { result } = renderHook(() => useReadingsSummary());
    await settle();
    expect(result.current).toEqual({ status: 'notStarted' });
    expect(mockProgress).not.toHaveBeenCalled();
  });

  it('is unavailable when the stage is locked', async () => {
    mockProgress.mockRejectedValue(Object.assign(new Error('locked'), { status: 403 }));
    const { result } = renderHook(() => useReadingsSummary());
    await settle();
    expect(result.current).toEqual({ status: 'unavailable' });
  });

  it('is unavailable when the calendar read fails', async () => {
    mockCalendar.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useReadingsSummary());
    await settle();
    expect(result.current).toEqual({ status: 'unavailable' });
    expect(mockProgress).not.toHaveBeenCalled();
  });

  it('reads again on return, keeping the last count up until the new one lands', async () => {
    const { wrapper, leaveAndReturn } = fakeScreen();
    const { result } = renderHook(() => useReadingsSummary(), { wrapper });
    await settle();
    let finish!: (_progress: CourseProgress) => void;
    mockProgress.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );

    await leaveAndReturn();
    expect(mockProgress).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ status: 'ready', readItems: 3 });

    await act(async () => finish(progress(4, 12)));
    expect(result.current).toMatchObject({ status: 'ready', readItems: 4 });
  });

  it('never shows one account’s count to the next', async () => {
    let finishA!: (_progress: CourseProgress) => void;
    mockProgress.mockReturnValueOnce(
      new Promise((resolve) => {
        finishA = resolve;
      }),
    );
    const { result, rerender } = renderHook(() => useReadingsSummary());
    await settle();

    mockProgress.mockResolvedValue(progress(1, 5));
    await act(async () => {
      setActiveUser(2);
      mockToken = ACCOUNT_B;
      rerender(undefined);
    });
    expect(result.current).toMatchObject({ readItems: 1, totalItems: 5 });

    await act(async () => finishA(progress(9, 12)));
    expect(result.current).toMatchObject({ readItems: 1, totalItems: 5 });
  });

  it('asks nothing while no credential matches the active account', async () => {
    mockToken = ACCOUNT_B;
    const { result } = renderHook(() => useReadingsSummary());
    await settle();
    expect(mockCalendar).not.toHaveBeenCalled();
    expect(result.current).toEqual({ status: 'loading' });
  });
});
