/* global describe, test, expect, beforeEach, jest */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import React from 'react';

import SeedCorpusScreen from '../SeedCorpusScreen';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/** Setting a privacy level file by file, for files chosen one by one. */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    navigate: jest.fn(),
    dispatch: jest.fn(),
    addListener: () => () => undefined,
  }),
}));

jest.mock('@/features/Settings/useVaultPipeline', () => ({
  refreshVaultPipeline: () => Promise.resolve(false),
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

const mockImportFetch = jest.fn() as jest.Mock;
global.fetch = ((url: string, init?: RequestInit) =>
  String(url).endsWith('/vault/connection')
    ? Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ connected: true, vault_url: 'https://v.example', mcp_address: null }),
      })
    : mockImportFetch(url, init)) as unknown as typeof fetch;

const getDocumentAsync = DocumentPicker.getDocumentAsync as unknown as jest.Mock;
const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(512);
  getDocumentAsync.mockReset();
  getDocumentAsync.mockResolvedValue({
    canceled: false,
    assets: ['one.md', 'two.md'].map((name) => ({
      name,
      uri: `file:///cache/${name}`,
      size: 512,
      lastModified: 0,
    })),
  });
  mockImportFetch.mockReset();
  mockImportFetch.mockImplementation(() =>
    Promise.resolve({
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
    }),
  );
});

async function chooseFiles(screen: ReturnType<typeof render>): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId('seed-choose-button'));
  });
}

describe('setting a level file by file on the seeding screen', () => {
  test('is off at first: chosen files go at once, at the level for everything', async () => {
    const screen = render(<SeedCorpusScreen />);
    expect(screen.getByTestId('seed-per-file-switch').props.value).toBe(false);

    await chooseFiles(screen);

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('seed-file-review')).toBeNull();
  });

  test('switched on, files wait in a review and each goes at its own level', async () => {
    const screen = render(<SeedCorpusScreen />);
    fireEvent(screen.getByTestId('seed-per-file-switch'), 'valueChange', true);
    await chooseFiles(screen);

    expect(screen.getByTestId('seed-file-path-1')).toHaveTextContent('two.md');
    expect(screen.getByTestId('seed-choose-button')).toBeDisabled();
    expect(mockImportFetch).not.toHaveBeenCalled();

    fireEvent.press(screen.getByTestId('seed-file-level-1'));
    fireEvent.press(screen.getByTestId('seed-file-level-1-public'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('seed-file-start'));
    });

    await waitFor(() => expect(mockImportFetch).toHaveBeenCalledTimes(2));
    const levels = mockImportFetch.mock.calls.map(
      ([, init]) => (JSON.parse(String(init.body)) as { classification: string }).classification,
    );
    expect(levels).toEqual(['personal', 'public']);
    expect(screen.queryByTestId('seed-file-review')).toBeNull();
  });

  test('puts the files aside without sending any', async () => {
    const screen = render(<SeedCorpusScreen />);
    fireEvent(screen.getByTestId('seed-per-file-switch'), 'valueChange', true);
    await chooseFiles(screen);

    fireEvent.press(screen.getByTestId('seed-file-dismiss'));

    expect(screen.queryByTestId('seed-file-review')).toBeNull();
    expect(screen.getByTestId('seed-choose-button')).toBeEnabled();
    expect(mockImportFetch).not.toHaveBeenCalled();
  });
});
