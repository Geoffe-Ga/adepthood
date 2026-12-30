/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { Platform } from 'react-native';

import {
  MANAGED_SEED_DOCUMENT_MAX_BYTES,
  MAX_SEED_DOCUMENT_BYTES,
  SEED_DOCUMENT_READ_TIMEOUT_MS,
} from '../readSeedDocument';
import { SEED_CANCELLED_NOTICE, SEED_FAILED_PICK_NOTICE } from '../seedCopy';
import { EMPTY_SEED_RUN, seedRunReducer } from '../seedRun';
import { EXPORT_PART_MAX_BYTES } from '../splitSeedExport';
import { useSeedRun } from '../useSeedRun';

import { bytesOf, fileOf, noise, storedZip } from './exportTestSupport';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;
const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };
const originalOS = Platform.OS;

function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

function asset(name: string) {
  return { name, uri: `file:///cache/${name}`, size: 512, lastModified: 0 };
}

/** What `POST /corpus/import` answers an account that has a vault. */
function vaultReply(status: string) {
  return Promise.resolve({
    ok: true,
    status: 202,
    json: () =>
      Promise.resolve({
        destination: 'vault',
        stored: status === 'accepted',
        vault_status: status,
        vault_ref: null,
        tags: [],
        corpus_status: null,
        fragment_id: null,
        message: 'ok',
      }),
  });
}

/** What it answers an account that has connected none. */
function corpusReply(status: string) {
  return Promise.resolve({
    ok: true,
    status: 202,
    json: () =>
      Promise.resolve({
        destination: 'corpus',
        stored: status === 'stored',
        vault_status: null,
        vault_ref: null,
        tags: [],
        corpus_status: status,
        fragment_id: status === 'stored' ? 1 : null,
        message: 'ok',
      }),
  });
}

/** A reply the test holds open, so the run can be interfered with mid-flight. */
function heldVaultReply(): { reply: Promise<unknown>; release: () => void } {
  let release = (): void => undefined;
  const reply = new Promise<unknown>((resolve) => {
    release = (): void => {
      resolve({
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
    };
  });
  return { reply, release };
}

function serverError() {
  return Promise.resolve({
    ok: false,
    status: 500,
    json: () => Promise.resolve({ detail: 'boom' }),
  });
}

function statuses(items: readonly { status: string }[]): string[] {
  return items.map((item) => item.status);
}

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  setPlatform(originalOS);
  mockFetch.mockReset();
  getDocumentAsync.mockReset();
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(512);
});

afterEach(() => {
  setPlatform(originalOS);
  jest.useRealTimers();
});

describe('choosing a privacy level file by file', () => {
  const sentLevels = (): Array<[string, string]> =>
    mockFetch.mock.calls.map(([, init]) => {
      const body = JSON.parse(String(init.body)) as { filename: string; classification: string };
      return [body.filename, body.classification];
    });

  test('holds the chosen files until they are started, then sends each at its level', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());
    act(() => result.current.fileReview.setPerFile(true));
    await act(async () => {
      await result.current.choose();
    });

    expect(result.current.fileReview.waiting).toHaveLength(3);
    expect(mockFetch).not.toHaveBeenCalled();

    act(() => result.current.fileReview.setLevel(1, 'public'));
    await act(async () => {
      await result.current.fileReview.start();
    });

    expect(sentLevels()).toEqual([
      ['one.md', 'personal'],
      ['two.md', 'public'],
      ['three.md', 'personal'],
    ]);
    expect(result.current.fileReview.waiting).toBeNull();
  });

  test('a file sent again goes at the level it was marked with', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValueOnce(serverError()).mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());
    act(() => result.current.fileReview.setPerFile(true));
    await act(async () => {
      await result.current.choose();
    });
    act(() => result.current.fileReview.setLevel(0, 'public'));
    await act(async () => {
      await result.current.fileReview.start();
    });
    await act(async () => {
      await result.current.retryFailed();
    });

    expect(sentLevels()).toEqual([
      ['one.md', 'public'],
      ['one.md', 'public'],
    ]);
  });

  test('sends nothing when the files are put aside, and ignores a late mark or start', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    const { result } = renderHook(() => useSeedRun());
    act(() => result.current.fileReview.setPerFile(true));
    await act(async () => {
      await result.current.choose();
    });
    act(() => result.current.fileReview.dismiss());
    act(() => result.current.fileReview.setLevel(0, 'public'));
    await act(async () => {
      await result.current.fileReview.start();
    });

    expect(result.current.fileReview.waiting).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('choosing a privacy tier', () => {
  test('starts on personal and travels with the upload', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    expect(result.current.classification).toBe('personal');
    act(() => {
      result.current.chooseClassification('intimate');
    });
    await act(async () => {
      await result.current.choose();
    });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).classification).toBe('intimate');
  });
});

describe('a pick that yields nothing', () => {
  test('says so plainly when the picker was dismissed', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: true, assets: null });
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(result.current.notice).toBe(SEED_CANCELLED_NOTICE);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('says so plainly when the pick came back empty', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [] });
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(result.current.notice).toBe(SEED_FAILED_PICK_NOTICE);
  });
});

describe('a multi-document run', () => {
  test('takes the File from the web picker through its browser read and into the import route', async () => {
    setPlatform('web');
    const browserFile = new File(['seed'], 'one.md', { type: 'text/markdown' });
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('one.md'), file: browserFile }],
    });
    mockFetch.mockReturnValue(corpusReply('stored'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['in_corpus']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).content_base64).toBe('c2VlZA==');
    expect(mocked.__fileBase64).not.toHaveBeenCalled();
  });

  test('a large export picked in the browser goes over as parts, each small enough to fit', async () => {
    setPlatform('web');
    const conversations = Array.from({ length: 24 }, (_unused, index) => ({
      id: `conv-${index}`,
      mapping: { root: { text: noise(90_000, index + 1) } },
    }));
    const zip = storedZip([
      { path: 'file-1.png', bytes: bytesOf(noise(400_000, 99)) },
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations)) },
    ]);
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          ...asset('chatgpt-history.zip'),
          size: zip.length,
          file: fileOf(zip, 'chatgpt-history.zip'),
        },
      ],
    });
    mockFetch.mockImplementation(() => vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    const bodies = mockFetch.mock.calls.map(
      (call) => JSON.parse(call[1].body) as { filename: string; content_base64: string },
    );
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.map((body) => body.filename)).toEqual(
      result.current.items.map((item) => item.name),
    );
    for (const [index, body] of bodies.entries()) {
      expect(body.filename).toBe(`chatgpt-history.part-${String(index + 1).padStart(4, '0')}.zip`);
      expect((body.content_base64.length * 3) / 4).toBeLessThanOrEqual(EXPORT_PART_MAX_BYTES + 2);
    }
    expect(statuses(result.current.items)).toEqual(bodies.map(() => 'ingested'));
    expect(result.current.notice).toContain(`going over in ${bodies.length} parts`);
    expect(result.current.tally.skipped).toBe(0);
  });

  test('becomes idle again after a browser read times out', async () => {
    jest.useFakeTimers();
    setPlatform('web');
    const browserFile = {
      size: 4,
      arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined),
    } as unknown as File;
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('one.md'), file: browserFile }],
    });
    const { result } = renderHook(() => useSeedRun());
    let choose: Promise<void> = Promise.resolve();

    await act(async () => {
      choose = result.current.choose();
      await Promise.resolve();
    });
    expect(result.current.isSending).toBe(true);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(SEED_DOCUMENT_READ_TIMEOUT_MS);
      await choose;
    });

    expect(statuses(result.current.items)).toEqual(['unreadable']);
    expect(result.current.isSending).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('uploads one at a time, in pick order', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).filename).toBe('one.md');
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).filename).toBe('two.md');
  });

  test('a failure in the middle leaves the rest completed', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    mockFetch
      .mockReturnValueOnce(vaultReply('accepted'))
      .mockReturnValueOnce(serverError())
      .mockReturnValueOnce(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    await waitFor(() => {
      expect(statuses(result.current.items)).toEqual(['ingested', 'unconfirmed', 'ingested']);
    });
  });

  test('a vault that cannot take files keeps that as its own outcome', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('capability_unsupported'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['capability_unsupported']);
  });

  test('an unreadable format never reaches the network but still shows up', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('installer.exe'), asset('one.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['unsupported_format', 'ingested']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("a Substack export's stat CSV is skipped: never read, never sent (#3798)", async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('141234.my-post.opens.csv'), asset('email_list.csv'), asset('posts.csv')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual([
      'subscriber_data',
      'subscriber_data',
      'ingested',
    ]);
    expect(result.current.tally).toMatchObject({ total: 3, landed: 1, skipped: 2, failed: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).filename).toBe('posts.csv');
    // One read, for the one document that went.
    expect(mocked.__fileBase64).toHaveBeenCalledTimes(1);
  });

  test('a second pick appends to the run rather than replacing it', async () => {
    getDocumentAsync.mockResolvedValueOnce({ canceled: false, assets: [asset('one.md')] });
    getDocumentAsync.mockResolvedValueOnce({ canceled: false, assets: [asset('two.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });
    await act(async () => {
      await result.current.choose();
    });

    expect(result.current.items.map((item) => item.name)).toEqual(['one.md', 'two.md']);
    expect(result.current.tally).toEqual({
      total: 2,
      landed: 2,
      failed: 0,
      remaining: 0,
      skipped: 0,
      stopped: 0,
      awaitingAnswer: 0,
      staged: 0,
      unconfirmed: 0,
    });
  });

  test('lands a document in the corpus for an account that has no vault', async () => {
    // The whole point of the import route: one request, and the server decides
    // where it goes. This account never had a vault, so nothing here waits on
    // one and the document is theirs to find in reflections.
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(corpusReply('stored'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['in_corpus']);
    expect(result.current.tally).toEqual({
      total: 1,
      landed: 1,
      failed: 0,
      remaining: 0,
      skipped: 0,
      stopped: 0,
      awaitingAnswer: 0,
      staged: 0,
      unconfirmed: 0,
    });
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/corpus/import');
    expect(result.current.needsConsent).toBe(false);
  });

  test('raises the consent question only once the server has asked it', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(corpusReply('consent_required'));
    const { result } = renderHook(() => useSeedRun());

    expect(result.current.needsConsent).toBe(false);
    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['consent_required']);
    expect(result.current.needsConsent).toBe(true);
  });

  test('reports itself idle once every document has settled', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    expect(result.current.isSending).toBe(false);
    await act(async () => {
      await result.current.choose();
    });

    expect(result.current.isSending).toBe(false);
  });
});

describe('leaving a run part-way through', () => {
  test('cancelling stops the loop rather than uploading the rest anyway', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    const { result } = renderHook(() => useSeedRun());
    mockFetch.mockImplementation(() => {
      result.current.cancel();
      return vaultReply('accepted');
    });

    await act(async () => {
      await result.current.choose();
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(statuses(result.current.items)).toEqual(['ingested', 'cancelled', 'cancelled']);
  });

  test('unmounting leaves the run going over, and a remount shows the same rows (#3772)', async () => {
    // Since #3772 the run lives in the app-level queue, not in the screen:
    // leaving Seed carries on, and the indicator shows it from anywhere.
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { result, unmount } = renderHook(() => useSeedRun());
    let run: Promise<void> = Promise.resolve();
    act(() => {
      run = result.current.choose();
    });
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    unmount();
    await act(async () => {
      held.release();
      await run;
    });

    expect(mockFetch).toHaveBeenCalledTimes(3);
    const again = renderHook(() => useSeedRun());
    expect(statuses(again.result.current.items)).toEqual(['ingested', 'ingested', 'ingested']);
  });

  test('cancelling before anything was ever picked is a no-op', () => {
    const { result } = renderHook(() => useSeedRun());

    act(() => {
      result.current.cancel();
    });

    expect(result.current.items).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a run that was never cancelled still sends every document', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(statuses(result.current.items)).toEqual(['ingested', 'ingested']);
  });

  test('a picker dismissed after a cancelled run leaves the earlier outcomes alone', async () => {
    getDocumentAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    getDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
    const { result } = renderHook(() => useSeedRun());
    mockFetch.mockImplementation(() => {
      result.current.cancel();
      return vaultReply('accepted');
    });

    await act(async () => {
      await result.current.choose();
    });
    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['ingested', 'cancelled']);
    expect(result.current.notice).toBe(SEED_CANCELLED_NOTICE);
  });
});

describe('the tier a cancelled run had already committed to', () => {
  test('a tier changed mid-run never reaches a document the run already picked', async () => {
    // The tier travels with the batch by value, so this holds by construction:
    // the run cannot retroactively re-file writing at a tier nobody chose for it.
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    const { result } = renderHook(() => useSeedRun());
    mockFetch.mockImplementation(() => {
      result.current.chooseClassification('intimate');
      return vaultReply('accepted');
    });

    await act(async () => {
      await result.current.choose();
    });

    const tiers = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).classification);
    expect(tiers).toEqual(['personal', 'personal']);
  });
});

describe('queueing another pick while one is going over (#3772)', () => {
  test('appends it as its own batch, sent after the first', async () => {
    getDocumentAsync
      .mockResolvedValueOnce({ canceled: false, assets: [asset('one.md'), asset('two.md')] })
      .mockResolvedValueOnce({ canceled: false, assets: [asset('three.md')] });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.choose();
    });
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    let second: Promise<void> = Promise.resolve();
    await act(async () => {
      second = result.current.choose();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.batches).toHaveLength(2);
    });
    expect(result.current.batches[1]?.state).toBe('queued');
    expect(result.current.batches[0]?.state).toBe('sending');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      held.release();
      await Promise.all([first, second]);
    });

    const names = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).filename);
    expect(names).toEqual(['one.md', 'two.md', 'three.md']);
    expect(result.current.batches.map((batch) => batch.state)).toEqual(['settled', 'settled']);
  });

  test('one batch can be stopped while the other goes on', async () => {
    getDocumentAsync
      .mockResolvedValueOnce({ canceled: false, assets: [asset('one.md')] })
      .mockResolvedValueOnce({ canceled: false, assets: [asset('two.md'), asset('three.md')] });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.choose();
    });
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      second = result.current.choose();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.batches).toHaveLength(2);
    });

    act(() => {
      result.current.cancelBatch(result.current.batches[1]?.id ?? '');
    });
    await act(async () => {
      held.release();
      await Promise.all([first, second]);
    });

    expect(statuses(result.current.items)).toEqual(['ingested', 'cancelled', 'cancelled']);
    expect(result.current.batches[1]?.remaining).toBe(0);
  });
});

describe("asking about the owner's key (#3815)", () => {
  test('asks before a pick starts a run, and the run carries the answer', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const askKeyConsent = jest.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));

    await act(async () => {
      await result.current.choose();
    });

    expect(askKeyConsent).toHaveBeenCalledTimes(1);
    expect(useUploadQueueStore.getState().lastDrain?.useKey).toBe(true);
  });

  test('never asks for Intimate writing, which is never sent to a model', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const askKeyConsent = jest.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));

    act(() => {
      result.current.chooseClassification('intimate');
    });
    await act(async () => {
      await result.current.choose();
    });

    expect(askKeyConsent).not.toHaveBeenCalled();
    expect(useUploadQueueStore.getState().lastDrain?.useKey).toBe(false);
  });

  test('asks when any file is not Intimate, whatever the choice for everything is', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const askKeyConsent = jest.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));
    act(() => {
      result.current.chooseClassification('intimate');
      result.current.fileReview.setPerFile(true);
    });
    await act(async () => {
      await result.current.choose();
    });
    act(() => result.current.fileReview.setLevel(1, 'personal'));
    await act(async () => {
      await result.current.fileReview.start();
    });

    expect(askKeyConsent).toHaveBeenCalledTimes(1);
  });

  test('does not ask when every file is marked Intimate on its own', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const askKeyConsent = jest.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));
    act(() => result.current.fileReview.setPerFile(true));
    await act(async () => {
      await result.current.choose();
    });
    act(() => result.current.fileReview.setLevel(0, 'intimate'));
    await act(async () => {
      await result.current.fileReview.start();
    });

    expect(askKeyConsent).not.toHaveBeenCalled();
  });

  test('a pick that joins the run going is not asked again', async () => {
    const first = heldVaultReply();
    mockFetch.mockReturnValueOnce(first.reply).mockReturnValue(vaultReply('accepted'));
    getDocumentAsync
      .mockResolvedValueOnce({ canceled: false, assets: [asset('one.md')] })
      .mockResolvedValueOnce({ canceled: false, assets: [asset('two.md')] });
    const askKeyConsent = jest.fn().mockResolvedValue(true);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));

    let one: Promise<void> = Promise.resolve();
    await act(async () => {
      one = result.current.choose();
      await Promise.resolve();
    });
    await waitFor(() => expect(useUploadQueueStore.getState().isSending).toBe(true));
    let two: Promise<void> = Promise.resolve();
    await act(async () => {
      two = result.current.choose();
      await Promise.resolve();
    });
    first.release();
    await act(async () => {
      await Promise.all([one, two]);
    });

    expect(askKeyConsent).toHaveBeenCalledTimes(1);
    expect(useUploadQueueStore.getState().lastDrain?.useKey).toBe(true);
  });

  test('a "Not now" starts the run without the key', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const askKeyConsent = jest.fn().mockResolvedValue(false);
    const { result } = renderHook(() => useSeedRun({ askKeyConsent }));

    await act(async () => {
      await result.current.choose();
    });

    expect(askKeyConsent).toHaveBeenCalledTimes(1);
    expect(useUploadQueueStore.getState().lastDrain?.useKey).toBe(false);
  });
});

describe('a managed Corpus, which takes smaller files (#3872)', () => {
  const TWO_MB = 2 * 1024 * 1024;

  function managedRefusal() {
    return Promise.resolve({
      ok: false,
      status: 413,
      json: () => Promise.resolve({ detail: 'managed_document_too_large' }),
    });
  }

  test('a file past what it takes settles at once: never read, never sent', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('book.pdf'), size: TWO_MB }, asset('one.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun({ managedVault: true }));

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['managed_too_large', 'ingested']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).filename).toBe('one.md');
    expect(mocked.__fileBase64).toHaveBeenCalledTimes(1);
  });

  test('a file past the app cap is named for the managed limit, the one that binds', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('export.zip'), size: MAX_SEED_DOCUMENT_BYTES + 1 }],
    });
    const { result } = renderHook(() => useSeedRun({ managedVault: true }));

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['managed_too_large']);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a vault kept elsewhere still takes the same file whole, up to the app cap', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('book.pdf'), size: TWO_MB }],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun());

    await act(async () => {
      await result.current.choose();
    });

    expect(statuses(result.current.items)).toEqual(['ingested']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('a file at the device limit is sent, and a refusal from the server keeps its own row', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('essay.md'), size: MANAGED_SEED_DOCUMENT_MAX_BYTES }],
    });
    mockFetch.mockReturnValue(managedRefusal());
    const { result } = renderHook(() => useSeedRun({ managedVault: true }));

    await act(async () => {
      await result.current.choose();
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(statuses(result.current.items)).toEqual(['managed_too_large']);
  });

  test('a large export picked in the browser is still offered to the splitter first', async () => {
    setPlatform('web');
    const conversations = Array.from({ length: 24 }, (_unused, index) => ({
      id: `conv-${index}`,
      mapping: { root: { text: noise(90_000, index + 1) } },
    }));
    const zip = storedZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations)) },
    ]);
    expect(zip.length).toBeGreaterThan(MANAGED_SEED_DOCUMENT_MAX_BYTES);
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        {
          ...asset('chatgpt-history.zip'),
          size: zip.length,
          file: fileOf(zip, 'chatgpt-history.zip'),
        },
      ],
    });
    mockFetch.mockImplementation(() => vaultReply('accepted'));
    const { result } = renderHook(() => useSeedRun({ managedVault: true }));

    await act(async () => {
      await result.current.choose();
    });

    expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
    expect(statuses(result.current.items)).toEqual(mockFetch.mock.calls.map(() => 'ingested'));
  });
});

describe('the names a finished run reads receipts for (#3992)', () => {
  test('names a document kept beside a same-named one by the name it landed under', () => {
    let run = seedRunReducer(EMPTY_SEED_RUN, {
      type: 'add',
      entries: [
        { id: 'seed-0', name: 'notes.md', status: 'queued' },
        { id: 'seed-1', name: 'plain.md', status: 'queued' },
      ],
    });
    run = seedRunReducer(run, {
      type: 'settle',
      id: 'seed-0',
      status: 'ingested',
      storedAs: 'notes (2).md',
    });
    run = seedRunReducer(run, { type: 'settle', id: 'seed-1', status: 'ingested' });
    act(() => {
      useUploadQueueStore.setState({ run });
    });

    const { result } = renderHook(() => useSeedRun());

    expect(result.current.landedInVaultNames()).toEqual(['notes (2).md', 'plain.md']);
  });
});
