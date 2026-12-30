/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import React from 'react';
import { Platform } from 'react-native';

import {
  MANAGED_SEED_DOCUMENT_LABEL,
  MAX_SEED_DOCUMENT_LABEL,
  SEED_DOCUMENT_READ_TIMEOUT_MS,
} from '../readSeedDocument';
import {
  SEED_CHOOSE_LABEL,
  SEED_CONSENT_LINK_LABEL,
  SEED_PAUSED_PROGRESS_LINE,
  SEED_BACKGROUND_NOTE,
  SEED_STOP_ALL_LABEL,
  SEED_STATUS_LINES,
  SEED_VAULT_INVITATION,
  SEED_VAULT_INVITATION_LINK_LABEL,
} from '../seedCopy';
import SeedCorpusScreen from '../SeedCorpusScreen';
import { SEED_JSON_EXPORT_NOTE, SEED_JSON_STATUS_LINES } from '../seedJsonExport';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

// The finished run's receipt read (#3776) is SeedCorpusScreenReceipts.test.tsx's
// to pin; here it is kept off the fetch these tests count imports on.
jest.mock('@/features/Settings/useVaultPipeline', () => ({
  refreshVaultPipeline: () => Promise.resolve(false),
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

const mockNavigate = jest.fn();
const mockDispatch = jest.fn();
const mockListeners = new Map<string, (_event: unknown) => void>();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    navigate: mockNavigate,
    dispatch: mockDispatch,
    addListener: (name: string, handler: (_event: unknown) => void) => {
      mockListeners.set(name, handler);
      return () => mockListeners.delete(name);
    },
  }),
}));

// Two servers' worth of answers on one fetch: the screen reads the account's
// vault on mount (#3017), and every other request is the import route. Routing
// by URL keeps `mockFetch` holding the import calls alone, so a test reads the
// first document it sent as `calls[0]` whatever the vault read did.
const mockFetch = jest.fn() as jest.Mock;
const mockVaultConnectionFetch = jest.fn() as jest.Mock;
const VAULT_CONNECTION_PATH = '/vault/connection';
global.fetch = ((url: string, init?: RequestInit) =>
  String(url).endsWith(VAULT_CONNECTION_PATH)
    ? mockVaultConnectionFetch(url, init)
    : mockFetch(url, init)) as unknown as typeof fetch;

/** What `GET /vault/connection` answers. */
function vaultConnectionReply(
  connected: boolean,
  vaultUrl: string | null,
  source?: 'connected' | 'managed' | 'deployment',
) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        connected,
        vault_url: vaultUrl,
        mcp_address: null,
        ...(source === undefined ? {} : { source }),
      }),
  });
}

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;
const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };
const originalOS = Platform.OS;
const globalRef = globalThis as { window?: Window & typeof globalThis };
const originalWindow = globalRef.window;

function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

const OVERSIZE_BYTES = 11 * 1024 * 1024;

function asset(name: string, size = 512) {
  return { name, uri: `file:///cache/${name}`, size, lastModified: 0 };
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
        fragment_id: status === 'stored' ? 4 : null,
        message: 'ok',
      }),
  });
}

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  setPlatform(originalOS);
  mockNavigate.mockReset();
  mockDispatch.mockReset();
  mockListeners.clear();
  mockFetch.mockReset();
  mockVaultConnectionFetch.mockReset();
  mockVaultConnectionFetch.mockImplementation(() =>
    vaultConnectionReply(true, 'https://v.example'),
  );
  getDocumentAsync.mockReset();
  getDocumentAsync.mockResolvedValue({ canceled: true, assets: null });
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(512);
});

afterEach(() => {
  setPlatform(originalOS);
  if (originalWindow === undefined) {
    delete globalRef.window;
  } else {
    globalRef.window = originalWindow;
  }
  jest.useRealTimers();
});

/** A reply the test holds open, so the screen can be read mid-flight. */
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

async function chooseFiles(getByTestId: (_id: string) => unknown) {
  await act(async () => {
    fireEvent.press(getByTestId('seed-choose-button') as never);
  });
}

/** Show the first batch's skipped files row by row, once its fold is up (#3882). */
async function showSkipped(getByTestId: (_id: string) => unknown) {
  await waitFor(() => {
    expect(getByTestId('seed-batch-skipped-toggle-batch-0')).toBeTruthy();
  });
  fireEvent.press(getByTestId('seed-batch-skipped-toggle-batch-0') as never);
}

describe('the empty screen', () => {
  test('invites rather than instructs', () => {
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    expect(getByTestId('seed-choose-button')).toBeTruthy();
    expect(getByText(SEED_CHOOSE_LABEL)).toBeTruthy();
  });

  test('shows the privacy tier the files will be stored at, before any pick', () => {
    const { getByTestId } = render(<SeedCorpusScreen />);

    expect(getByTestId('privacy-tier-personal')).toBeTruthy();
    expect(getByTestId('privacy-tier-intimate')).toBeTruthy();
  });
});

describe('choosing a tier before committing', () => {
  test('sends the chosen tier with the document', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { getByTestId } = render(<SeedCorpusScreen />);

    fireEvent.press(getByTestId('privacy-tier-public'));
    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).classification).toBe('public');
    });
  });
});

describe('per-document status', () => {
  test('lists each picked document under its own name', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText('one.md')).toBeTruthy();
      expect(getByText('two.md')).toBeTruthy();
    });
  });

  test('a vault that cannot take files reads as its own thing, not as an error', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('capability_unsupported'));
    const { getByTestId, getByText, queryByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.capability_unsupported)).toBeTruthy();
    });
    expect(queryByText(SEED_STATUS_LINES.failed)).toBeNull();
    expect(queryByText(SEED_STATUS_LINES.degraded)).toBeNull();
  });

  test('an oversize document names the limit and is never sent', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('huge.pdf', OVERSIZE_BYTES)],
    });
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);
    // A file left on the device folds into its batch's line until asked (#3882).
    await showSkipped(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.too_large)).toBeTruthy();
    });
    expect(SEED_STATUS_LINES.too_large).toContain(MAX_SEED_DOCUMENT_LABEL);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('names conversation exports in .json among what can be brought in (#3797)', () => {
    const { getByTestId } = render(<SeedCorpusScreen />);

    expect(getByTestId('seed-json-export-note').props.children).toBe(SEED_JSON_EXPORT_NOTE);
  });

  test('a picked .json is sent, and lands when the vault reads it as an export (#3797)', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('conversations.json')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.ingested)).toBeTruthy();
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(mockFetch.mock.calls[0][1].body)) as { filename: string };
    expect(body.filename).toBe('conversations.json');
    expect(getByTestId('seed-summary').props.children).toBe(
      '1 landed · 0 failed · 0 remaining · 0 skipped',
    );
  });

  test('a .json the vault turns away is skipped, not failed, and offered no resend (#3797)', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('package.json')] });
    mockFetch.mockReturnValue(vaultReply('unsupported_source'));
    const { getByTestId, getByText, queryByTestId, queryByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(String(SEED_JSON_STATUS_LINES.unsupported_source))).toBeTruthy();
    });
    expect(queryByText(SEED_STATUS_LINES.unsupported_source)).toBeNull();
    expect(getByTestId('seed-summary').props.children).toBe(
      '0 landed · 0 failed · 0 remaining · 1 skipped',
    );
    expect(queryByTestId('seed-retry-button')).toBeNull();
  });

  test('an oversize .json is never sent, and its row offers the .zip instead (#3797)', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('conversations.json', OVERSIZE_BYTES)],
    });
    const { getByTestId, getByText, queryByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);
    await showSkipped(getByTestId);

    await waitFor(() => {
      expect(getByText(String(SEED_JSON_STATUS_LINES.too_large))).toBeTruthy();
    });
    expect(queryByText(SEED_STATUS_LINES.too_large)).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mocked.__fileBase64).not.toHaveBeenCalled();
  });

  test('one failure mid-list leaves the others landed', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch
      .mockReturnValueOnce(vaultReply('accepted'))
      .mockReturnValueOnce(
        Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ detail: 'x' }) }),
      );
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.ingested)).toBeTruthy();
      // #3239: a server error after the document went over is unconfirmed,
      // never "nothing was stored".
      expect(getByText(SEED_STATUS_LINES.unconfirmed)).toBeTruthy();
    });
  });

  test('summarises the run once everything has settled', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { getByTestId } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByTestId('seed-summary')).toHaveTextContent(/1/);
    });
  });
});

// The corpus vocabulary is the server's answer for an account it finds no vault
// for. The picker is shown whenever this screen could not rule a vault out, so
// these answers can still arrive; since #3016 the server sends only
// vault_required, and the older lines stay renderable for as long as they stay
// on the wire.
describe('a corpus answer, for an account the screen did not see as vault-less', () => {
  test('renders the vault_required answer as its own line, not as a failure', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('notes.md')] });
    mockFetch.mockReturnValue(corpusReply('vault_required'));
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.vault_required)).toBeTruthy();
    });
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/corpus/import');
  });

  test('renders a stored corpus answer as in the corpus', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('notes.md')] });
    mockFetch.mockReturnValue(corpusReply('stored'));
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.in_corpus)).toBeTruthy();
    });
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/corpus/import');
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).filename).toBe('notes.md');
  });

  test('is offered the consent screen when the corpus is still switched off', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('notes.md')] });
    mockFetch.mockReturnValue(corpusReply('consent_required'));
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.consent_required)).toBeTruthy();
    });
    fireEvent.press(getByTestId('seed-consent-link'));
    expect(mockNavigate).toHaveBeenCalledWith('CorpusConsent');
    expect(getByText(SEED_CONSENT_LINK_LABEL)).toBeTruthy();
  });

  test('offers nothing about consent when nothing was held back for it', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('notes.md')] });
    mockFetch.mockReturnValue(corpusReply('stored'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByTestId('seed-summary')).toBeTruthy();
    });
    expect(queryByTestId('seed-consent-invitation')).toBeNull();
  });

  test('says an Intimate document stayed on the device, and why', async () => {
    // A guarantee rather than an error: placing writing among the frequencies
    // means showing it to a language model, and this tier never goes to one.
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('diary.md')] });
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);

    fireEvent.press(getByTestId('privacy-tier-intimate'));
    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.tier_refused)).toBeTruthy();
    });
    // Not a line about what the server kept: nothing was sent to it (#4197).
    expect(mockFetch.mock.calls.map(([url]) => String(url))).not.toContainEqual(
      expect.stringContaining('/corpus/import'),
    );
  });
});

describe('a pick that yields nothing', () => {
  test('says so without treating it as a failure', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: true, assets: null });
    const { getByTestId } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByTestId('seed-notice')).toBeTruthy();
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('while a run is going over', () => {
  test('keeps Choose files open throughout, and names the failure when a browser read times out', async () => {
    jest.useFakeTimers();
    setPlatform('web');
    globalRef.window = {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    } as unknown as Window & typeof globalThis;
    const browserFile = {
      size: 4,
      arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined),
    } as unknown as File;
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ ...asset('one.md'), file: browserFile }],
    });
    const { getByTestId } = render(<SeedCorpusScreen />);

    await act(async () => {
      fireEvent.press(getByTestId('seed-choose-button'));
      await Promise.resolve();
    });
    // Open while a run is going, so more can be queued behind it (#3772).
    expect(getByTestId('seed-choose-button').props.accessibilityState.disabled).toBe(false);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(SEED_DOCUMENT_READ_TIMEOUT_MS);
    });

    expect(getByTestId('seed-item-status-seed-0').props.children).toBe(
      SEED_STATUS_LINES.unreadable,
    );
    expect(getByTestId('seed-choose-button').props.accessibilityState.disabled).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('shows how far along the whole run is, not only a disabled button', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    fireEvent.press(getByTestId('seed-choose-button'));

    await waitFor(() => {
      expect(getByTestId('seed-progress')).toBeTruthy();
    });
    expect(getByTestId('seed-progress-line').props.children).toContain('1 of 2');

    await act(async () => {
      held.release();
    });
    await waitFor(() => {
      expect(queryByTestId('seed-progress')).toBeNull();
    });
  });

  test('says nothing about progress before anything has been picked', () => {
    const { queryByTestId } = render(<SeedCorpusScreen />);

    expect(queryByTestId('seed-progress')).toBeNull();
  });
});

describe('leaving the screen, and coming back (#3772)', () => {
  test('nothing holds the exit: no leave prompt is armed, even mid-run', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    fireEvent.press(getByTestId('seed-choose-button'));
    await waitFor(() => {
      expect(getByTestId('seed-progress')).toBeTruthy();
    });

    expect(mockListeners.has('beforeRemove')).toBe(false);
    expect(queryByTestId('seed-leave-prompt')).toBeNull();
    await act(async () => {
      held.release();
    });
  });

  test('says plainly that the run carries on in the app and stops if the tab closes', async () => {
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply);
    const { getByTestId, getByText, queryByTestId } = render(<SeedCorpusScreen />);
    expect(queryByTestId('seed-background-note')).toBeNull();
    fireEvent.press(getByTestId('seed-choose-button'));

    await waitFor(() => {
      expect(getByText(SEED_BACKGROUND_NOTE)).toBeTruthy();
    });
    await act(async () => {
      held.release();
    });
    await waitFor(() => {
      expect(queryByTestId('seed-background-note')).toBeNull();
    });
  });

  test('leaving mid-run carries on, and the screen opened again shows every row landed', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const first = render(<SeedCorpusScreen />);
    fireEvent.press(first.getByTestId('seed-choose-button'));
    await waitFor(() => {
      expect(first.getByTestId('seed-progress')).toBeTruthy();
    });

    first.unmount();
    await act(async () => {
      held.release();
    });
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    const again = render(<SeedCorpusScreen />);
    for (const id of ['seed-0', 'seed-1', 'seed-2']) {
      expect(again.getByTestId(`seed-item-status-${id}`).props.children).toBe(
        SEED_STATUS_LINES.ingested,
      );
    }
  });
});

describe('queueing more while a run is going over (#3772)', () => {
  test('a second pick is queued as its own batch, under its own header', async () => {
    getDocumentAsync
      .mockResolvedValueOnce({ canceled: false, assets: [asset('one.md'), asset('two.md')] })
      .mockResolvedValueOnce({ canceled: false, assets: [asset('three.md')] });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { getByTestId } = render(<SeedCorpusScreen />);
    fireEvent.press(getByTestId('seed-choose-button'));
    await waitFor(() => {
      expect(getByTestId('seed-progress')).toBeTruthy();
    });

    await chooseFiles(getByTestId);

    expect(getByTestId('seed-batch-header-batch-0').props.children).toBe('Uploading · 2 remaining');
    expect(getByTestId('seed-batch-header-batch-1').props.children).toBe('Queued · 1 file');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      held.release();
    });
    await waitFor(() => {
      expect(getByTestId('seed-batch-header-batch-1').props.children).toBe('Done · 1 file');
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  test('a queued batch can be stopped on its own', async () => {
    getDocumentAsync
      .mockResolvedValueOnce({ canceled: false, assets: [asset('one.md')] })
      .mockResolvedValueOnce({ canceled: false, assets: [asset('two.md')] });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    fireEvent.press(getByTestId('seed-choose-button'));
    await waitFor(() => {
      expect(getByTestId('seed-progress')).toBeTruthy();
    });
    await chooseFiles(getByTestId);

    fireEvent.press(getByTestId('seed-batch-stop-batch-1'));
    await act(async () => {
      held.release();
    });

    await waitFor(() => {
      expect(queryByTestId('seed-progress')).toBeNull();
    });
    expect(getByTestId('seed-item-status-seed-1').props.children).toBe(SEED_STATUS_LINES.cancelled);
    expect(queryByTestId('seed-batch-stop-batch-1')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('the whole queue can be stopped, and the document already sent still lands', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md'), asset('three.md')],
    });
    const held = heldVaultReply();
    mockFetch.mockReturnValueOnce(held.reply).mockReturnValue(vaultReply('accepted'));
    const { getByTestId, getByText, queryByTestId } = render(<SeedCorpusScreen />);
    fireEvent.press(getByTestId('seed-choose-button'));
    await waitFor(() => {
      expect(getByTestId('seed-progress')).toBeTruthy();
    });

    fireEvent.press(getByText(SEED_STOP_ALL_LABEL));
    await act(async () => {
      held.release();
    });

    await waitFor(() => {
      expect(queryByTestId('seed-stop-all')).toBeNull();
    });
    expect(getByTestId('seed-item-status-seed-0').props.children).toBe(SEED_STATUS_LINES.ingested);
    expect(getByTestId('seed-item-status-seed-2').props.children).toBe(SEED_STATUS_LINES.cancelled);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('an account with nowhere to keep a document yet (#3017)', () => {
  test('invites it to give its corpus a place, instead of offering a picker', async () => {
    mockVaultConnectionFetch.mockImplementation(() => vaultConnectionReply(false, null));
    const { getByTestId, queryByTestId, getByText } = render(<SeedCorpusScreen />);

    await waitFor(() => expect(getByTestId('seed-vault-invitation')).toBeTruthy());

    expect(getByTestId('seed-corpus-screen')).toBeTruthy();
    expect(getByText(SEED_VAULT_INVITATION)).toBeTruthy();
    expect(queryByTestId('seed-choose-button')).toBeNull();
    expect(queryByTestId('privacy-tier-intimate')).toBeNull();
    expect(queryByTestId('privacy-tier-personal')).toBeNull();
  });

  test('the way there is a button, named for the place, that opens it', async () => {
    mockVaultConnectionFetch.mockImplementation(() => vaultConnectionReply(false, null));
    const { getByTestId } = render(<SeedCorpusScreen />);

    const link = await waitFor(() => getByTestId('seed-vault-invitation-link'));
    expect(link.props.accessibilityRole).toBe('button');
    expect(link.props.accessibilityLabel).toBe(SEED_VAULT_INVITATION_LINK_LABEL);
    fireEvent.press(link);

    expect(mockNavigate).toHaveBeenCalledWith('VaultSettings');
    expect(mockNavigate).not.toHaveBeenCalledWith('CorpusConsent');
  });

  test('sends nothing to the import route, whatever is pressed', async () => {
    // A document is waiting in the picker, so any control on this screen that
    // could start a run would send it. Every button is pressed; none may open
    // the picker or reach the import route.
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('notes.md')] });
    mockFetch.mockReturnValue(corpusReply('vault_required'));
    mockVaultConnectionFetch.mockImplementation(() => vaultConnectionReply(false, null));
    const { getByTestId, getAllByRole } = render(<SeedCorpusScreen />);
    await waitFor(() => expect(getByTestId('seed-vault-invitation')).toBeTruthy());

    const buttons = getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      await act(async () => {
        fireEvent.press(button);
      });
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(getDocumentAsync).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('keeps the picker when the vault read fails: unknown is not none', async () => {
    mockVaultConnectionFetch.mockImplementation(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }),
    );
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    await waitFor(() => expect(mockVaultConnectionFetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(getByTestId('seed-choose-button')).toBeTruthy();
    expect(queryByTestId('seed-vault-invitation')).toBeNull();
  });

  test('keeps the picker while the vault read is still out', () => {
    mockVaultConnectionFetch.mockImplementation(() => new Promise(() => undefined));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    expect(getByTestId('seed-choose-button')).toBeTruthy();
    expect(queryByTestId('seed-vault-invitation')).toBeNull();
  });

  test("keeps the picker for the deployment-wide vault's owner (#3608)", async () => {
    mockVaultConnectionFetch.mockImplementation(() =>
      vaultConnectionReply(true, null, 'deployment'),
    );
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    await waitFor(() => expect(mockVaultConnectionFetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(getByTestId('seed-choose-button')).toBeTruthy();
    expect(queryByTestId('seed-vault-invitation')).toBeNull();
  });

  test('keeps the picker for a managed vault, which is answered with no address', async () => {
    mockVaultConnectionFetch.mockImplementation(() => vaultConnectionReply(true, null));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    await waitFor(() => expect(mockVaultConnectionFetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(getByTestId('seed-choose-button')).toBeTruthy();
    expect(queryByTestId('seed-vault-invitation')).toBeNull();
  });
});

describe('the ones that did not go over (#3556)', () => {
  function refused(status: number, retryAfter: string | null = null) {
    return Promise.resolve({
      ok: false,
      status,
      headers: new Headers(retryAfter === null ? {} : { 'Retry-After': retryAfter }),
      json: () => Promise.resolve({ detail: 'refused' }),
    });
  }

  test('offers them again, counted, and sends only those', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('one.md'), asset('two.md')],
    });
    mockFetch
      .mockReturnValueOnce(vaultReply('accepted'))
      .mockReturnValueOnce(refused(422))
      .mockReturnValue(vaultReply('accepted'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    expect(queryByTestId('seed-retry-button')).toBeNull();
    await chooseFiles(getByTestId);
    await waitFor(() => {
      expect(getByTestId('seed-retry-button')).toBeTruthy();
    });
    expect(getByTestId('seed-retry-button').props.accessibilityLabel).toBe('Try that one again');

    await act(async () => {
      fireEvent.press(getByTestId('seed-retry-button'));
    });

    await waitFor(() => {
      expect(queryByTestId('seed-retry-button')).toBeNull();
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(mockFetch.mock.calls[2][1].body).filename).toBe('two.md');
    expect(getByTestId('seed-item-status-seed-1').props.children).toBe(SEED_STATUS_LINES.ingested);
  });

  test('a 429 shows a calm wait, then the document goes over', async () => {
    jest.useFakeTimers();
    getDocumentAsync.mockResolvedValue({ canceled: false, assets: [asset('one.md')] });
    mockFetch.mockReturnValueOnce(refused(429, '5')).mockReturnValue(vaultReply('accepted'));
    const { getByTestId, queryByTestId } = render(<SeedCorpusScreen />);

    await chooseFiles(getByTestId);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(getByTestId('seed-item-status-seed-0').props.children).toBe(SEED_STATUS_LINES.waiting);
    expect(getByTestId('seed-progress-line').props.children).toBe(SEED_PAUSED_PROGRESS_LINE);
    expect(queryByTestId('seed-retry-button')).toBeNull();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });

    expect(getByTestId('seed-item-status-seed-0').props.children).toBe(SEED_STATUS_LINES.ingested);
  });
});

describe('a managed Corpus (#3872)', () => {
  test('a file past what it takes says so at once and is never sent', async () => {
    mockVaultConnectionFetch.mockImplementation(() => vaultConnectionReply(true, null, 'managed'));
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('book.pdf', 2 * 1024 * 1024)],
    });
    const { getByTestId, getByText } = render(<SeedCorpusScreen />);
    await waitFor(() => {
      expect(mockVaultConnectionFetch).toHaveBeenCalled();
    });
    await act(async () => undefined);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(getByText(SEED_STATUS_LINES.managed_too_large)).toBeTruthy();
    });
    expect(SEED_STATUS_LINES.managed_too_large).toContain(MANAGED_SEED_DOCUMENT_LABEL);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mocked.__fileBase64).not.toHaveBeenCalled();
  });

  test('the same file goes over to a vault kept at its own address', async () => {
    getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [asset('book.pdf', 2 * 1024 * 1024)],
    });
    mockFetch.mockReturnValue(vaultReply('accepted'));
    const { getByTestId } = render(<SeedCorpusScreen />);
    await waitFor(() => {
      expect(mockVaultConnectionFetch).toHaveBeenCalled();
    });
    await act(async () => undefined);

    await chooseFiles(getByTestId);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });
});
