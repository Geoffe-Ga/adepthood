/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import * as FileSystem from 'expo-file-system';

import type { PickedDocument } from '@/features/Seed/pickSeedDocuments';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * #3992: a loose file whose name already holds a different document in the
 * Corpus waits on the writer's answer. The queue keeps its handle until then,
 * sends nothing on its own, and an answer goes back through the same paced,
 * one-at-a-time queue as any other send.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

/** A file picked on its own: a name and bytes, and no folder. */
function loose(name: string): PickedDocument {
  return { name, uri: `file:///cache/${name}`, size: 64, seedable: true };
}

function reply(vaultStatus: string, storedAs: string | null = null) {
  return Promise.resolve({
    ok: true,
    status: 202,
    json: () =>
      Promise.resolve({
        destination: 'vault',
        stored: vaultStatus === 'accepted',
        vault_status: vaultStatus,
        vault_ref: null,
        tags: [],
        corpus_status: null,
        fragment_id: null,
        stored_as: storedAs,
        message: 'ok',
      }),
  });
}

/** What each request asked of a taken name, in the order they went. */
function choicesSent(): (string | undefined)[] {
  return mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).on_conflict);
}

function namesSent(): string[] {
  return mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).filename);
}

function statuses(): string[] {
  const { run } = useUploadQueueStore.getState();
  return run.order.map((id) => run.items[id]?.status ?? 'missing');
}

/** Two loose files whose names are both taken. */
async function twoConflicts(): Promise<void> {
  mockFetch.mockImplementation(() => reply('name_conflict'));
  await useUploadQueueStore.getState().enqueue([loose('a.md'), loose('b.md')], 'personal');
  mockFetch.mockReset();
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
  jest.useRealTimers();
});

describe('a loose file whose name is taken', () => {
  test('settles waiting on an answer, ends the run, and keeps its handle', async () => {
    mockFetch.mockImplementation(() => reply('name_conflict'));

    await useUploadQueueStore.getState().enqueue([loose('notes.md')], 'personal');

    expect(choicesSent()).toEqual(['ask']);
    expect(statuses()).toEqual(['name_conflict']);
    const state = useUploadQueueStore.getState();
    expect(state.isSending).toBe(false);
    expect([...state.heldIds]).toEqual(['seed-0']);
  });

  test('left alone, sends nothing more', async () => {
    await twoConflicts();

    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['name_conflict', 'name_conflict']);
  });

  test('is never sent by "Try again"', async () => {
    await twoConflicts();

    await useUploadQueueStore.getState().retry(['seed-0', 'seed-1']);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['name_conflict', 'name_conflict']);
  });

  test('stays held through stopping the queue, and goes with a sign-out', async () => {
    await twoConflicts();

    useUploadQueueStore.getState().cancelAll();
    expect([...useUploadQueueStore.getState().heldIds]).toEqual(['seed-0', 'seed-1']);

    useUploadQueueStore.getState().reset();
    expect([...useUploadQueueStore.getState().heldIds]).toEqual([]);
  });
});

describe('answering', () => {
  test('"Keep both" sends the same document again with keep_both, and records where it landed', async () => {
    mockFetch.mockImplementation(() => reply('name_conflict'));
    await useUploadQueueStore.getState().enqueue([loose('notes.md')], 'personal');
    mockFetch.mockReset();
    mockFetch.mockImplementation(() => reply('accepted', 'notes (2).md'));

    await useUploadQueueStore.getState().answerConflicts('keep_both', ['seed-0']);

    expect(namesSent()).toEqual(['notes.md']);
    expect(choicesSent()).toEqual(['keep_both']);
    const { run, heldIds } = useUploadQueueStore.getState();
    expect(run.items['seed-0']).toMatchObject({ status: 'ingested', storedAs: 'notes (2).md' });
    expect(heldIds.has('seed-0')).toBe(false);
  });

  test('"Replace it" sends the same document again with replace', async () => {
    mockFetch.mockImplementation(() => reply('name_conflict'));
    await useUploadQueueStore.getState().enqueue([loose('notes.md')], 'personal');
    mockFetch.mockReset();
    mockFetch.mockImplementation(() => reply('accepted'));

    await useUploadQueueStore.getState().answerConflicts('replace', ['seed-0']);

    expect(choicesSent()).toEqual(['replace']);
    expect(statuses()).toEqual(['ingested']);
    expect(useUploadQueueStore.getState().run.items['seed-0']).not.toHaveProperty('storedAs');
  });

  test('one answer for all of them sends each, one at a time, in pick order', async () => {
    await twoConflicts();
    mockFetch.mockImplementation(() => reply('accepted'));

    await useUploadQueueStore.getState().answerConflicts('keep_both');

    expect(namesSent()).toEqual(['a.md', 'b.md']);
    expect(choicesSent()).toEqual(['keep_both', 'keep_both']);
    expect(statuses()).toEqual(['ingested', 'ingested']);
  });

  test('answers only the conflicted documents named', async () => {
    await twoConflicts();
    mockFetch.mockImplementation(() => reply('accepted'));

    await useUploadQueueStore.getState().answerConflicts('replace', ['seed-1']);

    expect(namesSent()).toEqual(['b.md']);
    expect(statuses()).toEqual(['name_conflict', 'ingested']);
  });

  test('an answer for nothing conflicted sends nothing', async () => {
    mockFetch.mockImplementation(() => reply('accepted'));
    await useUploadQueueStore.getState().enqueue([loose('notes.md')], 'personal');
    mockFetch.mockReset();

    await useUploadQueueStore.getState().answerConflicts('replace', ['seed-0', 'missing']);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('an answer given while another batch is going joins its run, one request at a time', async () => {
    await twoConflicts();
    let release = (): void => undefined;
    mockFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = (): void => resolve(reply('accepted'));
        }),
    );
    mockFetch.mockImplementation(() => reply('accepted'));
    const batch = useUploadQueueStore.getState().enqueue([loose('c.md')], 'personal');
    await jest.advanceTimersByTimeAsync(0);
    const runId = useUploadQueueStore.getState().runId;

    const answered = useUploadQueueStore.getState().answerConflicts('replace', ['seed-0']);
    await jest.advanceTimersByTimeAsync(0);
    expect(namesSent()).toEqual(['c.md']);

    release();
    await batch;
    await answered;

    expect(namesSent()).toEqual(['c.md', 'a.md']);
    const runs = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).upload_run);
    expect(new Set(runs)).toEqual(new Set([runId]));
  });

  test('a name still taken after "Keep both" waits on an answer again', async () => {
    mockFetch.mockImplementation(() => reply('name_conflict'));
    await useUploadQueueStore.getState().enqueue([loose('notes.md')], 'personal');

    await useUploadQueueStore.getState().answerConflicts('keep_both', ['seed-0']);

    expect(statuses()).toEqual(['name_conflict']);
    expect(useUploadQueueStore.getState().heldIds.has('seed-0')).toBe(true);
  });
});
