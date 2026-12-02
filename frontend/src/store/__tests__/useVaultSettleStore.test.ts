/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import * as FileSystem from 'expo-file-system';

import { LLM_API_KEY_HEADER, resetLlmApiKey, setLlmApiKeyGetter } from '@/api';
import type { PickedDocument } from '@/features/Seed/pickSeedDocuments';
import { resetAllStores } from '@/store/registry';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';
import {
  SETTLE_FOLLOW_MAX_MS,
  SETTLE_POLL_INITIAL_MS,
  SETTLE_POLL_MAX_MS,
  SETTLED_VISIBLE_MS,
  settleDrainedRun,
  useVaultSettleStore,
} from '@/store/useVaultSettleStore';

/**
 * #3773: when the upload queue drains with something landed, the app asks the
 * server for the one vault pass that run is owed, then follows it quietly until
 * it settles.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

const BATCH = 'ab'.repeat(16);
const COMPLETE_PATH = '/corpus/import/complete';

type RunState = 'queued' | 'running' | 'completed' | 'stopped' | 'failed';

/** Whether a completed run's pass settled, as the server records it (#3867). */
type PassSettled = boolean | null;

function runBody(
  state: RunState,
  stopReason: string | null = null,
  passSettled: PassSettled = null,
) {
  return {
    run: {
      batch_id: BATCH,
      state,
      stop_reason: stopReason,
      landed: 2,
      pass_settled: state === 'completed' ? passSettled : null,
      started_at: '2026-11-20T09:00:00+00:00',
      finished_at: state === 'queued' || state === 'running' ? null : '2026-11-20T09:05:00+00:00',
    },
  };
}

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

function importReply() {
  return json(202, {
    destination: 'vault',
    stored: true,
    vault_status: 'accepted',
    vault_ref: null,
    tags: [],
    corpus_status: null,
    fragment_id: null,
    message: 'ok',
  });
}

/** Answer each settle read in turn with `states`, repeating the last; a completed pass settled unless said otherwise. */
function serve(
  states: RunState[],
  {
    pressStatus = 202,
    passSettled = true,
  }: { pressStatus?: number; passSettled?: PassSettled } = {},
): void {
  let reads = 0;
  mockFetch.mockImplementation((url: string, init: { method?: string }) => {
    if (url.endsWith('/corpus/import')) return importReply();
    if (url.endsWith(COMPLETE_PATH) && init.method === 'POST') {
      return pressStatus >= 400
        ? json(pressStatus, { detail: 'nope' })
        : json(202, runBody('running'));
    }
    const state = states[Math.min(reads, states.length - 1)] ?? 'running';
    reads += 1;
    return json(200, runBody(state, state === 'stopped' ? 'vault_unavailable' : null, passSettled));
  });
}

function presses(): unknown[] {
  return mockFetch.mock.calls
    .filter(([url, init]) => String(url).endsWith(COMPLETE_PATH) && init?.method === 'POST')
    .map(([, init]) => JSON.parse(init.body));
}

function reads(): number {
  return mockFetch.mock.calls.filter(
    ([url, init]) => String(url).includes(`${COMPLETE_PATH}/`) && init?.method !== 'POST',
  ).length;
}

function phase(): string {
  return useVaultSettleStore.getState().phase;
}

async function flush(ms = 0): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

function note(path: string): PickedDocument {
  return {
    name: path,
    uri: `file:///vault/${path}`,
    size: 64,
    seedable: true,
    source: { namespace: 'My Vault', relativePath: path },
  };
}

beforeEach(() => {
  jest.useFakeTimers();
  resetAllStores();
  mockFetch.mockReset();
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(64);
});

afterEach(() => {
  resetAllStores();
  jest.useRealTimers();
});

describe('the drain', () => {
  test('presses /corpus/import/complete once for the run that landed something', async () => {
    serve(['completed']);

    await useUploadQueueStore.getState().enqueue([note('a.md'), note('b.md')], 'personal');
    await flush();

    expect(presses()).toHaveLength(1);
    const [press] = presses() as { batch_id: string; landed: number }[];
    expect(press?.landed).toBe(2);
    expect(press?.batch_id).toBe(useUploadQueueStore.getState().lastDrain?.runId);
  });

  test('presses nothing when the run landed nothing', async () => {
    serve(['completed']);

    settleDrainedRun({ runId: BATCH, sent: 3, landed: 0 });
    await flush();

    expect(presses()).toEqual([]);
    expect(phase()).toBe('idle');
  });
});

describe('following the pass', () => {
  test('says it is settling, then settled, then goes quiet', async () => {
    serve(['running', 'completed']);

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush();
    expect(presses()).toEqual([{ batch_id: BATCH, landed: 2 }]);
    expect(phase()).toBe('settling');

    await flush(SETTLE_POLL_INITIAL_MS);
    expect(phase()).toBe('settling');
    await flush(SETTLE_POLL_INITIAL_MS * 2);
    expect(phase()).toBe('settled');

    await flush(SETTLED_VISIBLE_MS);
    expect(phase()).toBe('idle');
  });

  test('a vault out of reach is said as deferred, not as a failure', async () => {
    serve(['stopped']);

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_POLL_INITIAL_MS);

    expect(phase()).toBe('deferred');
  });

  test('a pass that ended with a stage unfinished is never said as settled (#3867)', async () => {
    serve(['running', 'completed'], { passSettled: false });

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_POLL_INITIAL_MS * 3);
    expect(phase()).toBe('unfinished');

    await flush(SETTLED_VISIBLE_MS);
    expect(phase()).toBe('unfinished');
  });

  test('a completed run that recorded no verdict on its pass is not said as settled', async () => {
    serve(['completed'], { passSettled: null });

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_POLL_INITIAL_MS);

    expect(phase()).toBe('unfinished');
  });

  test('stops following after a bounded time and leaves the rest to the notice (#3878)', async () => {
    serve(['running']);

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_FOLLOW_MAX_MS - SETTLE_POLL_MAX_MS);
    expect(phase()).toBe('settling');

    await flush(SETTLE_POLL_MAX_MS * 2);
    expect(phase()).toBe('idle');
    const readsWhenStopped = reads();
    expect(readsWhenStopped).toBeGreaterThan(0);

    await flush(SETTLE_FOLLOW_MAX_MS);
    expect(reads()).toBe(readsWhenStopped);
  });

  test('the bound is long enough for a small import to settle on screen', () => {
    expect(SETTLE_FOLLOW_MAX_MS).toBeGreaterThan(SETTLE_POLL_MAX_MS * 4);
  });

  test('a press the server refuses leaves nothing on screen', async () => {
    serve([], { pressStatus: 429 });

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_POLL_INITIAL_MS * 10);

    expect(phase()).toBe('idle');
  });

  test('signing out stops following', async () => {
    serve(['running']);

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush();
    resetAllStores();
    const callsAtReset = mockFetch.mock.calls.length;
    await flush(SETTLE_POLL_INITIAL_MS * 10);

    expect(phase()).toBe('idle');
    expect(mockFetch.mock.calls.length).toBe(callsAtReset);
  });

  test("a retry's drain presses its own batch and says settling until that pass ends (#3870)", async () => {
    const retryBatch = `${BATCH}-2`;
    let firstFinished = false;
    mockFetch.mockImplementation((url: string, init: { method?: string; body?: string }) => {
      const body = (batch: string, state: RunState) => ({
        run: { ...runBody(state, null, true).run, batch_id: batch },
      });
      if (init.method === 'POST') {
        const batch = (JSON.parse(init.body ?? '{}') as { batch_id: string }).batch_id;
        return json(202, body(batch, batch === BATCH && firstFinished ? 'completed' : 'running'));
      }
      const batch = String(url).split('/').pop() ?? '';
      return json(200, body(batch, batch === BATCH ? 'completed' : 'running'));
    });

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush(SETTLE_POLL_INITIAL_MS);
    expect(phase()).toBe('settled');
    firstFinished = true;

    settleDrainedRun({ runId: BATCH, drainId: retryBatch, sent: 1, landed: 1 });
    await flush();
    expect(presses()).toEqual([
      { batch_id: BATCH, landed: 2 },
      { batch_id: retryBatch, landed: 1 },
    ]);
    expect(phase()).toBe('settling');
    await flush(SETTLE_POLL_INITIAL_MS * 4);
    expect(phase()).toBe('settling');
    expect(useVaultSettleStore.getState().batchId).toBe(retryBatch);
  });

  test('a newer drain takes over from the one being followed', async () => {
    serve(['running']);

    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush();
    settleDrainedRun({ runId: 'cd'.repeat(16), sent: 1, landed: 1 });
    await flush();

    expect(useVaultSettleStore.getState().batchId).toBe('cd'.repeat(16));
  });
});

describe("the owner's key on the press (#3815)", () => {
  const KEY = 'sk-ant-api03-settle3815'; // pragma: allowlist secret

  function pressHeaders(): (Record<string, string> | undefined)[] {
    return mockFetch.mock.calls
      .filter(([url, init]) => String(url).endsWith(COMPLETE_PATH) && init?.method === 'POST')
      .map(([, init]) => init.headers as Record<string, string> | undefined);
  }

  beforeEach(() => {
    resetLlmApiKey();
    setLlmApiKeyGetter(() => KEY);
    serve(['completed']);
    const served = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init: { method?: string }) =>
      url.endsWith('/user/vault-key-vendors')
        ? json(200, { vendors: ['anthropic'] })
        : served?.(url, init),
    );
  });

  afterEach(() => {
    resetLlmApiKey();
    setLlmApiKeyGetter(null);
  });

  test('a run the owner said yes for presses with the key', async () => {
    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2, useKey: true });
    await flush();

    expect(pressHeaders().map((headers) => headers?.[LLM_API_KEY_HEADER])).toEqual([KEY]);
  });

  test('a run without a yes presses with no key', async () => {
    settleDrainedRun({ runId: BATCH, sent: 2, landed: 2 });
    await flush();

    expect(pressHeaders().map((headers) => headers?.[LLM_API_KEY_HEADER])).toEqual([undefined]);
  });
});
