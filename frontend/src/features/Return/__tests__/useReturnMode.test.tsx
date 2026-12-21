/* eslint-env jest */
/**
 * ``useReturnMode`` (#3950): the one state behind the Settings switch and the
 * Map's Return entry. Both read ``useMettaReturn`` — never a second arc store —
 * and neither is gated on a contraction or a set-aside offer.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

import { RETURN_START_ERROR } from '../returnCopy';
import { RETURN_LEAVE_ERROR } from '../returnModeCopy';
import type { UseMettaReturnOptions, UseMettaReturnResult } from '../useMettaReturn';
import { useReturnMode } from '../useReturnMode';

import type { ReturnArc, ReturnWeek } from '@/api';

const WEEKS: ReturnWeek[] = [
  { week_number: 1, focus: 'self', title: 'Coming home to steady ground', framing: 'f1' },
  { week_number: 2, focus: 'benefactor', title: 'Someone who has held you', framing: 'f2' },
];
const ARC: ReturnArc = {
  started_at: '2026-12-01T00:00:00Z',
  paused: false,
  week: 2,
  focus: 'benefactor',
  complete: false,
  last_sat_on: null,
};

const mockStart = jest.fn<() => Promise<void>>();
const mockLeave = jest.fn<() => Promise<void>>();
let mockHabitsOn = true;
let mockRefreshKey = 0;
let mockReturn: Partial<UseMettaReturnResult> = {};
const mockOptions: UseMettaReturnOptions[] = [];

jest.mock('../useMettaReturn', () => ({
  useMettaReturn: (options: UseMettaReturnOptions) => {
    mockOptions.push(options);
    return {
      eligible: true,
      weeks: WEEKS,
      arc: null,
      // A contraction is never seen and the offer was set aside: neither gates
      // a Return chosen on purpose.
      offerVisible: false,
      offerDeclinable: false,
      start: mockStart,
      leave: mockLeave,
      ...mockReturn,
    };
  },
}));
jest.mock('@/features/Depth/depthRings', () => ({
  useRingEnabled: (ring: string) => (ring === 'habits' ? mockHabitsOn : true),
}));
jest.mock('@/hooks/useFocusRefreshKey', () => ({
  useFocusRefreshKey: () => mockRefreshKey,
}));

beforeEach(() => {
  mockStart.mockReset().mockResolvedValue(undefined);
  mockLeave.mockReset().mockResolvedValue(undefined);
  mockHabitsOn = true;
  mockRefreshKey = 0;
  mockReturn = {};
  mockOptions.length = 0;
});

describe('useReturnMode (#3950)', () => {
  it('reads the shared Return state, refreshed on focus and skipped while habits are declined', () => {
    mockRefreshKey = 3;
    renderHook(() => useReturnMode());
    expect(mockOptions.at(-1)).toEqual({ enabled: true, refreshKey: 3 });
    mockHabitsOn = false;
    const { result } = renderHook(() => useReturnMode());
    expect(mockOptions.at(-1)).toEqual({ enabled: false, refreshKey: 3 });
    expect(result.current.shown).toBe(false);
  });

  it('can begin whenever eligible with no arc, even with no contraction and a set-aside offer', () => {
    const { result } = renderHook(() => useReturnMode());
    expect(result.current.shown).toBe(true);
    expect(result.current.canBegin).toBe(true);
    expect(result.current.weekLine).toBeNull();
  });

  it('cannot begin while ineligible', () => {
    mockReturn = { eligible: false };
    const { result } = renderHook(() => useReturnMode());
    expect(result.current.canBegin).toBe(false);
    act(() => result.current.askToBegin());
    expect(result.current.confirming).toBeNull();
  });

  it("names the running arc's week by the server's own title", () => {
    mockReturn = { arc: ARC };
    const { result } = renderHook(() => useReturnMode());
    expect(result.current.canBegin).toBe(false);
    expect(result.current.weekLine).toBe('Week 2 · Someone who has held you');
    mockReturn = { arc: { ...ARC, paused: true } };
    const paused = renderHook(() => useReturnMode());
    expect(paused.result.current.weekLine).toBe('Week 2 · Someone who has held you · paused');
  });

  it('begins only after the confirm, and cancelling changes nothing', async () => {
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToBegin());
    expect(result.current.confirming).toBe('begin');
    act(() => result.current.cancel());
    expect(result.current.confirming).toBeNull();
    expect(mockStart).not.toHaveBeenCalled();

    act(() => result.current.askToBegin());
    await act(() => result.current.confirmBegin());
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(result.current.confirming).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('a begin that fails says nothing changed', async () => {
    mockStart.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToBegin());
    await act(() => result.current.confirmBegin());
    expect(result.current.error).toBe(RETURN_START_ERROR);
    expect(result.current.confirming).toBeNull();
  });

  it('leaves only after its own confirm, and cancelling changes nothing', async () => {
    mockReturn = { arc: ARC };
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToLeave());
    expect(result.current.confirming).toBe('leave');
    act(() => result.current.cancel());
    expect(mockLeave).not.toHaveBeenCalled();

    act(() => result.current.askToLeave());
    await act(() => result.current.confirmLeave());
    expect(mockLeave).toHaveBeenCalledTimes(1);
    expect(result.current.confirming).toBeNull();
  });

  it('cannot ask to leave with no arc running', () => {
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToLeave());
    expect(result.current.confirming).toBeNull();
  });

  it('a leave that fails says nothing changed, and a later ask clears the line', async () => {
    mockReturn = { arc: ARC };
    mockLeave.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToLeave());
    await act(() => result.current.confirmLeave());
    expect(result.current.error).toBe(RETURN_LEAVE_ERROR);
    act(() => result.current.askToLeave());
    expect(result.current.error).toBeNull();
  });

  it('a second confirm while one is in flight is ignored', async () => {
    let finish: () => void = () => undefined;
    mockStart.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() => useReturnMode());
    act(() => result.current.askToBegin());
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.confirmBegin();
    });
    expect(result.current.pending).toBe(true);
    await act(() => result.current.confirmBegin());
    expect(mockStart).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
      await first;
    });
    expect(result.current.pending).toBe(false);
  });
});
