/* global describe, test, expect, beforeEach, jest */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { GENESIS_HASH, rowHash, type ChainRow } from '../accessChain';
import { READERS_PAGE_SIZE } from '../corpusReaders';
import {
  READERS_CHANGED_TITLE,
  READERS_EMPTY,
  READERS_HEADING,
  READERS_NOT_YOU,
  READERS_REFUSED,
  READERS_UNAVAILABLE,
  READERS_VAULT_RECORD_CHANGED,
} from '../corpusReadersCopy';
import CorpusReadersList from '../CorpusReadersList';
import { MANAGED_STORAGE_ACCESS } from '../managedVaultAccessCopy';

import { vault, type AccessLog, type AccessLogRow } from '@/api';
import { loadAccessLogHead, saveAccessLogHead } from '@/storage/accessLogHeadStorage';

/**
 * "Who has read your Corpus", rendered against a mocked client (#3886).
 *
 * Pinned here: the list shows the server's words, a grant's reason and the
 * quiet markers; a first look remembers the head it checked; a history that
 * was rewritten after this device saw it shows the fixed notice with details
 * to copy, and the old head is kept; and older pages append.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api');
  return { ...actual, vault: { accessLog: jest.fn() } };
});

jest.mock('@/storage/accessLogHeadStorage', () => ({
  loadAccessLogHead: jest.fn(),
  saveAccessLogHead: jest.fn(() => Promise.resolve()),
}));

jest.mock('@/utils/clipboard', () => ({ copyToClipboard: jest.fn(() => Promise.resolve(true)) }));

const mockAccessLog = vault.accessLog as jest.MockedFunction<typeof vault.accessLog>;
const mockLoad = loadAccessLogHead as jest.MockedFunction<typeof loadAccessLogHead>;
const mockSave = saveAccessLogHead as jest.MockedFunction<typeof saveAccessLogHead>;

const VAULT = 'v'.repeat(64);

/** One row as the server sends it for the device's check. */
type WireRow = NonNullable<AccessLog['check']>['tail'][number];

/** A valid chain of ``count`` rows from genesis. */
function chain(count: number): WireRow[] {
  const rows: WireRow[] = [];
  let prev = GENESIS_HASH;
  for (let seq = 1; seq <= count; seq += 1) {
    const row: WireRow = {
      seq,
      at: `2026-11-30T09:0${seq}:00Z`,
      consumer: 'adepthood',
      tool: 'creek.reflect',
      outcome: 'admitted',
      returns_content: true,
      on_behalf_of: 'background',
      prev,
      operator_reason: null,
    };
    rows.push(row);
    prev = rowHash(row);
  }
  return rows;
}

const YOU: AccessLogRow = {
  seq: 2,
  at: '2026-11-30T09:02:00Z',
  who: 'You, through the app',
  tool_label: 'Asked for a reflection',
  outcome: 'admitted',
  operator_reason: null,
  reason_label: null,
  not_started_by_you: false,
};
const SUPPORT: AccessLogRow = {
  ...YOU,
  seq: 3,
  who: 'Adepthood support, with your permission',
  tool_label: 'Looked at the balance of your writing',
  operator_reason: 'owner_requested_support',
  reason_label: 'You asked for help',
};
const STRANGER: AccessLogRow = {
  ...YOU,
  seq: 1,
  who: 'Adepthood',
  outcome: 'refused',
  not_started_by_you: true,
};

function answer(overrides: Partial<AccessLog> = {}): AccessLog {
  return {
    status: 'ok',
    vault: VAULT,
    rows: [SUPPORT, YOU, STRANGER],
    next_before: null,
    chain_broken_at: null,
    check: { since: 0, link: null, tail: chain(3), complete: true },
    ...overrides,
  };
}

beforeEach(() => {
  mockAccessLog.mockReset();
  mockLoad.mockReset();
  mockSave.mockClear();
  mockLoad.mockResolvedValue(null);
});

describe('CorpusReadersList', () => {
  test('opens by saying who can read managed storage, and how to avoid it (#3890)', async () => {
    mockAccessLog.mockResolvedValue(answer());
    const { findByTestId, getByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-list');
    expect(getByTestId('corpus-readers-operator-access')).toHaveTextContent(MANAGED_STORAGE_ACCESS);
  });

  test('names each reader in the server words, with a reason and quiet markers', async () => {
    mockAccessLog.mockResolvedValue(answer());
    const { findByTestId, getByText, getAllByText, queryByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-list');
    expect(getByText(READERS_HEADING)).toBeTruthy();
    expect(getByText('You asked for help')).toBeTruthy();
    expect(getAllByText(READERS_REFUSED)).toHaveLength(1);
    expect(getAllByText(READERS_NOT_YOU)).toHaveLength(1);
    expect(queryByTestId('corpus-readers-not-you-2')).toBeTruthy();
    expect(queryByTestId('corpus-readers-changed')).toBeNull();
    expect(mockAccessLog).toHaveBeenCalledWith({ limit: READERS_PAGE_SIZE, since: 0 });
  });

  test('a first look remembers the head it checked', async () => {
    mockAccessLog.mockResolvedValue(answer());
    const { findByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-list');
    const rows = chain(3);
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(VAULT, { seq: 3, hash: rowHash(rows[2] as ChainRow) }),
    );
  });

  test('a history rewritten after this device saw it shows the notice and keeps the old head', async () => {
    const seen = chain(3);
    mockLoad.mockResolvedValue({ vault: VAULT, seq: 3, hash: rowHash(seen[2] as ChainRow) });
    // Someone removed row 2 on the server and re-chained the rest: row 3 is now different.
    const rewrittenThird: WireRow = { ...(seen[2] as WireRow), seq: 3, tool: 'creek.wheel' };
    mockAccessLog.mockResolvedValue(
      answer({ check: { since: 3, link: rewrittenThird, tail: [], complete: true } }),
    );
    const { findByTestId, getByText, getByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-changed');
    expect(getByText(READERS_CHANGED_TITLE)).toBeTruthy();
    expect(getByTestId('corpus-readers-details').props.children).toContain('head_row_differs');
    expect(mockSave).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('corpus-readers-copy-details'));
    await findByTestId('corpus-readers-copy-details');
  });

  test('rows that continue the remembered head move it forward without a notice', async () => {
    const rows = chain(4);
    mockLoad.mockResolvedValue({ vault: VAULT, seq: 3, hash: rowHash(rows[2] as ChainRow) });
    mockAccessLog.mockResolvedValue(
      answer({
        check: { since: 3, link: rows[2] as WireRow, tail: [rows[3] as WireRow], complete: true },
      }),
    );
    const { findByTestId, queryByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-list');
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(VAULT, { seq: 4, hash: rowHash(rows[3] as ChainRow) }),
    );
    expect(queryByTestId('corpus-readers-changed')).toBeNull();
    expect(mockAccessLog).toHaveBeenCalledWith({ limit: READERS_PAGE_SIZE, since: 3 });
  });

  test('a head remembered for another vault starts over from the beginning', async () => {
    mockLoad.mockResolvedValue({ vault: 'o'.repeat(64), seq: 9, hash: 'a'.repeat(64) });
    mockAccessLog.mockResolvedValue(answer());
    const { findByTestId, queryByTestId } = render(<CorpusReadersList />);

    await findByTestId('corpus-readers-list');
    await waitFor(() => expect(mockSave).toHaveBeenCalled());
    expect(mockAccessLog).toHaveBeenLastCalledWith({ limit: 1, since: 0 });
    expect(queryByTestId('corpus-readers-changed')).toBeNull();
  });

  test('says when the Corpus record stopped matching the copy', async () => {
    mockAccessLog.mockResolvedValue(answer({ chain_broken_at: '2026-11-30T10:00:00Z' }));
    const { findByText } = render(<CorpusReadersList />);

    expect(await findByText(READERS_VAULT_RECORD_CHANGED)).toBeTruthy();
  });

  test('an empty list and an unavailable one say different things', async () => {
    mockAccessLog.mockResolvedValueOnce(answer({ rows: [] }));
    const empty = render(<CorpusReadersList />);
    expect(await empty.findByText(READERS_EMPTY)).toBeTruthy();
    empty.unmount();

    mockAccessLog.mockResolvedValueOnce(answer({ status: 'unavailable', vault: null, rows: [] }));
    const unavailable = render(<CorpusReadersList />);
    expect(await unavailable.findByText(READERS_UNAVAILABLE)).toBeTruthy();
    unavailable.unmount();

    mockAccessLog.mockRejectedValueOnce(new Error('offline'));
    const failed = render(<CorpusReadersList />);
    expect(await failed.findByText(READERS_UNAVAILABLE)).toBeTruthy();
  });

  test('show older appends the next page', async () => {
    mockAccessLog
      .mockResolvedValueOnce(answer({ rows: [SUPPORT], next_before: 3 }))
      .mockResolvedValueOnce(answer({ rows: [YOU, STRANGER], next_before: null, check: null }));
    const { findByTestId, queryByTestId } = render(<CorpusReadersList />);

    fireEvent.press(await findByTestId('corpus-readers-older'));

    await findByTestId('corpus-readers-row-2');
    expect(mockAccessLog).toHaveBeenLastCalledWith({ limit: READERS_PAGE_SIZE, before: 3 });
    expect(queryByTestId('corpus-readers-older')).toBeNull();
  });
});
