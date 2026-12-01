/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, [VaultPipelineQuery?]>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return { ...actual, vault: { pipeline: (query?: VaultPipelineQuery) => mockPipeline(query) } };
});

import { act, renderHook } from '@testing-library/react-native';

import {
  loadOlderVaultReceipts,
  loadVaultReceiptsFor,
  refreshVaultPipeline,
  useOlderVaultReceipts,
  useVaultPipeline,
  VAULT_RECEIPT_PAGE_SIZE,
} from '../useVaultPipeline';

import type { VaultPipeline, VaultPipelineQuery } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer, receipt } from '@/testing/vaultPipelineFixtures';

/**
 * The dashboard read the "Your vault" screen and the Seed run's rows share
 * (#3776), held to the account it was read for.
 */

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  setActiveUser(null);
});

describe('the shared dashboard read', () => {
  test('publishes an answer, and keeps it when a later read fails', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    expect(result.current).toEqual({ answer: null, failed: false });

    const answer = pipelineAnswer();
    mockPipeline.mockResolvedValueOnce(answer);
    await act(async () => {
      await expect(refreshVaultPipeline()).resolves.toBe(true);
    });
    expect(result.current).toEqual({ answer, failed: false });

    mockPipeline.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await expect(refreshVaultPipeline()).resolves.toBe(false);
    });
    expect(result.current).toEqual({ answer, failed: true });
  });

  test('an account boundary clears the answer', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(pipelineAnswer());
    await act(async () => {
      await refreshVaultPipeline();
    });

    act(() => {
      resetAllStores();
    });

    expect(result.current).toEqual({ answer: null, failed: false });
  });

  test('an answer that arrives for an account no longer here is dropped', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    let finish: (value: VaultPipeline) => void = () => undefined;
    mockPipeline.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let landed: Promise<boolean> = Promise.resolve(true);
    act(() => {
      landed = refreshVaultPipeline();
    });
    act(() => {
      resetAllStores();
    });

    await act(async () => {
      finish(pipelineAnswer());
      await expect(landed).resolves.toBe(false);
    });

    expect(result.current.answer).toBeNull();
  });

  test('a failure for an account no longer here is dropped too', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    let fail: (reason: Error) => void = () => undefined;
    mockPipeline.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    let landed: Promise<boolean> = Promise.resolve(true);
    act(() => {
      landed = refreshVaultPipeline();
    });
    act(() => {
      resetAllStores();
    });

    await act(async () => {
      fail(new Error('gone'));
      await expect(landed).resolves.toBe(false);
    });

    expect(result.current.failed).toBe(false);
  });
});

/** An answer whose receipts are ``ids`` (newest first), named ``f<id>.md``, and its cursor. */
function page(ids: readonly number[], nextBefore: number | null): VaultPipeline {
  return pipelineAnswer({
    recent_uploads: ids.map((id) => receipt({ id, filename: `f${String(id)}.md` })),
    next_before: nextBefore,
  });
}

function heldIds(answer: VaultPipeline | null): number[] {
  return (answer?.recent_uploads ?? []).map((held) => held.id);
}

describe('paging through every receipt (#3883)', () => {
  test('an older page is asked for by the cursor and joins the end of the list', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });

    mockPipeline.mockResolvedValueOnce(page([3, 2], null));
    await act(async () => {
      await expect(loadOlderVaultReceipts()).resolves.toBe(true);
    });

    expect(mockPipeline).toHaveBeenLastCalledWith({ before: 4 });
    expect(heldIds(result.current.answer)).toEqual([5, 4, 3, 2]);
    expect(result.current.answer?.next_before).toBeNull();
  });

  test('with no older page there is nothing to ask for', async () => {
    mockPipeline.mockResolvedValueOnce(page([2, 1], null));
    await act(async () => {
      await refreshVaultPipeline();
    });

    await act(async () => {
      await expect(loadOlderVaultReceipts()).resolves.toBe(false);
    });

    expect(mockPipeline).toHaveBeenCalledTimes(1);
  });

  test('a later read of the newest page keeps the older pages it reaches', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });
    mockPipeline.mockResolvedValueOnce(page([3, 2], 2));
    await act(async () => {
      await loadOlderVaultReceipts();
    });

    mockPipeline.mockResolvedValueOnce(page([6, 5], 5));
    await act(async () => {
      await refreshVaultPipeline();
    });

    expect(heldIds(result.current.answer)).toEqual([6, 5, 4, 3, 2]);
    expect(result.current.answer?.next_before).toBe(2);
  });

  test('a newest page that no longer reaches the list starts it over, leaving no gap', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });

    mockPipeline.mockResolvedValueOnce(page([9, 8], 8));
    await act(async () => {
      await refreshVaultPipeline();
    });

    expect(heldIds(result.current.answer)).toEqual([9, 8]);
    expect(result.current.answer?.next_before).toBe(8);
  });

  test('an older page that fails says so and keeps the list; the next try clears it', async () => {
    const { result } = renderHook(() => ({
      pipeline: useVaultPipeline(),
      older: useOlderVaultReceipts(),
    }));
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });

    mockPipeline.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await expect(loadOlderVaultReceipts()).resolves.toBe(false);
    });
    expect(result.current.older).toEqual({ loading: false, failed: true });
    expect(heldIds(result.current.pipeline.answer)).toEqual([5, 4]);

    mockPipeline.mockResolvedValueOnce(page([3], null));
    await act(async () => {
      await loadOlderVaultReceipts();
    });
    expect(result.current.older).toEqual({ loading: false, failed: false });
    expect(heldIds(result.current.pipeline.answer)).toEqual([5, 4, 3]);
  });

  test('an older page that lands after the account changed is dropped', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });
    let finish: (value: VaultPipeline) => void = () => undefined;
    mockPipeline.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let landed: Promise<boolean> = Promise.resolve(true);
    act(() => {
      landed = loadOlderVaultReceipts();
    });
    act(() => {
      resetAllStores();
    });

    await act(async () => {
      finish(page([3, 2], null));
      await expect(landed).resolves.toBe(false);
    });

    expect(result.current.answer).toBeNull();
  });

  test('an older page that lands after the list started over is not spliced onto it', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([5, 4], 4));
    await act(async () => {
      await refreshVaultPipeline();
    });
    let finish: (value: VaultPipeline) => void = () => undefined;
    mockPipeline.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let landed: Promise<boolean> = Promise.resolve(true);
    act(() => {
      landed = loadOlderVaultReceipts();
    });
    mockPipeline.mockResolvedValueOnce(page([9, 8], 8));
    await act(async () => {
      await refreshVaultPipeline();
    });

    await act(async () => {
      finish(page([3, 2], null));
      await expect(landed).resolves.toBe(false);
    });

    expect(heldIds(result.current.answer)).toEqual([9, 8]);
  });
});

describe('finding a Seed run’s receipts past the newest page (#3883)', () => {
  test('pages back until every name has a receipt, and no further', async () => {
    const { result } = renderHook(() => useVaultPipeline());
    mockPipeline.mockResolvedValueOnce(page([6, 5], 5));
    await act(async () => {
      await refreshVaultPipeline();
    });
    mockPipeline.mockResolvedValueOnce(page([4, 3], 3));
    mockPipeline.mockResolvedValueOnce(page([2, 1], null));

    await act(async () => {
      await loadVaultReceiptsFor(['f6.md', 'Notes/f4.md']);
    });

    expect(mockPipeline).toHaveBeenCalledTimes(2);
    expect(heldIds(result.current.answer)).toEqual([6, 5, 4, 3]);
  });

  test('asks for nothing when every name is already held', async () => {
    mockPipeline.mockResolvedValueOnce(page([6, 5], 5));
    await act(async () => {
      await refreshVaultPipeline();
    });

    await act(async () => {
      await loadVaultReceiptsFor(['f5.md']);
    });

    expect(mockPipeline).toHaveBeenCalledTimes(1);
  });

  test('stops at the pages a run of that size can fill, never walking the whole account', async () => {
    mockPipeline.mockResolvedValueOnce(page([100], 100));
    await act(async () => {
      await refreshVaultPipeline();
    });
    mockPipeline.mockImplementation((query) =>
      Promise.resolve(page([(query?.before ?? 1) - 1], (query?.before ?? 1) - 1)),
    );
    const names = Array.from(
      { length: VAULT_RECEIPT_PAGE_SIZE + 1 },
      (_n, index) => `x${String(index)}.md`,
    );

    await act(async () => {
      await loadVaultReceiptsFor(names);
    });

    // A run of 101 spans at most three pages of 100: the one held, and two more.
    expect(mockPipeline).toHaveBeenCalledTimes(1 + 2);
  });

  test('stops when an older page fails', async () => {
    mockPipeline.mockResolvedValueOnce(page([6, 5], 5));
    await act(async () => {
      await refreshVaultPipeline();
    });
    mockPipeline.mockRejectedValueOnce(new Error('offline'));

    await act(async () => {
      await loadVaultReceiptsFor(['missing.md']);
    });

    expect(mockPipeline).toHaveBeenCalledTimes(2);
  });
});
