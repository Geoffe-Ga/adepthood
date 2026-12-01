/* global describe, test, expect, beforeEach, afterEach, jest */

const mockPraxisPage = jest.fn<Promise<VaultPraxisDetail>, [string]>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return { ...actual, vault: { praxisPage: (id: string) => mockPraxisPage(id) } };
});

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual<typeof React>('react');
  return {
    useFocusEffect: (effect: () => void) => {
      useEffect(() => effect(), [effect]);
    },
  };
});

import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { VAULT_DASHBOARD_UNREACHABLE } from '../vaultDashboardCopy';
import {
  PRAXIS_KEYWORD_LABEL,
  PRAXIS_NOT_AVAILABLE,
  PRAXIS_READ_FAILURE,
} from '../vaultPraxisCopy';
import VaultPraxisPageScreen, { failedRead } from '../VaultPraxisPageScreen';

import { ApiError, type VaultPraxisDetail } from '@/api';
import { touchTarget } from '@/design/tokens';
import { setActiveUser } from '@/storage/userScope';

/**
 * One Praxis page (#3908): its markdown, who made it, and what it was drawn
 * from -- a link only to the reader's own entry -- or a sentence for why it
 * could not be opened, never "deleted".
 */

const PAGE_ID = 'praxis-frag-abc';

function detail(overrides: Partial<VaultPraxisDetail['page']> = {}): VaultPraxisDetail {
  return {
    page: {
      praxis_id: PAGE_ID,
      cadence: 'Daily',
      praxis_type: 'habit',
      status: 'proposed',
      title: 'A ten-minute morning sit',
      excerpt: 'Ten minutes.',
      sources: [
        { title: 'Morning sit', journal_entry_id: 42 },
        { title: 'An uploaded essay', journal_entry_id: null },
      ],
      derivation: { potential: 'model', cadence: 'model' },
      ...overrides,
    },
    markdown: 'Ten minutes, **before** the phone.',
  };
}

function apiError(status: number, detailToken: string): ApiError {
  return new ApiError(status, detailToken);
}

function renderScreen(navigate = jest.fn()) {
  const screen = render(
    <VaultPraxisPageScreen route={{ params: { praxisId: PAGE_ID } }} navigation={{ navigate }} />,
  );
  return { screen, navigate };
}

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
});

afterEach(() => {
  setActiveUser(null);
});

describe('VaultPraxisPageScreen', () => {
  test('renders the page, its kind, and its markdown, asking for the id it was given', async () => {
    mockPraxisPage.mockResolvedValue(detail());
    const { screen } = renderScreen();

    await waitFor(() => expect(screen.getByTestId('praxis-page-markdown')).toBeTruthy());
    expect(mockPraxisPage).toHaveBeenCalledWith(PAGE_ID);
    expect(screen.getByText('A ten-minute morning sit')).toBeTruthy();
    expect(screen.getByTestId('praxis-page-meta')).toHaveTextContent('Habit · Proposed');
    expect(screen.getByTestId('praxis-page-markdown')).toHaveTextContent(
      'Ten minutes, before the phone.',
    );
    expect(screen.queryByTestId('praxis-page-keyword')).toBeNull();
  });

  test('a source that is the reader’s own entry opens it; any other has no link', async () => {
    mockPraxisPage.mockResolvedValue(detail());
    const { screen, navigate } = renderScreen();
    await waitFor(() => expect(screen.getByTestId('praxis-source-link-0')).toBeTruthy());

    const link = screen.getByTestId('praxis-source-link-0');
    fireEvent.press(link);

    expect(navigate).toHaveBeenCalledWith('JournalEntry', { entryId: 42 });
    expect(link).toHaveStyle({ minHeight: touchTarget.minimum });
    expect(screen.getByTestId('praxis-source-1')).toHaveTextContent('An uploaded essay');
    expect(screen.queryByTestId('praxis-source-link-1')).toBeNull();
  });

  test('a keyword-made page says so', async () => {
    mockPraxisPage.mockResolvedValue(
      detail({ derivation: { potential: 'keyword', cadence: 'model' } }),
    );
    const { screen } = renderScreen();

    await waitFor(() =>
      expect(screen.getByTestId('praxis-page-keyword')).toHaveTextContent(PRAXIS_KEYWORD_LABEL),
    );
  });

  test('a page with no sources shows no Drawn from section', async () => {
    mockPraxisPage.mockResolvedValue(detail({ sources: [] }));
    const { screen } = renderScreen();

    await waitFor(() => expect(screen.getByTestId('praxis-page-markdown')).toBeTruthy());
    expect(screen.queryByTestId('praxis-page-sources')).toBeNull();
  });

  test('a refused id is not available, never deleted, and offers no retry', async () => {
    mockPraxisPage.mockRejectedValue(apiError(404, 'praxis_not_available'));
    const { screen } = renderScreen();

    await waitFor(() =>
      expect(screen.getByTestId('praxis-page-not-available')).toHaveTextContent(
        PRAXIS_NOT_AVAILABLE,
      ),
    );
    expect(PRAXIS_NOT_AVAILABLE).not.toMatch(/delet|gone|creek|vault/i);
    expect(screen.queryByTestId('praxis-page-retry')).toBeNull();
  });

  test('an unreachable Corpus shows the dashboard’s outage sentence, and retry reads again', async () => {
    mockPraxisPage.mockRejectedValueOnce(apiError(503, 'vault_unavailable'));
    mockPraxisPage.mockResolvedValueOnce(detail());
    const { screen } = renderScreen();

    await waitFor(() => expect(screen.getByText(VAULT_DASHBOARD_UNREACHABLE)).toBeTruthy());
    fireEvent.press(screen.getByTestId('praxis-page-retry'));

    await waitFor(() => expect(screen.getByTestId('praxis-page-markdown')).toBeTruthy());
    expect(mockPraxisPage).toHaveBeenCalledTimes(2);
  });

  test('any other failure says the page did not load', async () => {
    mockPraxisPage.mockRejectedValue(new Error('offline'));
    const { screen } = renderScreen();

    await waitFor(() =>
      expect(screen.getByTestId('praxis-page-failed')).toHaveTextContent(PRAXIS_READ_FAILURE, {
        exact: false,
      }),
    );
  });

  test('an answer that lands for an account no longer here is dropped', async () => {
    let resolve: (value: VaultPraxisDetail) => void = () => undefined;
    mockPraxisPage.mockReturnValue(
      new Promise<VaultPraxisDetail>((done) => {
        resolve = done;
      }),
    );
    const { screen } = renderScreen();
    setActiveUser(2);
    resolve(detail());

    await waitFor(() => expect(mockPraxisPage).toHaveBeenCalled());
    expect(screen.getByTestId('praxis-page-loading')).toBeTruthy();
  });

  test('failedRead classifies by status', () => {
    expect(failedRead(apiError(404, 'praxis_not_available'))).toEqual({ kind: 'not_available' });
    expect(failedRead(apiError(503, 'vault_unavailable'))).toEqual({ kind: 'unreachable' });
    expect(failedRead(apiError(409, 'praxis_unsupported'))).toEqual({ kind: 'failed' });
  });
});
