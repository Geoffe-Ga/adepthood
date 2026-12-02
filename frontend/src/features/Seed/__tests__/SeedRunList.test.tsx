/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import * as jsonExport from '../seedJsonExport';
import {
  EMPTY_SEED_RUN,
  seedRunReducer,
  type SeedEntry,
  type SeedRunAction,
  type SettledSeedStatus,
} from '../seedRun';
import { SeedRunList } from '../SeedRunList';
import { useSeedRun } from '../useSeedRun';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * #3882: a Seed run of thousands of files is the designed case. The run list
 * mounts a bounded window of rows, one document settling re-renders its own row
 * and the counts, and a folder's skipped files are a line by reason until asked.
 */

jest.mock('@/features/Settings/useVaultPipeline', () => ({
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

/** A run of thousands: the folder picker's own cap is ten thousand files. */
const THOUSANDS = 5000;

/**
 * Most rows that may be mounted at once. Anything near the run's length means
 * the list is not virtualised; a few screens' worth means it is.
 */
const MOST_ROWS_MOUNTED = 100;

/** Every row a render puts on screen is one call of its status line. */
const rowRenders = jest.spyOn(jsonExport, 'seedStatusLine');

const ROW_ID = /^seed-item-seed-\d+$/u;

/** The list as the screen hosts it, with nothing above it. */
const Harness = (): React.JSX.Element => {
  const run = useSeedRun();
  return <SeedRunList batches={run.batches} onStop={run.cancelBatch} header={null} />;
};

/** Put one batch of `entries` in the queue, mid-run. */
function queue(entries: SeedEntry[], batchId = 'batch-0', skippedIds: string[] = []): void {
  const run = seedRunReducer(useUploadQueueStore.getState().run, {
    type: 'add',
    entries,
    group: batchId,
  });
  useUploadQueueStore.setState((state) => ({
    run,
    batches: [
      ...state.batches,
      { id: batchId, name: null, ids: entries.map((e) => e.id), skippedIds },
    ],
    isSending: true,
  }));
}

function queued(count: number): SeedEntry[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `seed-${index}`,
    name: `note-${index}.md`,
    status: 'queued' as const,
  }));
}

function dispatch(action: SeedRunAction): void {
  act(() => {
    useUploadQueueStore.setState((state) => ({ run: seedRunReducer(state.run, action) }));
  });
}

function settle(id: string, status: SettledSeedStatus = 'ingested'): void {
  dispatch({ type: 'start', id });
  dispatch({ type: 'settle', id, status });
}

beforeEach(() => {
  useUploadQueueStore.setState({ run: EMPTY_SEED_RUN, batches: [], isSending: false });
});

describe('a run of thousands of files (#3882)', () => {
  test('mounts a bounded window of rows, not every document', () => {
    queue(queued(THOUSANDS));

    const screen = render(<Harness />);

    const mounted = screen.queryAllByTestId(ROW_ID).length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThanOrEqual(MOST_ROWS_MOUNTED);
  });

  test('one document settling re-renders its own row and the counts, nothing else', () => {
    queue(queued(THOUSANDS));
    const screen = render(<Harness />);
    rowRenders.mockClear();

    settle('seed-3');

    expect(rowRenders.mock.calls.map(([item]) => item.name)).toEqual(['note-3.md', 'note-3.md']);
    expect(screen.getByTestId('seed-item-status-seed-3')).toHaveTextContent('In your Corpus', {
      exact: false,
    });
    expect(screen.getByTestId('seed-batch-counts-batch-0')).toHaveTextContent(
      `1 landed · 0 failed · ${THOUSANDS - 1} remaining · 0 skipped`,
    );
  });

  test('a document settling out of view renders no row at all, and still counts', () => {
    queue(queued(THOUSANDS));
    const screen = render(<Harness />);
    rowRenders.mockClear();

    settle(`seed-${THOUSANDS - 1}`);

    expect(rowRenders).not.toHaveBeenCalled();
    expect(screen.getByTestId('seed-batch-counts-batch-0')).toHaveTextContent(
      `1 landed · 0 failed · ${THOUSANDS - 1} remaining · 0 skipped`,
    );
  });

  test('a second batch renders under its own header after the first', () => {
    queue(queued(2));
    queue([{ id: 'seed-9', name: 'later.md', status: 'queued' }], 'batch-1');

    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-batch-header-batch-0')).toBeTruthy();
    expect(screen.getByTestId('seed-batch-header-batch-1')).toBeTruthy();
    expect(screen.getByTestId('seed-item-seed-9')).toHaveTextContent('later.md', { exact: false });
  });
});

describe("a folder's skipped files (#3882)", () => {
  const FOLDER: SeedEntry[] = [
    { id: 'seed-0', name: 'Index.md', status: 'queued' },
    { id: 'seed-1', name: '.DS_Store', status: 'hidden_file' },
    { id: 'seed-2', name: 'app.json', status: 'app_settings' },
    { id: 'seed-3', name: '.secret.md', status: 'hidden_file' },
    { id: 'seed-4', name: 'Later.md', status: 'queued' },
  ];
  const SKIPPED = ['seed-1', 'seed-2', 'seed-3'];

  test('are a line by reason, with no row each', () => {
    queue(FOLDER, 'batch-0', SKIPPED);

    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-batch-skipped-batch-0')).toHaveTextContent(
      '3 skipped before sending: 1 app settings, 2 hidden.',
    );
    expect(screen.queryAllByTestId(ROW_ID).map((row) => row.props.testID)).toEqual([
      'seed-item-seed-0',
      'seed-item-seed-4',
    ]);
  });

  test('show each row in pick order when asked, and fold again', () => {
    queue(FOLDER, 'batch-0', SKIPPED);
    const screen = render(<Harness />);
    const toggle = screen.getByTestId('seed-batch-skipped-toggle-batch-0');
    expect(toggle).toHaveProp('accessibilityState', { expanded: false });
    expect(toggle).toHaveProp('accessibilityLabel', 'Show the 3 skipped files');

    fireEvent.press(toggle);

    expect(screen.queryAllByTestId(ROW_ID).map((row) => row.props.testID)).toEqual(
      FOLDER.map((entry) => `seed-item-${entry.id}`),
    );
    expect(screen.getByTestId('seed-item-status-seed-2')).toHaveTextContent(
      "an app's own settings",
      { exact: false },
    );
    const shown = screen.getByTestId('seed-batch-skipped-toggle-batch-0');
    expect(shown).toHaveProp('accessibilityState', { expanded: true });
    expect(shown).toHaveProp('accessibilityLabel', 'Hide the skipped files');

    fireEvent.press(shown);

    expect(screen.queryByTestId('seed-item-seed-2')).toBeNull();
  });

  test('a batch that skipped nothing says nothing about it', () => {
    queue(queued(2));

    const screen = render(<Harness />);

    expect(screen.queryByTestId('seed-batch-skipped-batch-0')).toBeNull();
    expect(screen.queryByTestId('seed-batch-skipped-toggle-batch-0')).toBeNull();
  });
});

describe('the run list itself', () => {
  test('is titled once a pick has been made, beneath what the screen puts above it', () => {
    queue(queued(1));

    const screen = render(
      <SeedRunList batches={[]} onStop={jest.fn()} header={<React.Fragment />} />,
    );

    expect(screen.queryByTestId('seed-run-list')).toBeNull();
    screen.unmount();
    expect(render(<Harness />).getByTestId('seed-run-list')).toHaveTextContent(
      "What you've brought",
    );
  });

  test('stops one batch from its header while it has more to send', () => {
    queue(queued(2));
    const onStop = jest.fn();
    const Stoppable = (): React.JSX.Element => (
      <SeedRunList batches={useSeedRun().batches} onStop={onStop} header={null} />
    );

    const screen = render(<Stoppable />);
    fireEvent.press(screen.getByTestId('seed-batch-stop-batch-0'));

    expect(onStop).toHaveBeenCalledWith('batch-0');
  });

  test('a row whose document has left the queue renders nothing', () => {
    queue(queued(1));
    const screen = render(<Harness />);

    act(() => {
      useUploadQueueStore.setState((state) => ({ run: { ...state.run, items: {} } }));
    });

    expect(screen.queryByTestId('seed-item-seed-0')).toBeNull();
  });
});
