/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

const mockPraxis = jest.fn<(_ask: { entryId: number }) => Promise<unknown>>();
jest.mock('@/api', () => ({
  vault: { praxis: (ask: { entryId: number }) => mockPraxis(ask) },
}));

import { ENTRY_PRAXIS_RETRY_DELAYS_MS, useEntryPraxis } from '../useEntryPraxis';

const PAGE = { praxis_id: 'praxis-0001', title: 'Rest first' };
const CAME = { vault_status: 'ok', vault_unreachable: false, pages: [PAGE] };
const BEHIND = { vault_status: 'unreachable', vault_unreachable: true, pages: [] };

/** Let the read in flight settle, then move the clock on by ``ms``. */
async function passTime(ms = 0): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

describe('useEntryPraxis (#4210)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPraxis.mockReset();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('asks for nothing until the entry is said to have pages', async () => {
    const { result } = renderHook(() => useEntryPraxis(7));
    await passTime(ENTRY_PRAXIS_RETRY_DELAYS_MS[0]);

    expect(mockPraxis).not.toHaveBeenCalled();
    expect(result.current.entryPraxis).toEqual({ pages: [], reach: 'ready' });
  });

  it("reads the entry's own pages", async () => {
    mockPraxis.mockResolvedValue(CAME);
    const { result } = renderHook(() => useEntryPraxis(7));
    act(() => result.current.askForPraxis(7));
    expect(result.current.entryPraxis.reach).toBe('loading');
    await passTime();

    expect(mockPraxis).toHaveBeenCalledWith({ entryId: 7 });
    expect(result.current.entryPraxis).toMatchObject({ pages: [PAGE], reach: 'ready' });
  });

  it('reads again on its own until a slow Corpus answers', async () => {
    mockPraxis
      .mockResolvedValueOnce(BEHIND)
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValue(CAME);
    const { result } = renderHook(() => useEntryPraxis(7));
    act(() => result.current.askForPraxis(7));
    await passTime(ENTRY_PRAXIS_RETRY_DELAYS_MS[0]);
    expect(result.current.entryPraxis.reach).toBe('loading');
    await passTime(ENTRY_PRAXIS_RETRY_DELAYS_MS[1]);

    expect(result.current.entryPraxis).toMatchObject({ pages: [PAGE], reach: 'ready' });
    expect(mockPraxis).toHaveBeenCalledTimes(3);
  });

  it('says it stopped once the waits run out, and asks no more', async () => {
    mockPraxis.mockResolvedValue(BEHIND);
    const { result } = renderHook(() => useEntryPraxis(7));
    act(() => result.current.askForPraxis(7));
    for (const delay of ENTRY_PRAXIS_RETRY_DELAYS_MS) await passTime(delay);
    expect(result.current.entryPraxis.reach).toBe('stopped');
    await passTime(10 * 60_000);

    expect(mockPraxis).toHaveBeenCalledTimes(ENTRY_PRAXIS_RETRY_DELAYS_MS.length + 1);
  });

  it('takes a refusal as the last word', async () => {
    mockPraxis.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    const { result } = renderHook(() => useEntryPraxis(7));
    act(() => result.current.askForPraxis(7));
    await passTime(ENTRY_PRAXIS_RETRY_DELAYS_MS[0]);

    expect(result.current.entryPraxis).toMatchObject({ pages: [], reach: 'ready' });
    expect(mockPraxis).toHaveBeenCalledTimes(1);
  });

  it("never shows one entry's pages on another, and stops asking for them", async () => {
    mockPraxis.mockResolvedValue(BEHIND);
    const { result, rerender } = renderHook(({ id }: { id: number }) => useEntryPraxis(id), {
      initialProps: { id: 7 },
    });
    act(() => result.current.askForPraxis(7));
    await passTime();
    rerender({ id: 8 });
    await passTime(ENTRY_PRAXIS_RETRY_DELAYS_MS[0]);

    expect(result.current.entryPraxis).toEqual({ pages: [], reach: 'ready' });
    expect(mockPraxis).toHaveBeenCalledTimes(1);
  });

  it('keeps the pages on the screen while a later pass asks again', async () => {
    mockPraxis.mockResolvedValueOnce(CAME).mockResolvedValue(BEHIND);
    const { result } = renderHook(() => useEntryPraxis(7));
    act(() => result.current.askForPraxis(7));
    await passTime();
    act(() => result.current.askForPraxis(7));
    await passTime();

    expect(result.current.entryPraxis).toMatchObject({ pages: [PAGE], reach: 'loading' });
  });
});
