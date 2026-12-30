/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, renderHook } from '@testing-library/react-native';
import * as FileSystem from 'expo-file-system';

import type { PickedDocument } from '../pickSeedDocuments';
import {
  BASE_VAULT_GAP_MS,
  MAX_VAULT_PAUSE_MS,
  PASS_RUNNING_GAP_MS,
  SLOW_VAULT_ANSWER_MS,
  VAULT_RECOVERY_PROBE_INTERVAL_MS,
} from '../seedBackpressure';
import { SEED_CATCHING_UP_PROGRESS_LINE, SEED_STATUS_LINES, seedProgressLine } from '../seedCopy';
import {
  MAX_SEED_VAULT_UNRESPONSIVE_WAITS,
  VAULT_UNRESPONSIVE_BASE_WAIT_MS,
  VAULT_UNRESPONSIVE_MAX_WAIT_MS,
  vaultUnresponsiveWaitMs,
} from '../seedUploadPacing';
import { useSeedRun } from '../useSeedRun';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * The 2026-11-29 incident, on the client. A vault starved of CPU stopped
 * answering uploads, the server said `vault_unresponsive`, and before #3852 the
 * run reported each such document failed and sent the next one at full pace.
 *
 * Pinned here, with fake timers throughout:
 *  - #3852: an unresponsive answer is backed off from, with the wait doubling
 *    each time and capped, and the *same* document goes again, on its own
 *    budget. Its row says the Corpus is catching up, never that it failed;
 *  - #3853: strained answers in a row pause the run, a cheap check resumes it,
 *    and the pace comes back gradually. A pause that never ends stops the run
 *    for now. Slow answers, and a pass going over the vault (#3855), widen the
 *    gap between sends.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

const CHECK_PATH = '/vault/connection/check';
const STEP_MS = 1_000;

type Answer = ReturnType<typeof answered>;

let importLog: { filename: string; at: number }[] = [];

function note(path: string): PickedDocument {
  const name = path.split('/').pop() ?? path;
  return {
    name,
    uri: `file:///vault/${path}`,
    size: 64,
    seedable: true,
    source: { namespace: 'My Vault', relativePath: path },
  };
}

function answered(body: Record<string, unknown>) {
  return Promise.resolve({
    ok: true,
    status: 202,
    json: () =>
      Promise.resolve({
        destination: 'vault',
        vault_ref: null,
        tags: [],
        corpus_status: null,
        fragment_id: null,
        message: 'ok',
        retry_after_seconds: null,
        ...body,
      }),
  });
}

function accepted(extra: Record<string, unknown> = {}): Answer {
  return answered({ stored: true, vault_status: 'accepted', ...extra });
}

function unresponsive(): Answer {
  return answered({ stored: false, vault_status: 'vault_unresponsive', retry_after_seconds: 15 });
}

function check(state: 'reachable' | 'unreachable') {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ state, checked_at: '2026-11-29T17:45:00Z' }),
  });
}

/** Serve imports from `importAnswer` and the paused run's check from `checkState`. */
function serve(
  importAnswer: (_filename: string) => Answer,
  checkState: () => 'reachable' | 'unreachable' = () => 'reachable',
): void {
  mockFetch.mockImplementation((url: string, init: { body: string }) => {
    if (String(url).endsWith(CHECK_PATH)) return check(checkState());
    const { filename } = JSON.parse(init.body) as { filename: string };
    importLog.push({ filename, at: Date.now() });
    return importAnswer(filename);
  });
}

function importTimes(): number[] {
  return importLog.map((entry) => entry.at);
}

function sentNames(): string[] {
  return importLog.map((entry) => entry.filename);
}

function checks(): number {
  return mockFetch.mock.calls.filter((call) => String(call[0]).endsWith(CHECK_PATH)).length;
}

function statuses(items: readonly { status: string }[]): string[] {
  return items.map((item) => item.status);
}

async function advance(ms = 0): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function advanceInSteps(totalMs: number): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += STEP_MS) await advance(STEP_MS);
}

beforeEach(() => {
  jest.useFakeTimers();
  useUploadQueueStore.getState().reset();
  mockFetch.mockReset();
  importLog = [];
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(64);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('a vault that never answered (#3852)', () => {
  test('is backed off from and the same document goes again, never called failed', async () => {
    let calls = 0;
    serve(() => {
      calls += 1;
      return calls === 1 ? unresponsive() : accepted();
    });
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md'), note('b.md')]);
    });
    await advance();

    expect(statuses(result.current.items)).toEqual(['vault_catching_up', 'queued']);
    expect(result.current.isCatchingUp).toBe(true);
    expect(result.current.tally.failed).toBe(0);
    expect(SEED_STATUS_LINES.vault_catching_up.toLowerCase()).not.toContain('fail');
    expect(seedProgressLine(result.current.tally, false, false, true)).toBe(
      SEED_CATCHING_UP_PROGRESS_LINE,
    );

    await advance(VAULT_UNRESPONSIVE_BASE_WAIT_MS - 1);
    expect(sentNames()).toEqual(['a.md']);
    await advance(1);
    await advanceInSteps(BASE_VAULT_GAP_MS);

    expect(sentNames()).toEqual(['a.md', 'a.md', 'b.md']);
    expect(statuses(result.current.items)).toEqual(['ingested', 'ingested']);
  });

  test('backs off longer each time, doubling up to the cap', () => {
    const waits = Array.from({ length: MAX_SEED_VAULT_UNRESPONSIVE_WAITS }, (_unused, taken) =>
      vaultUnresponsiveWaitMs(15, taken),
    );
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 120_000, 120_000]);
    expect(Math.max(...waits)).toBe(VAULT_UNRESPONSIVE_MAX_WAIT_MS);
    expect(vaultUnresponsiveWaitMs(90, 0)).toBe(90_000);
  });

  test('settles as vault_unresponsive once its own waits are spent, offered again', async () => {
    serve(() => unresponsive());
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md')]);
    });
    await advanceInSteps(60 * 60 * 1_000);

    expect(sentNames()).toHaveLength(MAX_SEED_VAULT_UNRESPONSIVE_WAITS + 1);
    expect(statuses(result.current.items)).toEqual(['vault_unresponsive']);
    expect(result.current.tally.unconfirmed).toBe(1);
    expect(result.current.retryableCount).toBe(1);
    expect(SEED_STATUS_LINES.vault_unresponsive.toLowerCase()).not.toContain('fail');
  });
});

describe('backpressure (#3853)', () => {
  test('strained answers in a row pause the run until a check finds the vault answering', async () => {
    let healthy = false;
    let calls = 0;
    serve(
      () => {
        calls += 1;
        return calls <= 3 ? unresponsive() : accepted();
      },
      () => (healthy ? 'reachable' : 'unreachable'),
    );
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md'), note('b.md')]);
    });
    // Three unresponsive answers (15 s and 30 s back-offs between them), the
    // third back-off of 60 s, and then the paused run's first check.
    await advanceInSteps(15_000 + 30_000 + 60_000 + VAULT_RECOVERY_PROBE_INTERVAL_MS);
    expect(sentNames()).toEqual(['a.md', 'a.md', 'a.md']);
    expect(checks()).toBeGreaterThan(0);
    expect(result.current.isCatchingUp).toBe(true);

    // Still unhealthy: nothing is sent, however long the pause runs.
    await advanceInSteps(3 * VAULT_RECOVERY_PROBE_INTERVAL_MS);
    expect(sentNames()).toHaveLength(3);

    healthy = true;
    await advanceInSteps(VAULT_RECOVERY_PROBE_INTERVAL_MS + 5 * 60_000);
    expect(sentNames()).toEqual(['a.md', 'a.md', 'a.md', 'a.md', 'b.md']);
    expect(statuses(result.current.items)).toEqual(['ingested', 'ingested']);
  });

  test('a pause the vault never ends stops the run for now, sending nothing more', async () => {
    serve(
      () => unresponsive(),
      () => 'unreachable',
    );
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md'), note('b.md'), note('c.md')]);
    });
    await advanceInSteps(
      15_000 + 30_000 + MAX_VAULT_PAUSE_MS + 2 * VAULT_RECOVERY_PROBE_INTERVAL_MS,
    );

    expect(sentNames()).toEqual(['a.md', 'a.md', 'a.md']);
    expect(statuses(result.current.items)).toEqual([
      'vault_unresponsive',
      'vault_unresponsive',
      'vault_unresponsive',
    ]);
    expect(result.current.isSending).toBe(false);
    expect(result.current.retryableCount).toBe(3);
  });

  test('a slow answer widens the gap before the next send', async () => {
    serve((filename) =>
      filename === 'a.md'
        ? new Promise<Awaited<Answer>>((resolve) => {
            setTimeout(() => {
              void accepted().then(resolve);
            }, SLOW_VAULT_ANSWER_MS + 1_000);
          })
        : accepted(),
    );
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md'), note('b.md')]);
    });
    await advanceInSteps(SLOW_VAULT_ANSWER_MS + 1_000 + BASE_VAULT_GAP_MS + 2_000);

    const [first, second] = importTimes();
    expect(second! - first!).toBeGreaterThanOrEqual(
      SLOW_VAULT_ANSWER_MS + 1_000 + BASE_VAULT_GAP_MS,
    );
    expect(statuses(result.current.items)).toEqual(['ingested', 'ingested']);
  });

  test('a run beside a pass going over the vault starts slow', async () => {
    serve(() => accepted({ vault_pass_running: true }));
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      void result.current.sendDocuments([note('a.md'), note('b.md')]);
    });
    await advance();
    expect(statuses(result.current.items)).toEqual(['ingested', 'vault_catching_up']);
    await advance(PASS_RUNNING_GAP_MS - 1);
    expect(sentNames()).toEqual(['a.md']);
    await advance(1);
    expect(sentNames()).toEqual(['a.md', 'b.md']);
  });
});
