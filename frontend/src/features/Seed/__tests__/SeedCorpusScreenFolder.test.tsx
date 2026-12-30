/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import React from 'react';
import { Platform } from 'react-native';

import { SEED_STATUS_LINES } from '../seedCopy';
import SeedCorpusScreen from '../SeedCorpusScreen';
import {
  SEED_CHOOSE_FOLDER_LABEL,
  SEED_FOLDER_DISMISS_LABEL,
  SEED_FOLDER_NAMESPACE_INVALID,
  SEED_FOLDER_START_LABEL,
} from '../seedFolderCopy';
import { SEED_FILE_INTIMATE_NOTE } from '../seedLevelCopy';
import { SEED_LEVEL_LIST_STEP } from '../SeedLevelList';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    navigate: jest.fn(),
    dispatch: jest.fn(),
    addListener: () => () => undefined,
  }),
}));

// The finished run's receipt read (#3776) is SeedCorpusScreenReceipts.test.tsx's
// to pin; here it is kept off the fetch these tests count imports on.
jest.mock('@/features/Settings/useVaultPipeline', () => ({
  refreshVaultPipeline: () => Promise.resolve(false),
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

const mockImportFetch = jest.fn() as jest.Mock;
/**
 * The bundle route (#3993), kept apart from the lone imports these tests count.
 * By default it answers as a vault that cannot take bundles does, so the folder
 * goes one file per request -- the path these tests pin; the bundle path itself
 * is pinned by useUploadQueueBundle and useSeedFolderBundle tests.
 */
const mockBundleFetch = jest.fn() as jest.Mock;
global.fetch = ((url: string, init?: RequestInit) => {
  if (String(url).endsWith('/vault/connection')) {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ connected: true, vault_url: 'https://v.example', mcp_address: null }),
    });
  }
  return String(url).endsWith('/corpus/import/bundle')
    ? mockBundleFetch(url, init)
    : mockImportFetch(url, init);
}) as unknown as typeof fetch;

function bundlesUnsupported() {
  return Promise.resolve({
    ok: true,
    status: 202,
    json: () =>
      Promise.resolve({
        destination: 'vault',
        vault_status: 'capability_unsupported',
        message: 'not yet',
        members: [],
      }),
  });
}

/** A folder file: metadata the manifest reads, and a reader the upload step calls. */
interface FakeFile {
  name: string;
  size: number;
  webkitRelativePath: string;
  arrayBuffer: jest.Mock;
}

function file(webkitRelativePath: string, text = 'words'): FakeFile {
  const bytes = new TextEncoder().encode(text);
  const name = webkitRelativePath.slice(webkitRelativePath.lastIndexOf('/') + 1);
  return {
    name,
    size: bytes.byteLength,
    webkitRelativePath,
    arrayBuffer: jest.fn(() => Promise.resolve(bytes.buffer)),
  };
}

/** What the next folder dialog answers: files, or a dismissal when null. */
let nextFolder: FakeFile[] | null = null;
let inputsBuilt = 0;

/** A page whose inputs can choose a directory and answer with `nextFolder`. */
const fakeDocument = {
  createElement: () => {
    inputsBuilt += 1;
    const listeners: Record<string, () => void> = {};
    const element = {
      type: '',
      multiple: false,
      webkitdirectory: false,
      style: { display: '' },
      files: null as FakeFile[] | null,
      addEventListener: (type: string, listener: () => void) => {
        listeners[type] = listener;
      },
      click: () => {
        element.files = nextFolder;
        (nextFolder === null ? listeners.cancel : listeners.change)?.();
      },
      remove: () => undefined,
    };
    return element;
  },
  body: { appendChild: () => undefined },
  // React Native's web hover tracking listens on the document.
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;

const globalRef = globalThis as { document?: unknown; window?: unknown };
const originalWindow = globalRef.window;
const originalOS = Platform.OS;

function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

function vaultAccepted() {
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

const VAULT = [
  file('My Vault/Work/Index.md', 'work'),
  file('My Vault/Home/Index.md', 'home'),
  file('My Vault/assets/diagram.png', 'png'),
  file('My Vault/.obsidian/app.json', '{}'),
  file('My Vault/cache/example.bin', 'bin'),
];

function sentBodies(): Array<Record<string, string>> {
  return mockImportFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

async function openReview(screen: ReturnType<typeof render>) {
  await act(async () => {
    fireEvent.press(screen.getByTestId('seed-choose-folder-button'));
  });
  await waitFor(() => expect(screen.getByTestId('seed-folder-review')).toBeTruthy());
}

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  setPlatform('web');
  globalRef.document = fakeDocument;
  // The page warns before a reload while the queue is going over.
  globalRef.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
  nextFolder = VAULT;
  inputsBuilt = 0;
  mockImportFetch.mockReset();
  mockImportFetch.mockImplementation(() => vaultAccepted());
  mockBundleFetch.mockReset();
  mockBundleFetch.mockImplementation(() => bundlesUnsupported());
  for (const handle of VAULT) handle.arrayBuffer.mockClear();
});

afterEach(() => {
  setPlatform(originalOS);
  delete globalRef.document;
  globalRef.window = originalWindow;
});

describe('choosing a folder on the seeding screen', () => {
  test('offers a folder beside the files where the browser can choose one', () => {
    const screen = render(<SeedCorpusScreen />);
    expect(screen.getByLabelText(SEED_CHOOSE_FOLDER_LABEL)).toBeTruthy();
  });

  test('offers no folder on native, where the platform grants none', () => {
    setPlatform('ios');
    const screen = render(<SeedCorpusScreen />);
    expect(screen.queryByTestId('seed-choose-folder-button')).toBeNull();
    expect(screen.getByTestId('seed-choose-button')).toBeTruthy();
  });

  test('reviews the folder before sending anything', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    expect(screen.getByTestId('seed-folder-namespace').props.value).toBe('My Vault');
    expect(screen.getByText('2 notes selected')).toBeTruthy();
    expect(screen.getByTestId('seed-folder-path-0')).toHaveTextContent('Home/Index.md');
    expect(screen.getByTestId('seed-folder-path-1')).toHaveTextContent('Work/Index.md');
    expect(screen.getByTestId('seed-folder-skipped')).toHaveTextContent(
      'Left out 2 files: 1 app settings, 1 of a kind nothing here reads.',
    );
    expect(screen.getByTestId('seed-privacy')).toBeTruthy();
    expect(mockImportFetch).not.toHaveBeenCalled();
    for (const handle of VAULT) expect(handle.arrayBuffer).not.toHaveBeenCalled();
  });

  test("counts a Substack export's stat CSVs in the review, then leaves them here (#3798)", async () => {
    const stats = [
      file('My Vault/posts/141234.my-post.delivers.csv', 'a@example.com'),
      file('My Vault/posts/141234.my-post.opens.csv', 'a@example.com'),
      file('My Vault/email_list.csv', 'a@example.com'),
    ];
    nextFolder = [file('My Vault/essay.md'), file('My Vault/posts.csv'), ...stats];
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    expect(screen.getByTestId('seed-folder-skipped')).toHaveTextContent(
      'Left out 3 files: 3 listing who received or opened a post.',
    );
    fireEvent(screen.getByTestId('seed-folder-attachments'), 'valueChange', true);
    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() =>
      expect(screen.getByTestId('seed-summary').props.children).toBe(
        '2 landed · 0 failed · 0 remaining · 3 skipped',
      ),
    );
    expect(sentBodies().map((body) => body.source_relative_path)).toEqual([
      'essay.md',
      'posts.csv',
    ]);
    // Folded into one line by reason until asked for row by row (#3882).
    expect(screen.getByTestId('seed-batch-skipped-batch-0')).toHaveTextContent(
      '3 skipped before sending: 3 listing who received or opened a post.',
    );
    expect(screen.queryAllByText(SEED_STATUS_LINES.subscriber_data)).toHaveLength(0);
    fireEvent.press(screen.getByTestId('seed-batch-skipped-toggle-batch-0'));
    expect(screen.getAllByText(SEED_STATUS_LINES.subscriber_data)).toHaveLength(3);
    expect(screen.getByText('posts/141234.my-post.opens.csv')).toBeTruthy();
    for (const stat of stats) expect(stat.arrayBuffer).not.toHaveBeenCalled();
  });

  test('lists the first paths of a large folder and shows the rest when asked', async () => {
    nextFolder = Array.from({ length: SEED_LEVEL_LIST_STEP + 3 }, (_value, index) =>
      file(`My Vault/notes/${String(index).padStart(3, '0')}.md`),
    );
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    expect(screen.getByTestId(`seed-folder-path-${SEED_LEVEL_LIST_STEP - 1}`)).toBeTruthy();
    expect(screen.queryByTestId(`seed-folder-path-${SEED_LEVEL_LIST_STEP}`)).toBeNull();
    expect(screen.queryByTestId('seed-folder-attachments')).toBeNull();
    expect(screen.queryByTestId('seed-folder-skipped')).toBeNull();

    fireEvent.press(screen.getByText('…and 3 more'));
    expect(screen.getByTestId(`seed-folder-path-${SEED_LEVEL_LIST_STEP + 2}`)).toBeTruthy();
    expect(screen.queryByTestId('seed-folder-show-more')).toBeNull();
  });

  test('sends nothing when the review is put aside', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    fireEvent.press(screen.getByText(SEED_FOLDER_DISMISS_LABEL));

    expect(screen.queryByTestId('seed-folder-review')).toBeNull();
    expect(mockImportFetch).not.toHaveBeenCalled();
  });

  test('packs the notes into one bundle where the vault takes them, each with its own row (#3993)', async () => {
    mockBundleFetch.mockImplementation((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { members: string[] };
      return Promise.resolve({
        ok: true,
        status: 202,
        json: () =>
          Promise.resolve({
            destination: 'vault',
            vault_status: 'accepted',
            message: 'answered',
            members: body.members.map((path) => ({
              relative_path: path,
              stored: true,
              vault_status: 'accepted',
              vault_ref: null,
            })),
          }),
      });
    });
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() =>
      expect(screen.getByTestId('seed-summary').props.children).toBe(
        '2 landed · 0 failed · 0 remaining · 3 skipped',
      ),
    );
    expect(mockImportFetch).not.toHaveBeenCalled();
    expect(mockBundleFetch).toHaveBeenCalledTimes(1);
    const bundle = JSON.parse(String(mockBundleFetch.mock.calls[0]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(bundle.members).toEqual(['Home/Index.md', 'Work/Index.md']);
    expect(bundle.source_namespace).toBe('My Vault');
    expect(bundle.classification).toBe('personal');
    expect(screen.getAllByText(SEED_STATUS_LINES.ingested)).toHaveLength(2);
    expect(VAULT[3]?.arrayBuffer).not.toHaveBeenCalled();
  });

  test('sends each selected note under its own path, at the chosen tier', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(2));
    expect(sentBodies().map((body) => [body.filename, body.source_relative_path])).toEqual([
      ['Index.md', 'Home/Index.md'],
      ['Index.md', 'Work/Index.md'],
    ]);
    for (const body of sentBodies()) {
      expect(body.source_namespace).toBe('My Vault');
      expect(body.classification).toBe('personal');
    }
    expect(VAULT[3]?.arrayBuffer).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Work/Index.md')).toBeTruthy());
    expect(screen.getByText('Home/Index.md')).toBeTruthy();
  });

  test('sends a file marked on its own at its level, and the rest at the one for everything', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    fireEvent.press(screen.getByTestId('seed-folder-level-1'));
    fireEvent.press(screen.getByTestId('seed-folder-level-1-public'));
    // Marked alone, it no longer follows the choice for everything.
    fireEvent.press(screen.getByTestId('privacy-tier-intimate'));
    expect(screen.getByTestId('seed-folder-level-0')).toHaveTextContent('Intimate');
    expect(screen.getByTestId('seed-folder-level-1')).toHaveTextContent('Public');
    fireEvent.press(screen.getByTestId('privacy-tier-personal'));
    expect(screen.getByTestId('seed-folder-level-0')).toHaveTextContent('Personal');

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(2));
    expect(sentBodies().map((body) => [body.source_relative_path, body.classification])).toEqual([
      ['Home/Index.md', 'personal'],
      ['Work/Index.md', 'public'],
    ]);
  });

  test('opens one file at a time, and says an Intimate file stays out of the Corpus', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);
    expect(screen.queryByTestId('seed-folder-level-0-intimate')).toBeNull();

    fireEvent.press(screen.getByTestId('seed-folder-level-0'));
    expect(screen.getByLabelText('Privacy for Home/Index.md')).toBeTruthy();
    fireEvent.press(screen.getByTestId('seed-folder-level-1'));
    expect(screen.queryByTestId('seed-folder-level-0-intimate')).toBeNull();
    expect(screen.queryByTestId('seed-folder-intimate-1')).toBeNull();

    fireEvent.press(screen.getByTestId('seed-folder-level-1-intimate'));
    expect(screen.queryByTestId('seed-folder-level-1-intimate')).toBeNull();
    expect(screen.getByTestId('seed-folder-intimate-1')).toHaveTextContent(SEED_FILE_INTIMATE_NOTE);
    expect(screen.queryByTestId('seed-folder-intimate-0')).toBeNull();
    expect(screen.getByLabelText('Intimate privacy for Work/Index.md. Change it')).toBeTruthy();

    // Pressing an open file's level again puts its choices away.
    fireEvent.press(screen.getByTestId('seed-folder-level-0'));
    fireEvent.press(screen.getByTestId('seed-folder-level-0'));
    expect(screen.queryByTestId('seed-folder-level-0-intimate')).toBeNull();
  });

  test('counts what was skipped at once, says why on each row, and sends none of it (#3771)', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() =>
      expect(screen.getByTestId('seed-summary').props.children).toBe(
        '2 landed · 0 failed · 0 remaining · 3 skipped',
      ),
    );
    expect(screen.getByTestId('seed-batch-counts-batch-0').props.children).toBe(
      '2 landed · 0 failed · 0 remaining · 3 skipped',
    );
    expect(screen.getByTestId('seed-batch-skipped-batch-0')).toHaveTextContent(
      "3 skipped before sending: 1 of a type your Corpus doesn't read, 1 left out with attachments off, " +
        '1 app settings.',
    );
    expect(screen.queryByText('assets/diagram.png')).toBeNull();
    fireEvent.press(screen.getByTestId('seed-batch-skipped-toggle-batch-0'));
    expect(screen.getByText('assets/diagram.png')).toBeTruthy();
    expect(screen.getByText('cache/example.bin')).toBeTruthy();
    expect(screen.getByText('.obsidian/app.json')).toBeTruthy();
    expect(screen.getAllByText(SEED_STATUS_LINES.attachments_off)).toHaveLength(1);
    expect(screen.getAllByText(SEED_STATUS_LINES.unsupported_format)).toHaveLength(1);
    expect(screen.getAllByText(SEED_STATUS_LINES.app_settings)).toHaveLength(1);
    expect(sentBodies().map((body) => body.source_relative_path)).toEqual([
      'Home/Index.md',
      'Work/Index.md',
    ]);
    for (const skipped of [VAULT[2], VAULT[3], VAULT[4]]) {
      expect(skipped?.arrayBuffer).not.toHaveBeenCalled();
    }
    expect(screen.queryByTestId('seed-retry-button')).toBeNull();
  });

  test('shows the skipped before the first document has gone over (#3771)', async () => {
    let release = (): void => undefined;
    mockImportFetch.mockReset();
    mockImportFetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = () => resolve(vaultAccepted());
        }),
      )
      .mockImplementation(vaultAccepted);
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() =>
      expect(screen.getByTestId('seed-summary').props.children).toBe(
        '0 landed · 0 failed · 2 remaining · 3 skipped',
      ),
    );
    expect(screen.getByTestId('seed-progress-line').props.children).toBe('Sending 1 of 2…');
    await act(async () => {
      release();
    });
    await waitFor(() =>
      expect(screen.getByTestId('seed-summary').props.children).toMatch(/^2 landed/u),
    );
  });

  test('sends the attachments too once they are switched on', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    fireEvent(screen.getByTestId('seed-folder-attachments'), 'valueChange', true);
    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(3));
    expect(sentBodies().map((body) => body.source_relative_path)).toEqual([
      'Home/Index.md',
      'Work/Index.md',
      'assets/diagram.png',
    ]);
  });

  test('holds the start until the import has a name the server accepts', async () => {
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    fireEvent.changeText(screen.getByTestId('seed-folder-namespace'), ' ');

    expect(screen.getByTestId('seed-folder-blocker')).toHaveTextContent(
      SEED_FOLDER_NAMESPACE_INVALID,
    );
    expect(screen.getByTestId('seed-folder-start').props.accessibilityState.disabled).toBe(true);
    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-folder-start'));
    });
    expect(mockImportFetch).not.toHaveBeenCalled();
  });

  test('starts a reviewed folder while files picked meanwhile are going over, queued behind them (#3772)', async () => {
    let release = (): void => undefined;
    mockImportFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(vaultAccepted());
        }),
    );
    const loose = file('loose.md', 'loose');
    getDocumentAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ name: 'loose.md', uri: 'blob:loose', size: loose.size, file: loose }],
    });
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-choose-button'));
    });
    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(1));

    // Queued behind the files, never alongside them: one request at a time.
    expect(screen.getByTestId('seed-folder-start').props.accessibilityState.disabled).toBe(false);
    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-folder-start'));
    });
    expect(mockImportFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('seed-batch-header-batch-1')).toBeTruthy();

    await act(async () => {
      release();
    });
    await waitFor(() => expect(mockImportFetch.mock.calls.length).toBeGreaterThan(1));
  });

  test('a dismissed folder dialog opens no review and sends nothing', async () => {
    nextFolder = null;
    const screen = render(<SeedCorpusScreen />);

    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-choose-folder-button'));
    });

    expect(inputsBuilt).toBeGreaterThan(0);
    expect(screen.queryByTestId('seed-folder-review')).toBeNull();
    expect(mockImportFetch).not.toHaveBeenCalled();
  });

  test('an empty folder says so', async () => {
    nextFolder = [];
    const screen = render(<SeedCorpusScreen />);

    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-choose-folder-button'));
    });

    expect(screen.getByTestId('seed-folder-notice')).toBeTruthy();
    expect(screen.queryByTestId('seed-folder-review')).toBeNull();
  });
});

describe('a folder note too large for a managed vault (#3051)', () => {
  function managedTooLarge() {
    return Promise.resolve({
      ok: false,
      status: 413,
      headers: new Headers(),
      json: () => Promise.resolve({ detail: 'managed_document_too_large' }),
    });
  }

  test('settles its row as a final refusal, sent once and never offered again', async () => {
    mockImportFetch.mockImplementationOnce(() => managedTooLarge());
    const screen = render(<SeedCorpusScreen />);
    await openReview(screen);

    await act(async () => {
      fireEvent.press(screen.getByText(SEED_FOLDER_START_LABEL));
    });

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText(SEED_STATUS_LINES.managed_too_large)).toBeTruthy());
    expect(screen.getByText(SEED_STATUS_LINES.ingested)).toBeTruthy();
    expect(screen.queryByTestId('seed-retry-button')).toBeNull();
    expect(mockImportFetch).toHaveBeenCalledTimes(2);
  });
});
