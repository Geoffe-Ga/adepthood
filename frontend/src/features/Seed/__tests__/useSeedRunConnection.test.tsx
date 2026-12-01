/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, renderHook } from '@testing-library/react-native';
import * as FileSystem from 'expo-file-system';

import type { PickedDocument } from '../pickSeedDocuments';
import { VAULT_RECOVERY_PROBE_INTERVAL_MS } from '../seedBackpressure';
import { CONNECTION_FAILURES_TO_PAUSE, CONNECTION_RECHECK_MS } from '../seedConnection';
import {
  SEED_CONNECTION_PROGRESS_LINE,
  SEED_SESSION_PROGRESS_LINE,
  SEED_STATUS_LINES,
  seedProgressLine,
} from '../seedCopy';
import { useSeedRun } from '../useSeedRun';

import { setNetworkOnlineGetter } from '@/api/networkSignal';
import { beginAuthSession, installSessionTokenGetter } from '@/api/sessionToken';
import { MAX_SEED_RETRIES_PER_DOCUMENT, useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * One connectivity blip is a pause of the run, not fifty failures (#3868).
 *
 * Every scenario drops the connection after document 3 of 50, with fake timers
 * throughout: the device going offline, the relay failing fast, and the session
 * ending. In each the documents behind the pause stay queued, nothing spends a
 * retry, and the run carries on from where it paused by itself.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

const CHECK_PATH = '/vault/connection/check';
const STEP_MS = 1_000;
const DOCUMENT_COUNT = 50;
const LANDED_BEFORE_THE_BLIP = 3;
/** Long enough for the pacer to send all fifty: the upload limit is 20 a minute. */
const WHOLE_RUN_MS = 5 * 60 * 1_000;
/** A blip that lasts a while, measured in recovery checks. */
const BLIP_MS = 10 * VAULT_RECOVERY_PROBE_INTERVAL_MS;
const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_BAD_GATEWAY = 502;

type Reply = Promise<unknown>;

let importLog: string[] = [];
let online = true;
/** A document the server drops whatever else is going on. */
let alwaysDropped: string | null = null;
/** Whether the device goes offline the moment document 3 lands. */
let offlineAfterThree = false;

function note(index: number): PickedDocument {
  const path = `Notes/note-${String(index).padStart(2, '0')}.md`;
  return {
    name: path.split('/').pop() ?? path,
    uri: `file:///vault/${path}`,
    size: 64,
    seedable: true,
    source: { namespace: 'My Vault', relativePath: path },
  };
}

function fiftyNotes(): PickedDocument[] {
  return Array.from({ length: DOCUMENT_COUNT }, (_unused, index) => note(index));
}

function accepted(): Reply {
  return Promise.resolve({
    ok: true,
    status: HTTP_ACCEPTED,
    json: () =>
      Promise.resolve({
        destination: 'vault',
        stored: true,
        vault_status: 'accepted',
        vault_ref: null,
        tags: [],
        corpus_status: null,
        fragment_id: null,
        message: 'ok',
        retry_after_seconds: null,
      }),
  });
}

function refusedWith(status: number, detail: string): Reply {
  return Promise.resolve({ ok: false, status, json: () => Promise.resolve({ detail }) });
}

function droppedConnection(): Reply {
  return Promise.reject(new TypeError('Network request failed'));
}

function checkAnswered(): Reply {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ state: 'reachable', checked_at: '2026-11-30T09:00:00Z' }),
  });
}

/**
 * Serve the first three imports, then `blip` for every request while
 * `blipping()` holds, and accept everything once it does not.
 */
function serve(blip: () => Reply, blipping: () => boolean): void {
  mockFetch.mockImplementation((url: string, init: { body: string }) => {
    const path = String(url);
    if (path.endsWith(CHECK_PATH)) return blipping() ? blip() : checkAnswered();
    const { filename } = JSON.parse(init.body) as { filename: string };
    importLog.push(filename);
    if (offlineAfterThree && importLog.length === LANDED_BEFORE_THE_BLIP) online = false;
    if (filename === alwaysDropped) return droppedConnection();
    if (importLog.length <= LANDED_BEFORE_THE_BLIP) return accepted();
    return blipping() ? blip() : accepted();
  });
}

function statuses(items: readonly { status: string }[]): string[] {
  return items.map((item) => item.status);
}

function checks(): number {
  return mockFetch.mock.calls.filter((call) => String(call[0]).endsWith(CHECK_PATH)).length;
}

async function advance(ms = 0): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function advanceInSteps(totalMs: number): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += STEP_MS) await advance(STEP_MS);
}

/** Start the fifty-note run and wait until document 3 has landed. */
async function startAndLandThree(result: {
  current: ReturnType<typeof useSeedRun>;
}): Promise<void> {
  act(() => {
    void result.current.sendDocuments(fiftyNotes());
  });
  while (importLog.length < LANDED_BEFORE_THE_BLIP) await advance(STEP_MS);
  await advance();
}

beforeEach(() => {
  jest.useFakeTimers();
  useUploadQueueStore.getState().reset();
  mockFetch.mockReset();
  importLog = [];
  online = true;
  alwaysDropped = null;
  offlineAfterThree = false;
  setNetworkOnlineGetter(() => online);
  installSessionTokenGetter(null);
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(64);
});

afterEach(() => {
  useUploadQueueStore.getState().reset();
  setNetworkOnlineGetter(null);
  installSessionTokenGetter(null);
  jest.useRealTimers();
});

describe('the device goes offline after document 3 of 50', () => {
  test('pauses the run before document 4 is read, then carries on from it', async () => {
    offlineAfterThree = true;
    serve(droppedConnection, () => !online);
    const { result } = renderHook(() => useSeedRun());
    await startAndLandThree(result);

    await advanceInSteps(BLIP_MS);

    // Nothing more went, nothing more was opened, and nothing settled.
    expect(importLog).toHaveLength(LANDED_BEFORE_THE_BLIP);
    expect(mocked.__fileBase64).toHaveBeenCalledTimes(LANDED_BEFORE_THE_BLIP);
    const held = statuses(result.current.items);
    expect(held.slice(0, 3)).toEqual(['ingested', 'ingested', 'ingested']);
    expect(held[3]).toBe('connection_waiting');
    expect(new Set(held.slice(4))).toEqual(new Set(['queued']));
    expect(result.current.waitingOn).toBe('connection');
    expect(result.current.tally.failed).toBe(0);
    expect(
      seedProgressLine(result.current.tally, false, false, false, result.current.waitingOn),
    ).toBe(SEED_CONNECTION_PROGRESS_LINE);
    expect(SEED_STATUS_LINES.connection_waiting).toMatch(/^Waiting for your connection/u);
    expect(checks()).toBe(0);

    online = true;
    await advanceInSteps(CONNECTION_RECHECK_MS + WHOLE_RUN_MS);

    expect(importLog).toHaveLength(DOCUMENT_COUNT);
    expect(importLog[LANDED_BEFORE_THE_BLIP]).toBe('note-03.md');
    expect(new Set(statuses(result.current.items))).toEqual(new Set(['ingested']));
    expect(result.current.isSending).toBe(false);
  });

  test('a run stopped while it waits for the connection sends nothing more', async () => {
    offlineAfterThree = true;
    serve(droppedConnection, () => !online);
    const { result } = renderHook(() => useSeedRun());
    await startAndLandThree(result);
    await advanceInSteps(CONNECTION_RECHECK_MS);

    act(() => {
      result.current.cancel();
    });
    online = true;
    await advanceInSteps(WHOLE_RUN_MS);

    expect(importLog).toHaveLength(LANDED_BEFORE_THE_BLIP);
    expect(result.current.tally.stopped).toBe(DOCUMENT_COUNT - LANDED_BEFORE_THE_BLIP);
    expect(result.current.isSending).toBe(false);
  });
});

describe.each([
  ['a dropped connection', droppedConnection],
  ['a relay answering 502', () => refusedWith(HTTP_BAD_GATEWAY, 'bad gateway')],
])('the relay fails fast after document 3 of 50: %s', (_name, blip) => {
  test('pauses after two unanswered documents and resumes once the check answers', async () => {
    let blipping = true;
    serve(blip, () => blipping);
    const { result } = renderHook(() => useSeedRun());
    await startAndLandThree(result);

    await advanceInSteps(BLIP_MS);

    // Two documents went and were not answered; then the run paused.
    expect(importLog).toHaveLength(LANDED_BEFORE_THE_BLIP + CONNECTION_FAILURES_TO_PAUSE);
    const held = statuses(result.current.items);
    expect(held.slice(3, 5)).toEqual(['unconfirmed', 'unconfirmed']);
    expect(held[5]).toBe('connection_waiting');
    expect(new Set(held.slice(6))).toEqual(new Set(['queued']));
    expect(checks()).toBeGreaterThan(0);
    expect(checks()).toBeLessThanOrEqual(BLIP_MS / VAULT_RECOVERY_PROBE_INTERVAL_MS + 1);

    blipping = false;
    await advanceInSteps(VAULT_RECOVERY_PROBE_INTERVAL_MS + WHOLE_RUN_MS);

    expect(importLog).toHaveLength(DOCUMENT_COUNT);
    expect(importLog[LANDED_BEFORE_THE_BLIP + CONNECTION_FAILURES_TO_PAUSE]).toBe('note-05.md');
    expect(statuses(result.current.items).filter((status) => status === 'ingested')).toHaveLength(
      DOCUMENT_COUNT - CONNECTION_FAILURES_TO_PAUSE,
    );
    // The pause spent no retry: both unanswered documents are offered again,
    // and document 4 can still be sent again as often as any document can.
    expect(result.current.retryableCount).toBe(CONNECTION_FAILURES_TO_PAUSE);
    alwaysDropped = 'note-03.md';
    for (let retry = 0; retry < MAX_SEED_RETRIES_PER_DOCUMENT; retry += 1) {
      expect(useUploadQueueStore.getState().heldIds.has('seed-3')).toBe(true);
      act(() => {
        void useUploadQueueStore.getState().retry(['seed-3']);
      });
      await advanceInSteps(VAULT_RECOVERY_PROBE_INTERVAL_MS);
    }
    expect(importLog.filter((name) => name === 'note-03.md')).toHaveLength(
      1 + MAX_SEED_RETRIES_PER_DOCUMENT,
    );
    expect(useUploadQueueStore.getState().heldIds.has('seed-3')).toBe(false);
  });
});

describe('the session ends after document 3 of 50', () => {
  test('pauses until the person signs back in, then sends document 4 again', async () => {
    let signedIn = false;
    serve(
      () => refusedWith(HTTP_UNAUTHORIZED, 'not_authenticated'),
      () => !signedIn,
    );
    const { result } = renderHook(() => useSeedRun());
    await startAndLandThree(result);

    await advanceInSteps(BLIP_MS);

    // One body was refused; none of the other 46 went.
    expect(importLog).toHaveLength(LANDED_BEFORE_THE_BLIP + 1);
    const held = statuses(result.current.items);
    expect(held[3]).toBe('session_waiting');
    expect(new Set(held.slice(4))).toEqual(new Set(['queued']));
    expect(result.current.waitingOn).toBe('session');
    expect(
      seedProgressLine(result.current.tally, false, false, false, result.current.waitingOn),
    ).toBe(SEED_SESSION_PROGRESS_LINE);

    // A token still held from the ended session is not a sign-in.
    installSessionTokenGetter(() => 'stale-token');
    await advanceInSteps(BLIP_MS);
    expect(importLog).toHaveLength(LANDED_BEFORE_THE_BLIP + 1);

    signedIn = true;
    beginAuthSession();
    installSessionTokenGetter(() => 'new-token');
    await advanceInSteps(CONNECTION_RECHECK_MS + WHOLE_RUN_MS);

    expect(importLog).toHaveLength(DOCUMENT_COUNT + 1);
    expect(importLog[LANDED_BEFORE_THE_BLIP + 1]).toBe('note-03.md');
    expect(new Set(statuses(result.current.items))).toEqual(new Set(['ingested']));
  });
});
