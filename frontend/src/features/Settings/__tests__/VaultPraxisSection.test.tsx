/* global describe, test, expect, beforeEach, afterEach, jest */

const mockPraxis = jest.fn<Promise<VaultPraxisList>, []>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return { ...actual, vault: { praxis: () => mockPraxis() } };
});

import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import { refreshVaultPraxis } from '../useVaultPraxis';
import {
  PRAXIS_KEYWORD_LABEL,
  PRAXIS_STILL_LOADING,
  VAULT_PRAXIS_HEADING,
} from '../vaultPraxisCopy';
import { VaultPraxisSection } from '../VaultPraxisSection';

import type { VaultPraxisList, VaultPraxisPage } from '@/api';
import { touchTarget } from '@/design/tokens';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';

/**
 * Praxis in your Corpus (#3908): every page grouped by cadence, each openable,
 * keyword work labelled -- and nothing at all from a Corpus without the read.
 */

function page(overrides: Partial<VaultPraxisPage>): VaultPraxisPage {
  return {
    praxis_id: 'praxis-frag-abc',
    cadence: 'Daily',
    praxis_type: 'habit',
    status: 'proposed',
    title: 'A ten-minute morning sit',
    excerpt: 'Ten minutes, before the phone.',
    sources: [{ title: 'Morning sit', journal_entry_id: 42 }],
    derivation: { potential: 'model', cadence: 'model' },
    ...overrides,
  };
}

function listing(overrides: Partial<VaultPraxisList> = {}): VaultPraxisList {
  return {
    vault_status: 'ok',
    vault_unreachable: false,
    vault_waking: false,
    vault_answered: true,
    pages: [
      page({}),
      page({
        praxis_id: 'praxis-frag-def',
        cadence: 'Situational',
        praxis_type: 'insight',
        status: 'active',
        title: 'Fatigue is not failure',
        derivation: { potential: 'keyword', cadence: 'keyword' },
      }),
    ],
    keyword_derived: 1,
    ...overrides,
  };
}

async function renderWith(answer: VaultPraxisList, onOpen = jest.fn()) {
  mockPraxis.mockResolvedValue(answer);
  await act(async () => {
    await refreshVaultPraxis();
  });
  return { screen: render(<VaultPraxisSection expected onOpen={onOpen} />), onOpen };
}

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  setActiveUser(null);
});

describe('VaultPraxisSection', () => {
  test('lists every page grouped by cadence, in order, with the keyword count', async () => {
    const { screen } = await renderWith(listing());

    expect(screen.getByText(VAULT_PRAXIS_HEADING)).toBeTruthy();
    expect(screen.getByTestId('vault-praxis-summary')).toHaveTextContent(
      '2 pages · 1 found by keyword matching, not by the model',
    );
    expect(screen.getByTestId('vault-praxis-group-Daily')).toHaveTextContent(/Daily/);
    expect(screen.getByTestId('vault-praxis-group-Situational')).toHaveTextContent(
      /Fatigue is not failure/,
    );
    expect(screen.queryByTestId('vault-praxis-group-Seasonal')).toBeNull();
    expect(screen.getByTestId('vault-praxis-page-praxis-frag-abc')).toHaveTextContent(
      /Habit · Proposed/,
    );
  });

  test('labels only keyword-made pages, and never as the model’s', async () => {
    const { screen } = await renderWith(listing());

    expect(screen.getByTestId('vault-praxis-keyword-praxis-frag-def')).toHaveTextContent(
      PRAXIS_KEYWORD_LABEL,
    );
    expect(screen.queryByTestId('vault-praxis-keyword-praxis-frag-abc')).toBeNull();
  });

  test('a page whose cadence alone was keyword-chosen is still labelled', async () => {
    const mixed = page({ derivation: { potential: 'model', cadence: 'keyword' } });
    const { screen } = await renderWith(listing({ pages: [mixed], keyword_derived: 1 }));

    expect(screen.getByTestId('vault-praxis-keyword-praxis-frag-abc')).toBeTruthy();
    expect(screen.getByTestId('vault-praxis-summary')).toHaveTextContent(
      '1 page · all found by keyword matching, not by the model',
    );
  });

  test('pressing a page opens it by its id, on a row at least a touch target tall', async () => {
    const { screen, onOpen } = await renderWith(listing());
    const row = screen.getByTestId('vault-praxis-page-praxis-frag-def');

    fireEvent.press(row);

    expect(onOpen).toHaveBeenCalledWith('praxis-frag-def');
    expect(row).toHaveStyle({ minHeight: touchTarget.minimum });
  });

  test('an empty listing from a Corpus that answered says so', async () => {
    const { screen } = await renderWith(listing({ pages: [], keyword_derived: 0 }));

    expect(screen.getByTestId('vault-praxis-summary')).toHaveTextContent(
      'No praxis pages yet. They fill as practices surface in your writing.',
    );
  });

  test.each(['update_needed', 'not_connected'] as const)(
    'a %s Corpus renders no list at all',
    async (status) => {
      const { screen } = await renderWith(listing({ vault_status: status, pages: [] }));

      expect(screen.queryByTestId('vault-praxis')).toBeNull();
    },
  );

  test('an unreachable or failed read keeps the heading and says it is still loading', async () => {
    const { screen } = await renderWith(
      listing({ vault_status: 'unreachable', vault_unreachable: true, pages: [] }),
    );
    expect(screen.getByText(VAULT_PRAXIS_HEADING)).toBeTruthy();
    expect(screen.getByText(PRAXIS_STILL_LOADING)).toBeTruthy();
    expect(screen.queryByTestId('vault-praxis-summary')).toBeNull();

    mockPraxis.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await refreshVaultPraxis();
    });
    expect(screen.getByText(PRAXIS_STILL_LOADING)).toBeTruthy();
  });

  test('a list already shown stays when a later read brings none', async () => {
    const { screen } = await renderWith(listing());

    mockPraxis.mockResolvedValue(
      listing({ vault_status: 'unreachable', vault_unreachable: true, pages: [] }),
    );
    await act(async () => {
      await refreshVaultPraxis();
    });

    expect(screen.getByTestId('vault-praxis-page-praxis-frag-abc')).toBeTruthy();
    expect(screen.queryByText(PRAXIS_STILL_LOADING)).toBeNull();
  });

  test('an answer that lands after the account changed is dropped', async () => {
    let resolve: (value: VaultPraxisList) => void = () => undefined;
    mockPraxis.mockReturnValue(
      new Promise<VaultPraxisList>((done) => {
        resolve = done;
      }),
    );
    const pending = refreshVaultPraxis();
    resetAllStores();
    resolve(listing());
    await act(async () => {
      expect(await pending).toBe(false);
    });

    const screen = render(<VaultPraxisSection expected onOpen={jest.fn()} />);

    expect(screen.queryByTestId('vault-praxis-summary')).toBeNull();
  });
});
