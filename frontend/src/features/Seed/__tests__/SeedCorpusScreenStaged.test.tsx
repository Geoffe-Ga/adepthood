/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import React from 'react';

import { SEED_STATUS_LINES } from '../seedCopy';
import SeedCorpusScreen from '../SeedCorpusScreen';

import type { UploadReceipt } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer, receipt } from '@/testing/vaultPipelineFixtures';

/**
 * The Seed screen, end to end through its own fetch (#4073): a document a busy
 * vault staged is counted on its own, and once the server's recovery loop has
 * written the receipt its job earned, the row and the run's counts follow it.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    navigate: jest.fn(),
    dispatch: jest.fn(),
    addListener: () => () => undefined,
  }),
}));

const PIPELINE_PATH = '/vault/pipeline';

/** An earlier send of the same file, already on the account before this run. */
const EARLIER = receipt({ id: 5, filename: 'essay.md' });

let receipts: UploadReceipt[] = [EARLIER];
const pipelineReads = jest.fn();

function json(status: number, body: unknown): Promise<unknown> {
  return Promise.resolve({ ok: true, status, json: () => Promise.resolve(body) });
}

const IMPORT_STAGED = {
  destination: 'vault',
  stored: false,
  vault_status: 'staged',
  vault_ref: null,
  tags: [],
  corpus_status: null,
  fragment_id: null,
  message: 'Your Corpus was busy, so it kept this to file once it is free.',
};

global.fetch = ((url: string) => {
  const path = new URL(String(url)).pathname;
  if (path === '/vault/connection') {
    return json(200, { connected: true, vault_url: 'https://v.example', mcp_address: null });
  }
  if (path === PIPELINE_PATH) {
    pipelineReads();
    return json(200, pipelineAnswer({ recent_uploads: receipts }));
  }
  return json(202, IMPORT_STAGED);
}) as unknown as typeof fetch;

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;
const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

beforeEach(() => {
  jest.clearAllMocks();
  receipts = [EARLIER];
  setActiveUser(1);
  resetAllStores();
  getDocumentAsync.mockResolvedValue({
    canceled: false,
    assets: [{ name: 'essay.md', uri: 'file:///cache/essay.md', size: 512, lastModified: 0 }],
  });
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(512);
});

afterEach(() => {
  setActiveUser(null);
});

describe('a document the vault kept to file later', () => {
  test('is counted as staged, then as what its receipt says once the job lands', async () => {
    const first = render(<SeedCorpusScreen />);
    await act(async () => {
      fireEvent.press(first.getByTestId('seed-choose-button'));
    });

    await waitFor(() =>
      expect(first.getByTestId('seed-summary')).toHaveTextContent(
        '0 landed · 0 failed · 0 remaining · 0 skipped · 1 kept by your Corpus, filed once it is free',
      ),
    );
    expect(first.getByText(SEED_STATUS_LINES.staged)).toBeTruthy();
    expect(first.queryByTestId('seed-summary-unconfirmed')).toBeNull();
    // The first read after it was staged holds only the earlier send's receipt.
    await waitFor(() => expect(pipelineReads).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(first.getByTestId('seed-summary')).toHaveTextContent(/1 kept by your Corpus/u);

    // The recovery loop settles the job and writes its receipt; the writer
    // comes back to the screen, which reads the receipts again at once.
    first.unmount();
    receipts = [receipt({ id: 6, filename: 'essay.md' }), EARLIER];
    const back = render(<SeedCorpusScreen />);

    await waitFor(() =>
      expect(back.getByTestId('seed-summary')).toHaveTextContent(
        '1 landed · 0 failed · 0 remaining · 0 skipped',
      ),
    );
    expect(back.queryByText(SEED_STATUS_LINES.staged)).toBeNull();
  });
});
