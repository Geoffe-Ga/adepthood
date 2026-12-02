/* eslint-env jest */
/**
 * #3878: one notice per finished upload run, waiting in Prompts. It says what
 * the Corpus did with how many documents sent on which day, opens the Corpus
 * dashboard, and is set aside in one tap -- on the server, so it stays gone.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

import type { BulkImportNotice } from '@/api';

const mockNotices = jest.fn() as jest.MockedFunction<() => Promise<BulkImportNotice[]>>;
const mockDismiss = jest.fn() as jest.MockedFunction<(_through: string) => Promise<void>>;
const mockNavigate = jest.fn();

jest.mock('@/api', () => ({
  corpus: {
    importNotices: (...a: unknown[]) =>
      (mockNotices as unknown as (...x: unknown[]) => unknown)(...a),
    dismissImportNotices: (...a: unknown[]) =>
      (mockDismiss as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

const ImportNoticeStack = require('../ImportNoticeStack').default;
const { shownThrough, useImportNotices } = require('../useImportNotices');

const DONE: BulkImportNotice = {
  batch_id: 'a1'.repeat(16),
  outcome: 'done',
  landed: 40,
  sent_at: '2026-11-30T12:00:00+00:00',
  finished_at: '2026-12-01T04:40:00+00:00',
};
const STOPPED: BulkImportNotice = {
  ...DONE,
  batch_id: 'b2'.repeat(16),
  outcome: 'stopped',
  landed: 1,
  finished_at: '2026-12-01T09:15:00+00:00',
};

beforeEach(() => {
  mockNotices.mockReset();
  mockDismiss.mockReset();
  mockNavigate.mockReset();
  mockDismiss.mockResolvedValue(undefined);
});

describe('ImportNoticeStack', () => {
  it('renders nothing while there is no notice', async () => {
    mockNotices.mockResolvedValue([]);

    const { queryByTestId } = render(<ImportNoticeStack />);
    await waitFor(() => expect(mockNotices).toHaveBeenCalled());

    expect(queryByTestId('import-notice-stack')).toBeNull();
  });

  it('says what was done, with the count and the day it was sent', async () => {
    mockNotices.mockResolvedValue([DONE, STOPPED]);

    const { findByTestId, getByTestId } = render(<ImportNoticeStack />);

    const done = await findByTestId(`import-notice-${DONE.batch_id}`);
    expect(done).toHaveTextContent(/worked through the 40 documents you sent on November 30\./);
    expect(getByTestId(`import-notice-${STOPPED.batch_id}`)).toHaveTextContent(
      /stopped before it finished working through the 1 document you sent on November 30\./,
    );
  });

  it('opens the Corpus dashboard', async () => {
    mockNotices.mockResolvedValue([DONE]);

    const { findByTestId } = render(<ImportNoticeStack />);
    await findByTestId(`import-notice-${DONE.batch_id}`);
    fireEvent.press(await findByTestId('import-notice-open'));

    expect(mockNavigate).toHaveBeenCalledWith('VaultDashboard');
  });

  it('sets aside, in one tap and on the server, exactly the notices shown', async () => {
    mockNotices.mockResolvedValue([DONE, STOPPED]);

    const { findByTestId, queryByTestId } = render(<ImportNoticeStack />);
    await findByTestId(`import-notice-${DONE.batch_id}`);
    fireEvent.press(await findByTestId('import-notice-dismiss'));

    expect(mockDismiss).toHaveBeenCalledWith(STOPPED.finished_at);
    await waitFor(() => expect(queryByTestId('import-notice-stack')).toBeNull());
  });

  it('keeps the screen clear even when the dismissal does not land', async () => {
    mockNotices.mockResolvedValue([DONE]);
    mockDismiss.mockRejectedValue(new Error('offline'));

    const { findByTestId, queryByTestId } = render(<ImportNoticeStack />);
    fireEvent.press(await findByTestId('import-notice-dismiss'));

    await waitFor(() => expect(queryByTestId('import-notice-stack')).toBeNull());
  });

  it('stays quiet when the notices cannot be read', async () => {
    mockNotices.mockRejectedValue(new Error('offline'));

    const { queryByTestId } = render(<ImportNoticeStack />);
    await waitFor(() => expect(mockNotices).toHaveBeenCalled());

    expect(queryByTestId('import-notice-stack')).toBeNull();
  });
});

describe('shownThrough', () => {
  it('is the newest finished instant shown, whatever the order', () => {
    expect(shownThrough([STOPPED, DONE])).toBe(STOPPED.finished_at);
    expect(shownThrough([DONE, STOPPED])).toBe(STOPPED.finished_at);
    expect(shownThrough([])).toBeNull();
  });
});

describe('useImportNotices', () => {
  it('re-reads when the refresh key moves, so a notice that arrived since appears', async () => {
    mockNotices.mockResolvedValueOnce([]).mockResolvedValueOnce([DONE]);

    const { result, rerender } = renderHook(({ key }: { key: number }) => useImportNotices(key), {
      initialProps: { key: 0 },
    });
    await waitFor(() => expect(mockNotices).toHaveBeenCalledTimes(1));
    expect(result.current.notices).toEqual([]);

    await act(async () => {
      rerender({ key: 1 });
    });

    await waitFor(() => expect(result.current.notices).toEqual([DONE]));
  });
});
