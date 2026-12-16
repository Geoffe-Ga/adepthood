/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import * as FileSystem from 'expo-file-system';

import type { PickedDocument } from '@/features/Seed/pickSeedDocuments';
import {
  noteUploadPageHidden,
  noteUploadPageShown,
  useUploadQueueStore,
} from '@/store/useUploadQueueStore';

/**
 * #3811: on a phone browser, switching apps suspends the page with the queue
 * mid-run. When it comes back the queue carries on, the document whose request
 * the suspension cut off goes once more under the run's own id rather than
 * settling as lost, and the indicator can say, once, that it paused.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

function note(path: string): PickedDocument {
  return {
    name: path,
    uri: `file:///vault/${path}`,
    size: 64,
    seedable: true,
    source: { namespace: 'My Vault', relativePath: path },
  };
}

function accepted(): Promise<unknown> {
  return Promise.resolve({
    ok: true,
    status: 202,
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
      }),
  });
}

/** The relay check a held run makes: answered, so the connection is back. */
function reachable(): Promise<unknown> {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ state: 'reachable' }),
  });
}

interface UploadCall {
  path: string;
  run: string | undefined;
}

/** The uploads sent so far, leaving out the relay's checks. */
function uploads(): UploadCall[] {
  return mockFetch.mock.calls
    .filter((call) => String(call[0]).includes('/corpus/import'))
    .map((call) => {
      const body = JSON.parse(call[1].body);
      return { path: body.source_relative_path, run: body.upload_run };
    });
}

/**
 * Answer uploads in turn from `answers`, each called when its request goes; the
 * relay's checks are always answered.
 */
function answerUploads(answers: (() => Promise<unknown>)[]): void {
  let next = 0;
  mockFetch.mockImplementation((url: string) => {
    if (!String(url).includes('/corpus/import')) return reachable();
    const answer = answers[next] ?? accepted;
    next += 1;
    return answer();
  });
}

/** The request the suspension cut off: hidden while it was out, and no answer came. */
function cutOffByAnAppSwitch(): Promise<unknown> {
  noteUploadPageHidden();
  return Promise.reject(new TypeError('Load failed'));
}

function dropped(): Promise<unknown> {
  return Promise.reject(new TypeError('Load failed'));
}

function statuses(): string[] {
  const { run } = useUploadQueueStore.getState();
  return run.order.map((id) => run.items[id]?.status ?? 'missing');
}

/** Run every timer and pending promise the queue has, without a real wait. */
async function settleAll(done: Promise<void>): Promise<void> {
  await jest.runAllTimersAsync();
  await done;
}

beforeEach(() => {
  jest.useFakeTimers();
  useUploadQueueStore.getState().reset();
  mockFetch.mockReset();
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(64);
});

afterEach(() => {
  useUploadQueueStore.getState().reset();
  jest.useRealTimers();
});

describe('a request an app switch cut off (#3811)', () => {
  test('goes once more under the same run, and lands rather than settling as lost', async () => {
    answerUploads([cutOffByAnAppSwitch]);

    const done = useUploadQueueStore.getState().enqueue([note('a.md'), note('b.md')], 'personal');
    await settleAll(done);

    const sent = uploads();
    expect(sent.map((call) => call.path)).toEqual(['a.md', 'a.md', 'b.md']);
    expect(new Set(sent.map((call) => call.run)).size).toBe(1);
    expect(statuses()).toEqual(['ingested', 'ingested']);
  });

  test('goes once more only once: a second loss settles as it always did', async () => {
    answerUploads([cutOffByAnAppSwitch, dropped]);

    const done = useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await settleAll(done);

    expect(uploads().map((call) => call.path)).toEqual(['a.md', 'a.md']);
    expect(statuses()).toEqual(['unconfirmed']);
  });

  test('a loss with the page in front all along is not sent again', async () => {
    answerUploads([dropped]);

    const done = useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await settleAll(done);

    expect(uploads().map((call) => call.path)).toEqual(['a.md']);
    expect(statuses()).toEqual(['unconfirmed']);
  });

  test('a page hidden while the queue was idle spares no later loss', async () => {
    noteUploadPageHidden();
    noteUploadPageShown();
    answerUploads([dropped]);

    const done = useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await settleAll(done);

    expect(uploads()).toHaveLength(1);
    expect(statuses()).toEqual(['unconfirmed']);
  });

  test('an answer that came does not earn a second send, hidden or not', async () => {
    answerUploads([
      () => {
        noteUploadPageHidden();
        return accepted();
      },
    ]);

    const done = useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await settleAll(done);

    expect(uploads()).toHaveLength(1);
    expect(statuses()).toEqual(['ingested']);
  });
});

describe('saying it paused while they were away (#3811)', () => {
  /** An upload the test holds open, so the page can come and go meanwhile. */
  function held(): { answer: () => Promise<unknown>; release: () => void } {
    let release = (): void => undefined;
    const pending = new Promise<unknown>((resolve) => {
      release = (): void => {
        resolve(accepted());
      };
    });
    return { answer: () => pending, release };
  }

  test('says so on coming back mid-run, and once only: the next settle clears it', async () => {
    const first = held();
    answerUploads([first.answer]);
    const done = useUploadQueueStore.getState().enqueue([note('a.md'), note('b.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);

    noteUploadPageHidden();
    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(false);
    noteUploadPageShown();
    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(true);

    first.release();
    await jest.advanceTimersByTimeAsync(0);
    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(false);
    await settleAll(done);
  });

  test('coming back without having gone says nothing', async () => {
    const first = held();
    answerUploads([first.answer]);
    const done = useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);

    noteUploadPageShown();

    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(false);
    first.release();
    await settleAll(done);
  });

  test('an idle queue says nothing on coming back', () => {
    noteUploadPageHidden();
    noteUploadPageShown();

    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(false);
  });

  test('a reset forgets it', async () => {
    const first = held();
    answerUploads([first.answer]);
    void useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);
    noteUploadPageHidden();
    noteUploadPageShown();

    useUploadQueueStore.getState().reset();

    expect(useUploadQueueStore.getState().resumedAfterAway).toBe(false);
  });
});

describe('the mark a discarded page leaves behind (#3811)', () => {
  const MARK = '@adepthood/upload_run_going';
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };

  beforeEach(() => {
    values.clear();
    (globalThis as { sessionStorage?: unknown }).sessionStorage = storage;
  });

  afterEach(() => {
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  });

  function mark(): unknown {
    const raw = values.get(MARK);
    return raw === undefined ? null : JSON.parse(raw);
  }

  test('holds how far the run got while it is going, and goes when it drains', async () => {
    let release = (): void => undefined;
    const second = new Promise<unknown>((resolve) => {
      release = (): void => {
        resolve(accepted());
      };
    });
    answerUploads([accepted, () => second]);
    const done = useUploadQueueStore.getState().enqueue([note('a.md'), note('b.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);

    expect(mark()).toEqual({ sent: 1, landed: 1 });

    release();
    await settleAll(done);
    expect(mark()).toBeNull();
  });

  test('goes with a reset: a signed-out account leaves nothing to report', async () => {
    let release = (): void => undefined;
    const first = new Promise<unknown>((resolve) => {
      release = (): void => {
        resolve(accepted());
      };
    });
    answerUploads([() => first]);
    void useUploadQueueStore.getState().enqueue([note('a.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);
    expect(mark()).toEqual({ sent: 0, landed: 0 });

    useUploadQueueStore.getState().reset();

    expect(mark()).toBeNull();
    release();
  });
});
