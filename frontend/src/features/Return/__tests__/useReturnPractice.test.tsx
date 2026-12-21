/* eslint-env jest */
/**
 * ``useReturnPractice`` (#3973): which week of a running Return the Practice
 * tab plays in place of the person's own practice — or none, and when the
 * tab may decide at all.
 */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';

import { useReturnPractice } from '../useReturnPractice';

import type { ReturnArc, ReturnWeek } from '@/api';
import type { UseMettaReturnOptions, UseMettaReturnResult } from '@/features/Return/useMettaReturn';

let mockRefreshKey = 0;
jest.mock('@/hooks/useFocusRefreshKey', () => ({
  useFocusRefreshKey: () => mockRefreshKey,
}));

let mockHabitsRing = true;
jest.mock('@/features/Depth/depthRings', () => ({
  useRingEnabled: (ring: string) => (ring === 'habits' ? mockHabitsRing : true),
}));

const mockUseMettaReturn = jest.fn<(_options?: UseMettaReturnOptions) => UseMettaReturnResult>();
jest.mock('@/features/Return/useMettaReturn', () => ({
  useMettaReturn: (options?: UseMettaReturnOptions) => mockUseMettaReturn(options),
}));

const WEEKS: ReturnWeek[] = [
  { week_number: 1, focus: 'self', title: 'Coming home to steady ground', framing: 'One.' },
  { week_number: 2, focus: 'benefactor', title: 'Someone who has held you', framing: 'Two.' },
];

function arc(overrides: Partial<ReturnArc> = {}): ReturnArc {
  return {
    started_at: '2026-12-01T00:00:00Z',
    paused: false,
    week: 2,
    focus: 'benefactor',
    complete: false,
    ...overrides,
  };
}

const resolved = (): Promise<void> => Promise.resolve();
const mockRecordSit = jest.fn((_startedAt: string, _endedAt: string) => Promise.resolve());

function metta(overrides: Partial<UseMettaReturnResult> = {}): UseMettaReturnResult {
  return {
    loaded: true,
    eligible: true,
    weeks: WEEKS,
    arc: null,
    satToday: false,
    offerVisible: false,
    offerDeclinable: false,
    triageVisible: false,
    triageDeferred: false,
    triagePending: false,
    triageError: null,
    releasedHabits: [],
    rescoreHabitIds: [],
    dismissOffer: resolved,
    start: resolved,
    pause: resolved,
    resume: resolved,
    leave: resolved,
    recordSit: mockRecordSit,
    relaunch: resolved,
    answerTriage: () => Promise.resolve(true),
    deferTriage: resolved,
    settleRescore: resolved,
    recommit: resolved,
    ...overrides,
  };
}

beforeEach(() => {
  mockUseMettaReturn.mockReset();
  mockRecordSit.mockClear();
  mockHabitsRing = true;
  mockRefreshKey = 0;
});

describe('useReturnPractice', () => {
  it("plays the running arc's week, as the server words it", () => {
    mockUseMettaReturn.mockReturnValue(metta({ arc: arc(), satToday: true }));
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.loaded).toBe(true);
    expect(result.current.week).toEqual(WEEKS[1]);
    expect(result.current.arc).toEqual(arc());
    expect(result.current.satToday).toBe(true);
  });

  it('keeps playing the week while the arc rests, as the card still offers the sit', () => {
    mockUseMettaReturn.mockReturnValue(metta({ arc: arc({ paused: true }) }));
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.week?.focus).toBe('benefactor');
    expect(result.current.arc?.paused).toBe(true);
  });

  it("falls back to the arc's own week and focus when the week list has not arrived", () => {
    mockUseMettaReturn.mockReturnValue(
      metta({ weeks: [], arc: arc({ week: 3, focus: 'stranger' }) }),
    );
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.week).toEqual({
      week_number: 3,
      focus: 'stranger',
      title: '',
      framing: '',
    });
  });

  it("plays nothing while no arc runs, so the person's own practice stays", () => {
    mockUseMettaReturn.mockReturnValue(metta());
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.week).toBeNull();
    expect(result.current.arc).toBeNull();
  });

  it('plays nothing once the arc has come full round', () => {
    mockUseMettaReturn.mockReturnValue(metta({ arc: arc({ week: 5, complete: true }) }));
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.week).toBeNull();
    expect(result.current.arc).toBeNull();
  });

  it('says it is not ready until the first read has settled', () => {
    mockUseMettaReturn.mockReturnValue(metta({ loaded: false }));
    const { result } = renderHook(() => useReturnPractice());
    expect(result.current.loaded).toBe(false);
  });

  it('notes a sit through the arc', async () => {
    mockUseMettaReturn.mockReturnValue(metta({ arc: arc() }));
    const { result } = renderHook(() => useReturnPractice());
    await result.current.recordSit('a', 'b');
    expect(mockRecordSit).toHaveBeenCalledWith('a', 'b');
  });

  it('re-reads the Return each time the tab regains focus', () => {
    mockUseMettaReturn.mockReturnValue(metta());
    mockRefreshKey = 4;
    renderHook(() => useReturnPractice());
    expect(mockUseMettaReturn).toHaveBeenCalledWith({ enabled: true, refreshKey: 4 });
  });

  it('never reads the Return while the habits ring is declined', () => {
    mockHabitsRing = false;
    mockUseMettaReturn.mockReturnValue(metta());
    renderHook(() => useReturnPractice());
    expect(mockUseMettaReturn).toHaveBeenCalledWith({ enabled: false, refreshKey: 0 });
  });
});
