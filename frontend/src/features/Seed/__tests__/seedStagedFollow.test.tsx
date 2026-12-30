/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, [VaultPipelineQuery?]>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return { ...actual, vault: { pipeline: (query?: VaultPipelineQuery) => mockPipeline(query) } };
});

import { act, render } from '@testing-library/react-native';
import React from 'react';

import {
  EMPTY_SEED_RUN,
  seedRunReducer,
  seedRunTally,
  type SeedEntry,
  type SeedRunState,
  type SettledSeedStatus,
} from '../seedRun';
import {
  SEED_STAGED_FOLLOW_INTERVAL_MS,
  stagedSeedOutcomes,
  useFollowStagedSeed,
} from '../seedStagedFollow';

import type { UploadReceipt, VaultPipeline, VaultPipelineQuery } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';
import { pipelineAnswer, receipt } from '@/testing/vaultPipelineFixtures';

/**
 * A staged document is followed to its job's end (#4073): once the server's
 * recovery loop writes the receipt the job earned, the row takes that outcome
 * and the run's counts follow it.
 */

/** The newest receipt the account held when a staged row was first read for. */
const BASELINE = 40;

function staged(id: string, name: string, storedAs?: string) {
  return storedAs === undefined ? { id, name } : { id, name, storedAs };
}

function newer(filename: string, overrides: Partial<UploadReceipt> = {}): UploadReceipt {
  return receipt({ id: BASELINE + 1, filename, ...overrides });
}

describe('which receipts settle a staged row', () => {
  const baselines = new Map([
    ['a', BASELINE],
    ['b', BASELINE],
  ]);

  test('a receipt written after the row was staged settles it at its outcome', () => {
    const receipts = [
      newer('on-attention.md'),
      receipt({ id: BASELINE + 2, filename: 'other.md', vault_status: 'degraded' }),
    ];
    expect(
      stagedSeedOutcomes(
        [staged('a', 'on-attention.md'), staged('b', 'other.md')],
        receipts,
        baselines,
      ),
    ).toEqual([
      { id: 'a', status: 'ingested' },
      { id: 'b', status: 'degraded' },
    ]);
  });

  test('a receipt of the same name from before the row was staged settles nothing', () => {
    const receipts = [receipt({ id: BASELINE, filename: 'on-attention.md' })];

    expect(stagedSeedOutcomes([staged('a', 'on-attention.md')], receipts, baselines)).toEqual([]);
  });

  test('a row with no baseline yet is never matched', () => {
    expect(
      stagedSeedOutcomes([staged('c', 'on-attention.md')], [newer('on-attention.md')], baselines),
    ).toEqual([]);
  });

  test('matches a folder row by its file name, and a kept-both row by the name it landed as', () => {
    const receipts = [
      newer('essay.md', { vault_status: 'unsupported_source' }),
      receipt({ id: BASELINE + 2, filename: 'notes (2).md' }),
    ];
    expect(
      stagedSeedOutcomes(
        [staged('a', 'Writing/drafts/essay.md'), staged('b', 'notes.md', 'notes (2).md')],
        receipts,
        baselines,
      ),
    ).toEqual([
      { id: 'a', status: 'unsupported_source' },
      { id: 'b', status: 'ingested' },
    ]);
  });

  test('claims nothing it cannot tell apart: two rows of one name, or two receipts', () => {
    const twoRows = stagedSeedOutcomes(
      [staged('a', 'one/essay.md'), staged('b', 'two/essay.md')],
      [newer('essay.md')],
      baselines,
    );
    const twoReceipts = stagedSeedOutcomes(
      [staged('a', 'essay.md')],
      [newer('essay.md'), receipt({ id: BASELINE + 2, filename: 'essay.md' })],
      baselines,
    );

    expect(twoRows).toEqual([]);
    expect(twoReceipts).toEqual([]);
  });

  test('a receipt status the run has no word for, or another destination’s, settles nothing', () => {
    const receipts = [
      newer('a.md', { vault_status: 'something_new' }),
      receipt({ id: BASELINE + 2, filename: 'b.md', destination: 'corpus' }),
    ];
    expect(
      stagedSeedOutcomes([staged('a', 'a.md'), staged('b', 'b.md')], receipts, baselines),
    ).toEqual([]);
  });
});

/** A run of two documents, both staged by a busy vault. */
function twoStaged(): SeedRunState {
  const entries: SeedEntry[] = [
    { id: 'seed-0', name: 'on-attention.md', status: 'queued' },
    { id: 'seed-1', name: 'later.md', status: 'queued' },
  ];
  const settle = (state: SeedRunState, id: string, status: SettledSeedStatus) =>
    seedRunReducer(state, { type: 'settle', id, status });
  const added = seedRunReducer(EMPTY_SEED_RUN, { type: 'add', entries });
  return settle(settle(added, 'seed-0', 'staged'), 'seed-1', 'staged');
}

const Follower = (): null => {
  useFollowStagedSeed();
  return null;
};

/** Let the pipeline reads already answered resolve. */
async function settleReads(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('following a run’s staged documents', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    setActiveUser(1);
    resetAllStores();
  });

  afterEach(() => {
    jest.useRealTimers();
    setActiveUser(null);
  });

  test('reads nothing while nothing is staged', () => {
    render(<Follower />);
    act(() => {
      jest.advanceTimersByTime(SEED_STAGED_FOLLOW_INTERVAL_MS * 2);
    });

    expect(mockPipeline).not.toHaveBeenCalled();
  });

  test('reads nothing while documents are still going over', () => {
    useUploadQueueStore.setState({ run: twoStaged(), isSending: true });
    render(<Follower />);

    expect(mockPipeline).not.toHaveBeenCalled();
  });

  test('once the job lands, the row and the run’s counts follow its receipt', async () => {
    const before = receipt({ id: BASELINE, filename: 'on-attention.md' });
    mockPipeline.mockResolvedValueOnce(pipelineAnswer({ recent_uploads: [before] }));
    useUploadQueueStore.setState({ run: twoStaged(), isSending: false });
    render(<Follower />);
    await settleReads();

    // The first read is the baseline: the old receipt of the same name is not it.
    expect(useUploadQueueStore.getState().run.items['seed-0']?.status).toBe('staged');
    expect(seedRunTally(useUploadQueueStore.getState().run).staged).toBe(2);

    mockPipeline.mockResolvedValueOnce(
      pipelineAnswer({ recent_uploads: [newer('on-attention.md'), before] }),
    );
    act(() => {
      jest.advanceTimersByTime(SEED_STAGED_FOLLOW_INTERVAL_MS);
    });
    await settleReads();

    const { run } = useUploadQueueStore.getState();
    expect(run.items['seed-0']?.status).toBe('ingested');
    expect(run.items['seed-1']?.status).toBe('staged');
    expect(seedRunTally(run)).toMatchObject({ total: 2, landed: 1, staged: 1, failed: 0 });
  });

  test('stops reading once nothing is staged any more', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ recent_uploads: [] }));
    useUploadQueueStore.setState({ run: twoStaged(), isSending: false });
    render(<Follower />);
    await settleReads();
    const reads = mockPipeline.mock.calls.length;

    act(() => {
      useUploadQueueStore.getState().followStaged([
        { id: 'seed-0', status: 'ingested' },
        { id: 'seed-1', status: 'degraded' },
      ]);
    });
    act(() => {
      jest.advanceTimersByTime(SEED_STAGED_FOLLOW_INTERVAL_MS * 2);
    });

    expect(mockPipeline.mock.calls.length).toBe(reads);
  });

  test('a failed read settles nothing and the next read tries again', async () => {
    mockPipeline.mockRejectedValueOnce(new Error('offline'));
    useUploadQueueStore.setState({ run: twoStaged(), isSending: false });
    render(<Follower />);
    await settleReads();

    expect(useUploadQueueStore.getState().run.items['seed-0']?.status).toBe('staged');

    mockPipeline.mockResolvedValueOnce(pipelineAnswer({ recent_uploads: [] }));
    act(() => {
      jest.advanceTimersByTime(SEED_STAGED_FOLLOW_INTERVAL_MS);
    });
    await settleReads();

    expect(mockPipeline).toHaveBeenCalledTimes(2);
  });
});
