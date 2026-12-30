/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';

import type { PickedDocument } from '../pickSeedDocuments';
import type { DirectoryInputLike, FolderPickerHost } from '../pickSeedFolder';
import { MAX_SEED_DOCUMENT_BYTES } from '../readSeedDocument';
import { useSeedFolder } from '../useSeedFolder';

import { bundleEntries } from './bundleTestSupport';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * #3993: no file leaves the device in a bundle that the folder's skip rules
 * would have kept back. A real folder of every kind of skipped file goes
 * through the review and the queue, and the ZIPs the device sends hold exactly
 * the files the manifest marked sendable -- byte for byte -- and nothing else.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const BUNDLE_URL = 'http://test/corpus/import/bundle';
const ROOT = 'Field Notes';

const originalOS = Platform.OS;

/** A browser `File` at `path` under the picked folder, as the directory input hands it. */
function picked(path: string, text: string, size?: number): File {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const file = new File([text], name);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

/** A folder picker whose dialog answers with `files`. */
function hostAnswering(files: File[]): FolderPickerHost<File> {
  return {
    createDirectoryInput: () => {
      let onChange: (() => void) | undefined;
      const input: DirectoryInputLike<File> = {
        type: '',
        multiple: false,
        webkitdirectory: false,
        files,
        addEventListener: (type, listener) => {
          if (type === 'change') onChange = listener;
        },
        click: () => onChange?.(),
        remove: () => undefined,
      };
      return input;
    },
  };
}

/** The sendable notes, by path, with what each holds. */
const SENDABLE: Record<string, string> = {
  'Index.md': '# Index\nthe front page',
  'Work/Standup.md': 'standup notes',
  'Work/Ideas.txt': 'plain text ideas',
  'Home/Garden.markdown': 'the fig tree',
};

/** One file for every reason a folder keeps a file back. */
const SKIPPED: File[] = [
  picked('Elsewhere/stray.md', 'outside the chosen folder'),
  picked(`${ROOT}/.obsidian/workspace.md`, 'app settings'),
  picked(`${ROOT}/.git/HEAD.md`, 'app settings'),
  picked(`${ROOT}/.hidden.md`, 'a hidden file'),
  picked(`${ROOT}/.drafts/secret.md`, 'inside a hidden folder'),
  picked(`${ROOT}/Substack/email_list.abc.csv`, 'subscriber@example.com'),
  picked(`${ROOT}/Substack/123.delivers.csv`, 'reader@example.com'),
  picked(`${ROOT}/tool.exe`, 'not writing'),
  picked(`${ROOT}/Bad..name.md`, 'an unsafe name'),
  picked(`${ROOT}/Huge.md`, 'past the cap', MAX_SEED_DOCUMENT_BYTES + 1),
  picked(`${ROOT}/Caf\u00e9.md`, 'one spelling'),
  picked(`${ROOT}/Cafe\u0301.md`, 'the other spelling'),
  picked(`${ROOT}/Attachments/diagram.png`, 'an attachment left off'),
];

beforeEach(() => {
  jest.useFakeTimers();
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
  useUploadQueueStore.getState().reset();
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { members?: string[] };
    return Promise.resolve({
      ok: true,
      status: 202,
      headers: new Headers(),
      json: () =>
        Promise.resolve(
          url === BUNDLE_URL
            ? {
                destination: 'vault',
                vault_status: 'accepted',
                message: 'answered',
                members: (body.members ?? []).map((path) => ({
                  relative_path: path,
                  stored: true,
                  vault_status: 'accepted',
                  vault_ref: null,
                })),
              }
            : {
                destination: 'vault',
                stored: true,
                vault_status: 'accepted',
                tags: [],
                message: 'ok',
              },
        ),
    });
  });
});

afterEach(() => {
  jest.useRealTimers();
  Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
});

describe('a folder holding every kind of skipped file (#3993)', () => {
  test('is bundled as exactly the files the manifest marked sendable, and no others', async () => {
    const files = [
      ...Object.entries(SENDABLE).map(([path, text]) => picked(`${ROOT}/${path}`, text)),
      ...SKIPPED,
    ];
    const enqueue = (documents: readonly PickedDocument[]) =>
      useUploadQueueStore.getState().enqueue(documents, 'personal');
    const { result } = renderHook(() => useSeedFolder(enqueue, hostAnswering(files)));
    await act(async () => {
      await result.current.chooseFolder();
    });
    const review = result.current.review;
    expect(review?.selection.leftOut).toHaveLength(SKIPPED.length);
    const sendable = review?.selection.entries.map((entry) => entry.relativePath) ?? [];
    expect([...sendable].sort()).toEqual(Object.keys(SENDABLE).sort());

    await act(async () => {
      await result.current.start();
    });

    const bodies = mockFetch.mock.calls.map(
      (call) => [call[0], JSON.parse(call[1].body)] as [string, Record<string, unknown>],
    );
    const bundles = bodies
      .filter(([url]) => url === BUNDLE_URL)
      .map(([, body]) => body as { members: string[]; content_base64: string });
    expect(bundles.length).toBeGreaterThan(0);
    const zipped = (
      await Promise.all(bundles.map((bundle) => bundleEntries(bundle.content_base64)))
    ).flat();
    // A run's first bundle is small (#3993), so the last note may go alone.
    const alone = bodies
      .filter(([url]) => url !== BUNDLE_URL)
      .map(([, body]) => ({
        path: String(body.source_relative_path),
        text: globalThis.atob(String(body.content_base64)),
      }));
    expect(bundles.flatMap((bundle) => bundle.members)).toEqual(zipped.map((entry) => entry.path));
    expect([...zipped, ...alone]).toEqual(sendable.map((path) => ({ path, text: SENDABLE[path] })));
  });
});

describe('a folder whose files were marked with different levels', () => {
  test('never puts files of two levels in one bundle, and sends an Intimate one nowhere', async () => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => picked(`${ROOT}/${name}.md`, name));
    const { result } = renderHook(() =>
      useSeedFolder(
        (documents: readonly PickedDocument[]) =>
          useUploadQueueStore.getState().enqueue(documents, 'personal'),
        hostAnswering(files),
      ),
    );
    await act(async () => {
      await result.current.chooseFolder();
    });
    act(() => {
      result.current.setLevel('b.md', 'public');
      result.current.setLevel('c.md', 'intimate');
      result.current.setLevel('d.md', 'public');
    });
    await act(async () => {
      const run = result.current.start();
      await jest.runAllTimersAsync();
      await run;
    });

    const sent = mockFetch.mock.calls.map(([url, init]) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return [url === BUNDLE_URL ? body.members : body.source_relative_path, body.classification];
    });
    expect(sent).toEqual([
      [['a.md', 'e.md'], 'personal'],
      [['b.md', 'd.md'], 'public'],
    ]);
    // The Intimate one was settled on the device, so no request names it (#4197).
    expect(JSON.stringify(mockFetch.mock.calls)).not.toContain('c.md');
  });
});
