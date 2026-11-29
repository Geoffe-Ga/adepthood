/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, []>();
const mockCheck = jest.fn<Promise<VaultReachabilityAnswer>, []>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return {
    ...actual,
    vault: {
      pipeline: () => mockPipeline(),
      checkReachability: () => mockCheck(),
      runPipeline: jest.fn(),
    },
  };
});

jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual<typeof React>('react');
  return {
    useFocusEffect: (effect: () => void) => {
      useEffect(() => effect(), [effect]);
    },
    useIsFocused: () => true,
  };
});

import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { VAULT_UNREACHABLE } from '../vaultCopy';
import { VAULT_DASHBOARD_READING_AGAIN, VAULT_DASHBOARD_WAKING } from '../vaultDashboardCopy';
import VaultDashboardScreen, { VAULT_WAKING_RETRY_DELAYS_MS } from '../VaultDashboardScreen';

import type { VaultPipeline, VaultReachabilityAnswer } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer } from '@/testing/vaultPipelineFixtures';

/**
 * A managed Corpus stops when idle, and the dashboard's own read wakes it:
 * the ~40 s boot outlasts the 10 s handshake. The page says the Corpus is
 * waking and reads again on its own before falling back to "not reachable";
 * and a "Check now" that finds it answering reads the page again instead of
 * leaving "Reachable just now" under a standing "Not reachable".
 */

const OUT = pipelineAnswer({ vault: null, vault_status: 'unreachable', vault_unreachable: true });
const WAKING: VaultPipeline = { ...OUT, vault_waking: true };
const UP = pipelineAnswer();

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  jest.useRealTimers();
  setActiveUser(null);
});

/** Advance through one scheduled re-read and let its answer land. */
async function nextRetry(index: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(VAULT_WAKING_RETRY_DELAYS_MS[index] ?? 0);
    await Promise.resolve();
  });
}

describe('a Corpus waking up', () => {
  test('says it is waking, reads again on its own, and shows its half once it is up', async () => {
    jest.useFakeTimers();
    mockPipeline.mockResolvedValueOnce(WAKING).mockResolvedValueOnce(WAKING).mockResolvedValue(UP);
    const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);

    expect(await screen.findByText(VAULT_DASHBOARD_WAKING)).toBeTruthy();
    expect(screen.queryByText(VAULT_UNREACHABLE)).toBeNull();

    await nextRetry(0);
    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
    await nextRetry(1);
    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(3));

    await waitFor(() => expect(screen.queryByTestId('vault-dashboard-waking')).toBeNull());
    expect(screen.queryByTestId('vault-dashboard-unreachable')).toBeNull();
    expect(screen.getByTestId('vault-dashboard-shape')).toBeTruthy();
  });

  test('falls back to "not reachable" once a minute of reading again finds it still asleep', async () => {
    jest.useFakeTimers();
    mockPipeline.mockResolvedValue(WAKING);
    const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);
    await screen.findByText(VAULT_DASHBOARD_WAKING);

    for (const [index] of VAULT_WAKING_RETRY_DELAYS_MS.entries()) {
      await nextRetry(index);
      await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(index + 2));
    }

    expect(await screen.findByText(VAULT_UNREACHABLE)).toBeTruthy();
    expect(screen.queryByText(VAULT_DASHBOARD_WAKING)).toBeNull();
    const reads = mockPipeline.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(VAULT_WAKING_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
      await Promise.resolve();
    });
    expect(mockPipeline).toHaveBeenCalledTimes(reads);
  });

  test('a refused vault is the outage at once, and is never read again on its own', async () => {
    jest.useFakeTimers();
    mockPipeline.mockResolvedValue(OUT);
    const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);

    expect(await screen.findByText(VAULT_UNREACHABLE)).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(VAULT_WAKING_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
      await Promise.resolve();
    });
    expect(mockPipeline).toHaveBeenCalledTimes(1);
  });
});

describe('Check now on the dashboard', () => {
  test('finding the Corpus answering reads the page again, never "reachable" under "not reachable"', async () => {
    let releaseReRead: (answer: VaultPipeline) => void = () => undefined;
    mockPipeline.mockResolvedValueOnce(OUT).mockReturnValueOnce(
      new Promise<VaultPipeline>((resolve) => {
        releaseReRead = resolve;
      }),
    );
    mockCheck.mockResolvedValue({ state: 'reachable', checked_at: '2026-11-28T09:00:00Z' });
    const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);
    await screen.findByText(VAULT_UNREACHABLE);

    fireEvent.press(screen.getByTestId('vault-check-now'));

    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('vault-dashboard-unreachable-line')).toHaveTextContent(
      VAULT_DASHBOARD_READING_AGAIN,
    );
    expect(screen.queryByText(VAULT_UNREACHABLE)).toBeNull();

    await act(async () => {
      releaseReRead(UP);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId('vault-dashboard-unreachable')).toBeNull());
    expect(screen.getByTestId('vault-dashboard-shape')).toBeTruthy();
  });

  test('a check that still finds it out reads nothing again', async () => {
    mockPipeline.mockResolvedValue(OUT);
    mockCheck.mockResolvedValue({ state: 'unreachable', checked_at: '2026-11-28T09:00:00Z' });
    const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);
    await screen.findByText(VAULT_UNREACHABLE);

    fireEvent.press(screen.getByTestId('vault-check-now'));

    await waitFor(() => expect(mockCheck).toHaveBeenCalledTimes(1));
    await screen.findByTestId('vault-reachability-result');
    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('vault-dashboard-unreachable-line')).toHaveTextContent(
      VAULT_UNREACHABLE,
    );
  });
});
