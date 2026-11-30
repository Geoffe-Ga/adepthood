/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, []>();
const mockRunPipeline = jest.fn<Promise<{ state: 'started' }>, []>();

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return {
    ...actual,
    vault: { pipeline: () => mockPipeline(), runPipeline: () => mockRunPipeline() },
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

import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import {
  FIX_NOW_ALREADY_GOING,
  FIX_NOW_LABEL,
  FIX_NOW_STARTED,
  FIX_NOW_TOO_SOON,
  resendUnconfirmedLine,
} from '../vaultDashboardCopy';
import VaultDashboardScreen from '../VaultDashboardScreen';

import { ApiError, type VaultPipeline } from '@/api';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer, stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * "Try to fix now" on the Corpus dashboard: offered beside the passes when one
 * is partly done, didn't finish, didn't say or is waiting; gone while a pass is
 * going; a press asks for another pass and the page follows it. Files that
 * couldn't be confirmed are sent again from Seed.
 */

/** The 13k-vault dashboard: classification going is excluded; the rest is what it showed. */
const UNFINISHED_RUNS = [
  stageRun({ stage: 'threads', outcome: 'ambiguous' }),
  stageRun({ stage: 'eddies', outcome: 'ambiguous' }),
  stageRun({ stage: 'embeddings', outcome: 'failed' }),
  stageRun({ stage: 'temporal', outcome: 'completed', emitted: 13144 }),
  stageRun({ stage: 'classify', outcome: 'incomplete' }),
];

const GOING_RUNS = [stageRun({ stage: 'classify', outcome: 'queued' }), ...UNFINISHED_RUNS];

function answerWith(overrides: Partial<VaultPipeline>): VaultPipeline {
  return pipelineAnswer({ ...overrides });
}

async function renderScreen(navigate = jest.fn()): Promise<ReturnType<typeof render>> {
  const screen = render(<VaultDashboardScreen navigation={{ navigate }} />);
  await screen.findByTestId('vault-dashboard-creek');
  return screen;
}

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  setActiveUser(null);
});

describe('Try to fix now: passes', () => {
  test('is offered beside passes that did not finish, and a press asks for another pass', async () => {
    mockPipeline
      .mockResolvedValueOnce(answerWith({ stage_runs: UNFINISHED_RUNS }))
      .mockResolvedValue(answerWith({ stage_runs: GOING_RUNS }));
    mockRunPipeline.mockResolvedValue({ state: 'started' });
    const screen = await renderScreen();

    const button = await screen.findByTestId('vault-fix-now-button');
    expect(button).toHaveTextContent(FIX_NOW_LABEL);
    fireEvent.press(button);

    await waitFor(() => expect(mockRunPipeline).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('vault-fix-now-note')).toHaveTextContent(FIX_NOW_STARTED);
    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('vault-fix-now-button')).toBeNull());
    expect(screen.getByTestId('vault-pass-status-classify')).toHaveTextContent('Running');
  });

  test('is not offered when every pass finished', async () => {
    mockPipeline.mockResolvedValue(
      answerWith({ stage_runs: [stageRun({ stage: 'eddies' }), stageRun({ stage: 'classify' })] }),
    );
    const screen = await renderScreen();

    await screen.findByTestId('vault-pass-eddies');
    expect(screen.queryByTestId('vault-fix-now')).toBeNull();
  });

  test('is not offered while a pass is going: the page is already following it', async () => {
    mockPipeline.mockResolvedValue(answerWith({ stage_runs: GOING_RUNS }));
    const screen = await renderScreen();

    await screen.findByTestId('vault-pass-classify');
    expect(screen.queryByTestId('vault-fix-now-button')).toBeNull();
  });

  test('a held-back stage is offered too, in words', async () => {
    mockPipeline.mockResolvedValue(
      answerWith({
        stage_runs: [stageRun({ stage: 'eddies', outcome: 'deferred' }), stageRun()],
      }),
    );
    const screen = await renderScreen();

    const status = await screen.findByTestId('vault-pass-status-eddies');
    expect(status).toHaveTextContent('Waiting');
    expect(status.props.accessibilityLabel).toBe(
      'Eddies — waiting on the steps before it to finish',
    );
    expect(screen.getByTestId('vault-fix-now-button')).toBeTruthy();
  });

  test.each([
    [new ApiError(409, 'pipeline_already_running'), FIX_NOW_ALREADY_GOING],
    [new ApiError(429, 'rate_limit_exceeded'), FIX_NOW_TOO_SOON],
  ])('a refused press says why in the Corpus voice (%s)', async (error, sentence) => {
    mockPipeline.mockResolvedValue(answerWith({ stage_runs: UNFINISHED_RUNS }));
    mockRunPipeline.mockRejectedValue(error);
    const screen = await renderScreen();

    fireEvent.press(await screen.findByTestId('vault-fix-now-button'));

    expect(await screen.findByTestId('vault-fix-now-note')).toHaveTextContent(sentence);
    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
  });
});

describe('Try to fix now: files that could not be confirmed', () => {
  test('says how many, and takes the person to Seed to send them again', async () => {
    const navigate = jest.fn();
    mockPipeline.mockResolvedValue(
      answerWith({
        recent_uploads: [],
        totals: {
          sent: {
            accepted: 1,
            vault_unavailable: 0,
            capability_unsupported: 0,
            degraded: 3,
            unsupported_source: 0,
          },
        },
      }),
    );
    const screen = await renderScreen(navigate);

    await screen.findByTestId('vault-resend-unconfirmed');
    expect(screen.getByText(resendUnconfirmedLine(3))).toBeTruthy();
    fireEvent.press(screen.getByTestId('vault-resend-unconfirmed-button'));

    expect(navigate).toHaveBeenCalledWith('SeedCorpus');
    expect(mockRunPipeline).not.toHaveBeenCalled();
  });

  test('is not shown when every file was confirmed', async () => {
    mockPipeline.mockResolvedValue(answerWith({}));
    const screen = await renderScreen();

    await screen.findByTestId('vault-dashboard-uploads');
    expect(screen.queryByTestId('vault-resend-unconfirmed')).toBeNull();
  });
});
