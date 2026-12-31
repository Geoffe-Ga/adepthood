/* eslint-env jest */
/* global describe, test, expect, afterEach, beforeEach, jest */

const mockPipeline = jest.fn<Promise<VaultPipeline>, []>();
const mockRunStage = jest.fn<Promise<{ stage: string; state: string }>, [string]>();
const mockRunStageOptions = jest.fn<void, [unknown]>();
const mockUploadKeyVendor = jest.fn<Promise<string | null>, []>();
let mockWidth = 390;

jest.mock('@/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/api');
  return {
    ...actual,
    vault: {
      pipeline: () => mockPipeline(),
      runPipeline: jest.fn(),
      runPipelineStage: (stage: string, _token?: string, options?: unknown) => {
        mockRunStageOptions(options);
        return mockRunStage(stage);
      },
    },
    uploadKeyVendor: () => mockUploadKeyVendor(),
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

jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: mockWidth, height: 844, scale: 1, fontScale: 1 }),
}));

import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import { refreshVaultPipeline } from '../useVaultPipeline';
import {
  PASS_VOICE_WAITING_FOR_AI,
  PASS_WAITING_FOR_AI,
  STAGE_RUN_ALREADY_GOING,
  STAGE_RUN_FAILED,
  STAGE_RUN_TOO_SOON,
  STAGE_RUN_WAITING,
  VAULT_DASHBOARD_NO_PASSES,
} from '../vaultDashboardCopy';
import VaultDashboardScreen from '../VaultDashboardScreen';

import { ApiError, type VaultPipeline } from '@/api';
import { INTERACTIVE_TEXT_MIN, touchTarget } from '@/design/tokens';
import { setActiveUser } from '@/storage/userScope';
import { resetAllStores } from '@/store/registry';
import { pipelineAnswer, stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * The stage table at the top of the Corpus dashboard: one row per stage on one
 * line, a "Retry" or "Complete" on each row short of done, a press that
 * launches just that stage and reads "Running" at once, and a refusal that
 * puts the row back and says why in one line.
 */

const PHONE_WIDTH = 390;
const SMALL_PHONE_WIDTH = 360;
/** Room for the status marks beside their words. */
const WIDE_WIDTH = 1280;

/**
 * The 13k-vault dashboard the request was written against, as an older server
 * answered it: with a "temporal" row, which this app no longer shows.
 */
/** Far enough back to be neither today nor yesterday in any zone. */
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

const THIRTEEN_K_RUNS = [
  stageRun({ stage: 'threads', outcome: 'ambiguous', emitted: 0 }),
  stageRun({ stage: 'eddies', outcome: 'ambiguous', emitted: 0 }),
  stageRun({ stage: 'embeddings', outcome: 'failed', emitted: 0 }),
  stageRun({ stage: 'temporal', outcome: 'completed', emitted: 13144 }),
  stageRun({ stage: 'classify', outcome: 'completed', emitted: 13144 }),
];

const EMBEDDINGS_GOING = [
  stageRun({ stage: 'embeddings', outcome: 'queued', emitted: 0 }),
  ...THIRTEEN_K_RUNS,
];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (_value: T) => void;
  reject: (_reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (_value: T) => void;
  let reject!: (_reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function renderScreen(): Promise<ReturnType<typeof render>> {
  const screen = render(<VaultDashboardScreen navigation={{ navigate: jest.fn() }} />);
  await screen.findByTestId('vault-dashboard-creek');
  return screen;
}

function statusOf(screen: ReturnType<typeof render>, stage: string): string {
  return String(screen.getByTestId(`vault-pass-status-${stage}`).props.children);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUploadKeyVendor.mockResolvedValue(null);
  mockWidth = PHONE_WIDTH;
  setActiveUser(1);
  resetAllStores();
});

afterEach(() => {
  setActiveUser(null);
});

describe('the stage table', () => {
  test('is the first section on the page, ahead of the totals and the receipts', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    const sections = screen
      .getAllByTestId(/^(vault-dashboard-(creek|uploads|documents|shape)|corpus-totals)$/u)
      .map((node) => String(node.props.testID));

    expect(sections).toEqual([
      'vault-dashboard-creek',
      'corpus-totals',
      'vault-dashboard-uploads',
      'vault-dashboard-documents',
      'vault-dashboard-shape',
    ]);
    expect(
      within(screen.getByTestId('vault-dashboard-creek')).getByTestId('vault-dashboard-passes'),
    ).toBeTruthy();
  });

  test('has one row per stage, in pipeline order, each with a short status', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    const rows = ['classify', 'embeddings', 'eddies', 'threads'].map((stage) => [
      String(screen.getByTestId(`vault-pass-name-${stage}`).props.children),
      statusOf(screen, stage),
    ]);

    expect(rows).toEqual([
      ['Classified', 'Done · 13,144 sorted'],
      ['Linked by meaning', "Didn't finish"],
      ['Eddies', 'Unknown'],
      ['Threads', 'Unknown'],
    ]);
    expect(screen.getByTestId('vault-pass-last')).toHaveTextContent(/^Last pass /u);
  });

  test('says only the time of a pass that ran today', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({ stage_runs: [stageRun({ ran_at: new Date().toISOString() })] }),
    );
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-last')).toHaveTextContent(
      /^Last pass \d{1,2}:\d{2}\s[AP]M$/u,
    );
  });

  test('names the day of an older pass, so a stale pass reads as stale', async () => {
    const daysAgo = new Date(Date.now() - THREE_DAYS_MS).toISOString();
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: [stageRun({ ran_at: daysAgo })] }));
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-last')).toHaveTextContent(
      /^Last pass \d{1,2} [A-Z][a-z]{2}, \d{1,2}:\d{2}\s[AP]M$/u,
    );
  });

  test('keeps the whole sentence as each status’s spoken name', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-status-embeddings').props.accessibilityLabel).toBe(
      "Linked by meaning — didn't finish: your Corpus will try again on its next pass.",
    );
    expect(screen.getByTestId('vault-pass-status-eddies').props.accessibilityLabel).toBe(
      "Eddies — may have finished; your Corpus didn't say",
    );
  });

  test.each([PHONE_WIDTH, SMALL_PHONE_WIDTH])(
    'never lets a row run past one line at %ipx',
    async (width) => {
      mockWidth = width;
      mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
      const screen = await renderScreen();

      const table = screen.getByTestId('vault-dashboard-passes');
      for (const stage of ['classify', 'embeddings', 'eddies', 'threads']) {
        const row = within(table).getByTestId(`vault-pass-${stage}`);
        expect(StyleSheet.flatten(row.props.style).flexDirection).toBe('row');
        expect(within(row).getByTestId(`vault-pass-name-${stage}`).props.numberOfLines).toBe(1);
        expect(within(row).getByTestId(`vault-pass-status-${stage}`).props.numberOfLines).toBe(1);
      }
      expect(screen.getByTestId('vault-pass-last').props.numberOfLines).toBe(1);
    },
  );

  test('says so in a sentence, with no table, while no pass is recorded', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: [] }));
    const screen = await renderScreen();

    expect(screen.getByText(VAULT_DASHBOARD_NO_PASSES)).toBeTruthy();
    expect(screen.queryByTestId('vault-dashboard-passes')).toBeNull();
  });
});

describe('a stage no model could run', () => {
  const WAITING_RUNS = [
    stageRun({ stage: 'threads', outcome: 'deferred', emitted: 0 }),
    stageRun({ stage: 'eddies', outcome: 'deferred', emitted: 0 }),
    stageRun({
      stage: 'embeddings',
      outcome: 'failed',
      failure_code: 'inference_unavailable',
      emitted: 0,
    }),
    stageRun({
      stage: 'classify',
      outcome: 'failed',
      failure_code: 'inference_unavailable',
      emitted: 0,
    }),
  ];

  test('says it is waiting for AI on its own row, and what it needs once under the table', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING_RUNS }));
    const screen = await renderScreen();

    expect(statusOf(screen, 'classify')).toBe('Awaiting AI');
    expect(screen.getByTestId('vault-pass-status-classify').props.accessibilityLabel).toBe(
      'Classified — Waiting for AI: add your own AI key in Settings, or allow it when you upload.',
    );
    expect(screen.getAllByTestId('vault-pass-waiting-for-ai')).toHaveLength(1);
    expect(screen.getByTestId('vault-pass-waiting-for-ai')).toHaveTextContent(PASS_WAITING_FOR_AI);
    expect(screen.getByTestId('vault-pass-waiting-for-ai').props.numberOfLines).toBeUndefined();
    expect(screen.getByTestId('vault-pass-action-classify')).toHaveTextContent('Retry');
  });

  // #3813: a linking stage spends no key, so no press can give the vault the
  // model it lacks; the clustering stages behind it say what they wait on.
  test('says plainly that the Corpus cannot link by meaning yet, and offers no button for it', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING_RUNS }));
    const screen = await renderScreen();

    expect(statusOf(screen, 'embeddings')).toBe("Can't yet");
    expect(screen.getByTestId('vault-pass-status-embeddings').props.accessibilityLabel).toBe(
      "Linked by meaning — your Corpus can't do this yet",
    );
    expect(screen.queryByTestId('vault-pass-action-embeddings')).toBeNull();
    for (const stage of ['eddies', 'threads']) {
      expect(statusOf(screen, stage)).toBe('Waiting');
      expect(screen.queryByTestId(`vault-pass-action-${stage}`)).toBeNull();
    }
    expect(screen.getByTestId('vault-pass-status-eddies').props.accessibilityLabel).toBe(
      'Eddies — waiting on Linked by meaning',
    );
    expect(screen.getByTestId('vault-pass-status-threads').props.accessibilityLabel).toBe(
      'Threads — waiting on Linked by meaning',
    );
  });

  test('never says the Corpus will try again', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING_RUNS }));
    const screen = await renderScreen();

    const table = screen.getByTestId('vault-dashboard-creek');
    expect(within(table).queryByText(/try again/iu)).toBeNull();
    for (const stage of ['classify', 'embeddings', 'eddies', 'threads']) {
      expect(
        String(screen.getByTestId(`vault-pass-status-${stage}`).props.accessibilityLabel),
      ).not.toMatch(/try again|may have finished/iu);
    }
  });

  test('says nothing about AI while no stage is waiting for it', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    expect(screen.queryByTestId('vault-pass-waiting-for-ai')).toBeNull();
  });

  test('drops the line while its one waiting stage is being run again', async () => {
    const launch = deferred<{ stage: string; state: string }>();
    mockPipeline.mockResolvedValue(
      pipelineAnswer({ stage_runs: WAITING_RUNS.filter((run) => run.stage === 'classify') }),
    );
    mockRunStage.mockReturnValue(launch.promise);
    const screen = await renderScreen();
    expect(screen.getByTestId('vault-pass-waiting-for-ai')).toBeTruthy();

    fireEvent.press(screen.getByTestId('vault-pass-action-classify'));

    expect(statusOf(screen, 'classify')).toBe('Running');
    expect(screen.queryByTestId('vault-pass-waiting-for-ai')).toBeNull();
    await act(async () => {
      launch.resolve({ stage: 'classify', state: 'started' });
      await launch.promise;
    });
    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
  });
});

describe('what the model read for praxis (#3814)', () => {
  const PRAXIS_RUNS = [
    stageRun({ stage: 'threads', outcome: 'completed', emitted: 30 }),
    stageRun({ stage: 'eddies', outcome: 'completed', emitted: 9 }),
    stageRun({ stage: 'embeddings', outcome: 'completed', emitted: 400 }),
    stageRun({ stage: 'classify', outcome: 'completed', emitted: 412, praxis_marked: 9 }),
  ];

  test('is a row after Classified with its count, and no button', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: PRAXIS_RUNS }));
    const screen = await renderScreen();

    const table = screen.getByTestId('vault-dashboard-passes');
    const order = within(table)
      .getAllByTestId(/^vault-pass-name-/u)
      .map((node) => String(node.props.children));
    expect(order).toEqual([
      'Classified',
      'Read for praxis',
      'Linked by meaning',
      'Eddies',
      'Threads',
    ]);
    expect(statusOf(screen, 'praxis')).toBe('9 marked');
    expect(screen.getByTestId('vault-pass-status-praxis').props.accessibilityLabel).toBe(
      'Read for praxis ✓ · 9 marked',
    );
    expect(screen.getByTestId('vault-pass-status-praxis').props.numberOfLines).toBe(1);
    expect(screen.queryByTestId('vault-pass-action-praxis')).toBeNull();
  });

  test('says nothing new when the model marked none', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({
        stage_runs: [stageRun({ stage: 'classify', outcome: 'completed', praxis_marked: 0 })],
      }),
    );
    const screen = await renderScreen();

    expect(statusOf(screen, 'praxis')).toBe('Nothing new');
  });

  test('is no row when the newest classification kept no count', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    expect(screen.queryByTestId('vault-pass-praxis')).toBeNull();
    expect(screen.queryByText('Read for praxis')).toBeNull();
  });
});

describe('a stage that wrote nothing', () => {
  test('is never a row, whatever an older server still answers', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    expect(THIRTEEN_K_RUNS.map((run) => run.stage)).toContain('temporal');
    expect(screen.queryByTestId('vault-pass-temporal')).toBeNull();
    expect(screen.queryByText('Linked in time')).toBeNull();
    for (const stage of ['classify', 'embeddings', 'eddies', 'threads']) {
      expect(screen.getByTestId(`vault-pass-${stage}`)).toBeTruthy();
    }
  });
});

describe('a row’s button', () => {
  test('is Retry where a stage did not finish and Complete where it is unknown or not run', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({
        stage_runs: THIRTEEN_K_RUNS.filter((run) => run.stage !== 'threads'),
      }),
    );
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-action-embeddings')).toHaveTextContent('Retry');
    expect(screen.getByTestId('vault-pass-action-eddies')).toHaveTextContent('Complete');
    expect(statusOf(screen, 'threads')).toBe('Not run yet');
    expect(screen.getByTestId('vault-pass-action-threads')).toHaveTextContent('Complete');
    expect(screen.getByTestId('vault-pass-action-embeddings').props.accessibilityLabel).toBe(
      'Retry: Linked by meaning',
    );
  });

  test('is absent from a stage that is done', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    expect(screen.queryByTestId('vault-pass-action-classify')).toBeNull();
  });

  test('is a full-size touch target with a legible label', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    const screen = await renderScreen();

    const button = screen.getByTestId('vault-pass-action-embeddings');
    expect(StyleSheet.flatten(button.props.style).minHeight).toBeGreaterThanOrEqual(
      touchTarget.minimum,
    );
    const label = within(button).getByText('Retry');
    expect(StyleSheet.flatten(label.props.style).fontSize).toBeGreaterThanOrEqual(
      INTERACTIVE_TEXT_MIN,
    );
  });

  test('the running stage alone has a turning mark, which rests once it settles', async () => {
    mockWidth = WIDE_WIDTH;
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: EMBEDDINGS_GOING }));
    const screen = await renderScreen();

    expect(screen.getAllByTestId('turning-glyph')).toHaveLength(1);
    const running = within(screen.getByTestId('vault-pass-embeddings'));
    expect(running.getByTestId('turning-glyph')).toBeTruthy();

    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    await act(async () => {
      await refreshVaultPipeline();
    });
    expect(screen.queryByTestId('turning-glyph')).toBeNull();
  });

  test('is absent from the running stage and dimmed on the others while one is going', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: EMBEDDINGS_GOING }));
    const screen = await renderScreen();

    expect(statusOf(screen, 'embeddings')).toBe('Running');
    expect(screen.queryByTestId('vault-pass-action-embeddings')).toBeNull();
    const waiting = screen.getByTestId('vault-pass-action-eddies');
    expect(waiting.props.accessibilityState.disabled).toBe(true);
    fireEvent.press(waiting);
    expect(mockRunStage).not.toHaveBeenCalled();
  });

  test('is not offered when nothing is connected to run a stage', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS, vault: null, vault_status: 'not_connected' }),
    );
    const screen = await renderScreen();

    expect(statusOf(screen, 'embeddings')).toBe("Didn't finish");
    expect(screen.queryByTestId('vault-pass-action-embeddings')).toBeNull();
    expect(screen.queryByTestId('vault-pass-action-eddies')).toBeNull();
  });
});

describe('pressing a row’s button', () => {
  test('launches just that stage and reads Running at once, before any answer', async () => {
    const launch = deferred<{ stage: string; state: string }>();
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    mockRunStage.mockReturnValue(launch.promise);
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-embeddings'));

    expect(mockRunStage).toHaveBeenCalledTimes(1);
    expect(mockRunStage).toHaveBeenCalledWith('embeddings');
    expect(statusOf(screen, 'embeddings')).toBe('Running');
    expect(screen.queryByTestId('vault-pass-action-embeddings')).toBeNull();
    expect(screen.getByTestId('vault-pass-action-eddies').props.accessibilityState.disabled).toBe(
      true,
    );
    expect(statusOf(screen, 'eddies')).toBe('Unknown');

    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: EMBEDDINGS_GOING }));
    await act(async () => {
      launch.resolve({ stage: 'embeddings', state: 'started' });
      await launch.promise;
    });

    await waitFor(() => expect(mockPipeline).toHaveBeenCalledTimes(2));
    expect(statusOf(screen, 'embeddings')).toBe('Running');
    expect(screen.queryByTestId('vault-pass-note')).toBeNull();
  });

  test('then shows what the server recorded on the next read', async () => {
    mockPipeline.mockResolvedValueOnce(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    mockPipeline.mockResolvedValue(
      pipelineAnswer({
        stage_runs: [
          stageRun({ stage: 'embeddings', outcome: 'completed', emitted: 13144 }),
          ...THIRTEEN_K_RUNS,
        ],
      }),
    );
    mockRunStage.mockResolvedValue({ stage: 'embeddings', state: 'already_running' });
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-embeddings'));

    await waitFor(() => expect(statusOf(screen, 'embeddings')).toBe('Done · 13,144 links'));
    expect(screen.queryByTestId('vault-pass-action-embeddings')).toBeNull();
  });

  test.each([
    [
      'waiting on an earlier step',
      new ApiError(409, 'stage_waiting_on_earlier'),
      STAGE_RUN_WAITING,
    ],
    ['another step going', new ApiError(409, 'pipeline_already_running'), STAGE_RUN_ALREADY_GOING],
    ['too soon', new ApiError(429, 'rate_limit_exceeded'), STAGE_RUN_TOO_SOON],
    ['no answer at all', new Error('offline'), STAGE_RUN_FAILED],
  ])(
    'a refused press puts the row back and says why on one line (%s)',
    async (_why, error, line) => {
      mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
      mockRunStage.mockRejectedValue(error);
      const screen = await renderScreen();

      fireEvent.press(screen.getByTestId('vault-pass-action-eddies'));

      const note = await screen.findByTestId('vault-pass-note');
      expect(note).toHaveTextContent(line);
      expect(note.props.numberOfLines).toBe(1);
      expect(note.props.accessibilityLiveRegion).toBe('polite');
      expect(statusOf(screen, 'eddies')).toBe('Unknown');
      expect(screen.getByTestId('vault-pass-action-eddies')).toHaveTextContent('Complete');
      expect(screen.getByTestId('vault-pass-action-eddies').props.accessibilityState.disabled).toBe(
        false,
      );
    },
  );

  test('a new press clears the last refusal', async () => {
    const second = deferred<{ stage: string; state: string }>();
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    mockRunStage.mockRejectedValueOnce(new ApiError(409, 'stage_waiting_on_earlier'));
    mockRunStage.mockReturnValueOnce(second.promise);
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-eddies'));
    await screen.findByTestId('vault-pass-note');
    fireEvent.press(screen.getByTestId('vault-pass-action-embeddings'));

    expect(screen.queryByTestId('vault-pass-note')).toBeNull();
    expect(statusOf(screen, 'embeddings')).toBe('Running');
    await act(async () => {
      second.resolve({ stage: 'embeddings', state: 'started' });
      await second.promise;
    });
  });
});

describe("a classification press and the owner's key (#3815)", () => {
  const WAITING = [
    stageRun({
      stage: 'classify',
      outcome: 'failed',
      failure_code: 'inference_unavailable',
      emitted: 0,
    }),
  ];

  test('asks first when a key could pay, and sends it only on "Use my key"', async () => {
    mockUploadKeyVendor.mockResolvedValue('anthropic');
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING }));
    mockRunStage.mockResolvedValue({ stage: 'classify', state: 'started' });
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-classify'));
    expect(
      await screen.findByText('Use your own Anthropic key to sort your writing?'),
    ).toBeTruthy();
    expect(mockRunStage).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Use my key' }));
    });

    await waitFor(() => expect(mockRunStage).toHaveBeenCalledWith('classify'));
    expect(mockRunStageOptions).toHaveBeenLastCalledWith({ useKey: true });
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
  });

  test('"Not now" sends the press with no key', async () => {
    mockUploadKeyVendor.mockResolvedValue('anthropic');
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING }));
    mockRunStage.mockResolvedValue({ stage: 'classify', state: 'started' });
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-classify'));
    await screen.findByTestId('key-consent-dialog');
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Not now' }));
    });

    await waitFor(() => expect(mockRunStage).toHaveBeenCalledWith('classify'));
    expect(mockRunStageOptions).toHaveBeenLastCalledWith(undefined);
  });

  test('asks nothing, and sends no key, with no key the storage would spend', async () => {
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: WAITING }));
    mockRunStage.mockResolvedValue({ stage: 'classify', state: 'started' });
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-classify'));

    await waitFor(() => expect(mockRunStage).toHaveBeenCalledWith('classify'));
    expect(mockRunStageOptions).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
  });

  test('a Voice row asks in its own words and sends the key on "Use my key"', async () => {
    mockUploadKeyVendor.mockResolvedValue('anthropic');
    const voiceWaiting = [
      stageRun({
        stage: 'voice',
        outcome: 'failed',
        failure_code: 'inference_unavailable',
        emitted: 0,
      }),
      stageRun({ stage: 'classify', outcome: 'completed' }),
    ];
    mockPipeline.mockResolvedValue(
      pipelineAnswer({ stage_runs: voiceWaiting, voice_offered: true }),
    );
    mockRunStage.mockResolvedValue({ stage: 'voice', state: 'started' });
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-waiting-for-ai').props.children).toBe(
      PASS_VOICE_WAITING_FOR_AI,
    );
    fireEvent.press(screen.getByTestId('vault-pass-action-voice'));
    expect(await screen.findByText('Use your own Anthropic key to learn your voice?')).toBeTruthy();
    expect(mockRunStage).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Use my key' }));
    });

    await waitFor(() => expect(mockRunStage).toHaveBeenCalledWith('voice'));
    expect(mockRunStageOptions).toHaveBeenLastCalledWith({ useKey: true });
  });

  test('a vault that no longer offers voice shows no Voice row', async () => {
    mockPipeline.mockResolvedValue(
      pipelineAnswer({
        stage_runs: [
          stageRun({ stage: 'voice', outcome: 'completed', emitted: 37 }),
          stageRun({ stage: 'classify', outcome: 'completed' }),
        ],
        voice_offered: false,
      }),
    );
    const screen = await renderScreen();

    expect(screen.getByTestId('vault-pass-classify')).toBeTruthy();
    expect(screen.queryByTestId('vault-pass-voice')).toBeNull();
  });

  test('a linker press never asks', async () => {
    mockUploadKeyVendor.mockResolvedValue('anthropic');
    mockPipeline.mockResolvedValue(pipelineAnswer({ stage_runs: THIRTEEN_K_RUNS }));
    mockRunStage.mockResolvedValue({ stage: 'embeddings', state: 'started' });
    const screen = await renderScreen();

    fireEvent.press(screen.getByTestId('vault-pass-action-embeddings'));

    expect(mockRunStage).toHaveBeenCalledWith('embeddings');
    expect(mockRunStageOptions).toHaveBeenLastCalledWith(undefined);
    expect(mockUploadKeyVendor).not.toHaveBeenCalled();
  });
});
