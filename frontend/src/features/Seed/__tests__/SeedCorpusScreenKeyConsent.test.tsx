/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
/**
 * The Seed screen asks once, before an upload run starts, whether the run may
 * use the owner's own AI key (#3815) -- only when a key is saved and the
 * storage that keeps the Corpus would spend its vendor -- and the documents of
 * the run never carry the key either way.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import React from 'react';

import SeedCorpusScreen from '../SeedCorpusScreen';

import { LLM_API_KEY_HEADER, resetLlmApiKey, setLlmApiKeyGetter } from '@/api';
import { resetAllStores } from '@/store/registry';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';
// The drain's press is the settle store's, loaded app-wide by the queue indicator.
import '@/store/useVaultSettleStore';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/features/Settings/useVaultPipeline', () => ({
  refreshVaultPipeline: () => Promise.resolve(false),
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), dispatch: jest.fn(), addListener: () => () => {} }),
}));

const KEY = 'sk-ant-api03-seedconsent3815'; // pragma: allowlist secret
const COMPLETE_PATH = '/corpus/import/complete';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;
const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

const RUN = {
  state: 'running',
  stop_reason: null,
  landed: 1,
  pass_settled: null,
  started_at: '2026-11-30T00:00:00Z',
  finished_at: null,
};

/** Answer every route the screen reaches, with ``vendors`` as the vault's answer. */
function serve(vendors: readonly string[]): void {
  mockFetch.mockImplementation((url: string, init?: { body?: string }) => {
    const path = new URL(url).pathname;
    if (path === '/vault/connection') {
      return json(200, { connected: true, vault_url: 'https://v.example', mcp_address: null });
    }
    if (path === '/user/vault-key-vendors') return json(200, { vendors });
    if (path === COMPLETE_PATH) {
      const batch = (JSON.parse(init?.body ?? '{}') as { batch_id?: string }).batch_id;
      return json(202, { run: { batch_id: batch, ...RUN } });
    }
    if (path.startsWith(COMPLETE_PATH)) return json(200, { run: null });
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
  });
}

function headersTo(path: string): (string | undefined)[] {
  return (mockFetch.mock.calls as [string, { headers?: Record<string, string> }][])
    .filter(([url]) => new URL(url).pathname === path)
    .map(([, init]) => init.headers?.[LLM_API_KEY_HEADER]);
}

async function choose(): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId('seed-choose-button'));
  });
}

beforeEach(() => {
  resetAllStores();
  resetLlmApiKey();
  setLlmApiKeyGetter(() => KEY);
  mockFetch.mockReset();
  getDocumentAsync.mockReset();
  getDocumentAsync.mockResolvedValue({
    canceled: false,
    assets: [{ name: 'one.md', uri: 'file:///cache/one.md', size: 512, lastModified: 0 }],
  });
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(512);
});

afterEach(() => {
  resetAllStores();
  resetLlmApiKey();
  setLlmApiKeyGetter(null);
});

describe("the Seed screen's key question (#3815)", () => {
  test('asks before the run starts, and "Use my key" lets only the press carry it', async () => {
    serve(['anthropic']);
    render(<SeedCorpusScreen />);

    await choose();
    expect(await screen.findByTestId('key-consent-dialog')).toBeTruthy();
    expect(screen.getByText('Use your own Anthropic key for this upload?')).toBeTruthy();
    expect(headersTo('/corpus/import')).toEqual([]);

    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Use my key' }));
    });

    await waitFor(() => expect(headersTo(COMPLETE_PATH)).toEqual([KEY]));
    expect(headersTo('/corpus/import')).toEqual([undefined]);
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
    expect(useUploadQueueStore.getState().lastDrain?.useKey).toBe(true);
  });

  test('"Not now" starts the same run with no key anywhere', async () => {
    serve(['anthropic']);
    render(<SeedCorpusScreen />);

    await choose();
    await act(async () => {
      fireEvent.press(await screen.findByRole('button', { name: 'Not now' }));
    });

    await waitFor(() => expect(headersTo(COMPLETE_PATH)).toEqual([undefined]));
    expect(headersTo('/corpus/import')).toEqual([undefined]);
  });

  test('is never asked when the storage would not spend the saved key', async () => {
    serve([]);
    render(<SeedCorpusScreen />);

    await choose();

    await waitFor(() => expect(headersTo(COMPLETE_PATH)).toEqual([undefined]));
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
  });
});
