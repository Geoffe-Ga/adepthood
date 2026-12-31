/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, []>();
const mockPraxis = jest.fn<Promise<VaultPraxisList>, []>();
let mockFocused = true;

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return {
    ...actual,
    vault: {
      pipeline: () => mockPipeline(),
      praxis: () => mockPraxis(),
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
    useIsFocused: () => mockFocused,
  };
});

import { act, render } from '@testing-library/react-native';
import React from 'react';

import {
  VAULT_DASHBOARD_LAST_NUMBERS,
  VAULT_DASHBOARD_NOT_ANSWERING,
  VAULT_DASHBOARD_STILL_LOADING,
  VAULT_DASHBOARD_WAKING,
} from '../vaultDashboardCopy';
import VaultDashboardScreen, {
  VAULT_DASHBOARD_POLL_INTERVAL_MS,
  VAULT_QUIET_RETRY_DELAYS_MS,
  VAULT_QUIET_RETRY_STEADY_MS,
} from '../VaultDashboardScreen';
import { PRAXIS_NONE_YET, PRAXIS_STILL_LOADING } from '../vaultPraxisCopy';

import type { VaultPipeline, VaultPraxisList } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer, stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * A Corpus on a small machine is often slow rather than gone. The page then
 * says so in one small line, keeps the numbers it had, and reads again by
 * itself -- its praxis list too -- with nothing to press (#4209, #4210).
 */

/** The Corpus answered, and its details did not come in time. */
const SLOW = pipelineAnswer({ vault: null, vault_status: 'unreachable', vault_unreachable: true });
const OUT: VaultPipeline = { ...SLOW, vault_answered: false };
const WAKING: VaultPipeline = { ...OUT, vault_waking: true };
const UP = pipelineAnswer();

const LISTED: VaultPraxisList = {
  vault_status: 'ok',
  vault_unreachable: false,
  vault_waking: false,
  vault_answered: true,
  pages: [],
  keyword_derived: 0,
};
const UNLISTED: VaultPraxisList = {
  ...LISTED,
  vault_status: 'unreachable',
  vault_unreachable: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockFocused = true;
  mockPraxis.mockResolvedValue(LISTED);
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  jest.useRealTimers();
  setActiveUser(null);
});

/** Let time pass, and whatever was read in it land. */
async function pass(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function open(): Promise<ReturnType<typeof render>> {
  const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);
  await pass(0);
  return screen;
}

describe('the one small line', () => {
  test.each([
    ['answered and is slow', SLOW, VAULT_DASHBOARD_STILL_LOADING],
    ['is waking up', WAKING, VAULT_DASHBOARD_WAKING],
    ['never answered', OUT, VAULT_DASHBOARD_NOT_ANSWERING],
  ])('says which it is for a Corpus that %s, with nothing to press', async (_, answer, line) => {
    mockPipeline.mockResolvedValue(answer);
    const screen = await open();

    const said = screen.getByTestId('vault-dashboard-still-loading');
    expect(said).toHaveTextContent(line, { exact: true });
    expect(said.props.accessibilityLiveRegion).toBe('polite');
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.queryByText('Check now')).toBeNull();
  });

  test('a Corpus that said everything gets no line', async () => {
    mockPipeline.mockResolvedValue(UP);
    const screen = await open();

    expect(screen.queryByTestId('vault-dashboard-still-loading')).toBeNull();
  });
});

describe('reading again by itself', () => {
  test('waits longer each time, then once a minute, until the Corpus answers', async () => {
    mockPipeline.mockResolvedValue(SLOW);
    const screen = await open();

    const waits = [
      ...VAULT_QUIET_RETRY_DELAYS_MS,
      VAULT_QUIET_RETRY_STEADY_MS,
      VAULT_QUIET_RETRY_STEADY_MS,
    ];
    for (const [index, wait] of waits.entries()) {
      await pass(wait - 1);
      expect(mockPipeline).toHaveBeenCalledTimes(index + 1);
      await pass(1);
      expect(mockPipeline).toHaveBeenCalledTimes(index + 2);
    }

    mockPipeline.mockResolvedValue(UP);
    await pass(VAULT_QUIET_RETRY_STEADY_MS);
    expect(screen.queryByTestId('vault-dashboard-still-loading')).toBeNull();
    expect(screen.getByTestId('vault-dashboard-shape')).toBeTruthy();
    const reads = mockPipeline.mock.calls.length;
    await pass(VAULT_QUIET_RETRY_STEADY_MS * 2);
    expect(mockPipeline).toHaveBeenCalledTimes(reads);
  });

  test('keeps the last numbers on the page and says they are the last ones', async () => {
    mockPipeline
      .mockResolvedValueOnce(pipelineAnswer({ stage_runs: [stageRun({ outcome: 'attempted' })] }))
      .mockResolvedValue({
        ...SLOW,
        recent_uploads: SLOW.recent_uploads.map((upload) => ({ ...upload, landed_in: null })),
      });
    const screen = await open();
    const landed = screen.getByTestId('vault-receipt-1');
    expect(landed).toHaveTextContent(/Landed in/u);

    await pass(VAULT_DASHBOARD_POLL_INTERVAL_MS);

    expect(screen.getByTestId('vault-dashboard-still-loading')).toHaveTextContent(
      `${VAULT_DASHBOARD_STILL_LOADING} ${VAULT_DASHBOARD_LAST_NUMBERS}`,
      { exact: true },
    );
    expect(screen.getByTestId('vault-dashboard-shape')).toBeTruthy();
    expect(screen.getByTestId('vault-receipt-1')).toHaveTextContent(/Landed in/u);
  });

  test('a page read that failed keeps the answer before it, says so, and is read again', async () => {
    mockPipeline
      .mockResolvedValueOnce(pipelineAnswer({ stage_runs: [stageRun({ outcome: 'attempted' })] }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(UP);
    const screen = await open();

    await pass(VAULT_DASHBOARD_POLL_INTERVAL_MS);
    expect(screen.getByTestId('vault-dashboard-still-loading')).toBeTruthy();

    await pass(VAULT_QUIET_RETRY_DELAYS_MS[0] ?? 0);
    expect(screen.queryByTestId('vault-dashboard-still-loading')).toBeNull();
  });

  test('a pass that is going adds no second reader while the Corpus is behind', async () => {
    mockPipeline.mockResolvedValue({ ...SLOW, stage_runs: [stageRun({ outcome: 'attempted' })] });
    await open();

    await pass((VAULT_QUIET_RETRY_DELAYS_MS[0] ?? 0) + VAULT_DASHBOARD_POLL_INTERVAL_MS - 1);

    expect(mockPipeline).toHaveBeenCalledTimes(2);
  });

  test('nothing is read while another screen is in front', async () => {
    mockFocused = false;
    mockPipeline.mockResolvedValue(SLOW);
    await open();

    await pass(VAULT_QUIET_RETRY_STEADY_MS * 3);

    expect(mockPipeline).toHaveBeenCalledTimes(1);
    expect(mockPraxis).toHaveBeenCalledTimes(1);
  });
});

describe('the praxis list', () => {
  test('a list that did not come is asked for again alone, and appears when it does', async () => {
    mockPipeline.mockResolvedValue(UP);
    mockPraxis.mockResolvedValueOnce(UNLISTED).mockRejectedValueOnce(new Error('offline'));
    const screen = await open();
    expect(screen.getByText(PRAXIS_STILL_LOADING)).toBeTruthy();

    await pass(VAULT_QUIET_RETRY_DELAYS_MS[0] ?? 0);
    expect(screen.getByText(PRAXIS_STILL_LOADING)).toBeTruthy();
    await pass(VAULT_QUIET_RETRY_DELAYS_MS[1] ?? 0);

    expect(screen.getByText(PRAXIS_NONE_YET)).toBeTruthy();
    expect(mockPraxis).toHaveBeenCalledTimes(3);
    expect(mockPipeline).toHaveBeenCalledTimes(1);
  });

  test('once listed it is not read again by the poll of a going pass', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({ stage_runs: [stageRun({ outcome: 'attempted' })] }),
    );
    await open();

    await pass(VAULT_DASHBOARD_POLL_INTERVAL_MS * 3);

    expect(mockPipeline.mock.calls.length).toBeGreaterThan(2);
    expect(mockPraxis).toHaveBeenCalledTimes(1);
  });

  test.each(['not_connected', 'update_needed'] as const)(
    'a Corpus that is %s has no praxis section, and is not asked again',
    async (status) => {
      mockPipeline.mockResolvedValue(pipelineAnswer({ vault: null, vault_status: status }));
      mockPraxis.mockResolvedValue({ ...LISTED, vault_status: status });
      const screen = await open();

      await pass(VAULT_QUIET_RETRY_STEADY_MS * 2);

      expect(screen.queryByTestId('vault-praxis')).toBeNull();
      expect(mockPraxis).toHaveBeenCalledTimes(1);
    },
  );
});
