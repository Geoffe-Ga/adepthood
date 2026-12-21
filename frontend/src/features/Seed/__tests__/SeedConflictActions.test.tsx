/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import { SeedConflictAnswerAll } from '../SeedConflictActions';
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
 * #3992: a row whose name is taken by a different document waits on the
 * writer's answer, with "Keep both" before "Replace it", each naming the file;
 * a run with more than one such row offers one answer for all of them.
 */

jest.mock('@/features/Settings/useVaultPipeline', () => ({
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

const answerConflicts = jest.fn(() => Promise.resolve());

const Harness = (): React.JSX.Element => {
  const run = useSeedRun();
  return (
    <SeedRunList
      batches={run.batches}
      onStop={run.cancelBatch}
      header={<SeedConflictAnswerAll />}
    />
  );
};

function dispatch(action: SeedRunAction): void {
  act(() => {
    useUploadQueueStore.setState((state) => ({ run: seedRunReducer(state.run, action) }));
  });
}

/** One batch of loose files, each settled as given. */
function settledBatch(outcomes: Array<[string, SettledSeedStatus]>): void {
  const entries: SeedEntry[] = outcomes.map(([name], index) => ({
    id: `seed-${index}`,
    name,
    status: 'queued',
  }));
  useUploadQueueStore.setState({
    run: seedRunReducer(EMPTY_SEED_RUN, { type: 'add', entries, group: 'batch-0' }),
    batches: [{ id: 'batch-0', name: null, ids: entries.map((e) => e.id), skippedIds: [] }],
    isSending: false,
    answerConflicts,
  });
  outcomes.forEach(([, status], index) => {
    dispatch({ type: 'settle', id: `seed-${index}`, status });
  });
}

beforeEach(() => {
  answerConflicts.mockClear();
});

describe('a row waiting on an answer', () => {
  test("shows the server's words and both answers, keep both first, each naming the file", () => {
    settledBatch([['notes.md', 'name_conflict']]);

    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-item-status-seed-0')).toHaveTextContent(
      /A different document with this name is already in your Corpus/u,
    );
    const keep = screen.getByTestId('seed-item-keep-both-seed-0');
    const replace = screen.getByTestId('seed-item-replace-seed-0');
    expect(keep).toHaveTextContent('Keep both');
    expect(replace).toHaveTextContent('Replace it');
    expect(keep.props.accessibilityRole).toBe('button');
    expect(keep.props.accessibilityLabel).toMatch(/notes\.md/u);
    expect(replace.props.accessibilityLabel).toMatch(/notes\.md/u);
    const order = screen
      .getAllByRole('button')
      .map((button) => button.props.testID as string)
      .filter((id) => id.startsWith('seed-item-'));
    expect(order).toEqual(['seed-item-keep-both-seed-0', 'seed-item-replace-seed-0']);
  });

  test('"Keep both" answers this row alone with keep_both', () => {
    settledBatch([['notes.md', 'name_conflict']]);
    const screen = render(<Harness />);

    fireEvent.press(screen.getByTestId('seed-item-keep-both-seed-0'));

    expect(answerConflicts).toHaveBeenCalledWith('keep_both', ['seed-0']);
  });

  test('"Replace it" answers this row alone with replace', () => {
    settledBatch([['notes.md', 'name_conflict']]);
    const screen = render(<Harness />);

    fireEvent.press(screen.getByTestId('seed-item-replace-seed-0'));

    expect(answerConflicts).toHaveBeenCalledWith('replace', ['seed-0']);
  });

  test('a row with any other outcome offers no answer', () => {
    settledBatch([['notes.md', 'ingested']]);

    const screen = render(<Harness />);

    expect(screen.queryByTestId('seed-item-keep-both-seed-0')).toBeNull();
    expect(screen.queryByTestId('seed-item-replace-seed-0')).toBeNull();
  });

  test('after "Keep both", names where the document landed', () => {
    settledBatch([['notes.md', 'name_conflict']]);
    dispatch({ type: 'answer', ids: ['seed-0'] });
    dispatch({ type: 'settle', id: 'seed-0', status: 'ingested', storedAs: 'notes (2).md' });

    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-item-stored-as-seed-0')).toHaveTextContent(
      'Kept as notes (2).md',
    );
    expect(screen.queryByTestId('seed-item-keep-both-seed-0')).toBeNull();
  });
});

describe('more than one conflict in a run', () => {
  test('offers one answer for all of them, counting them', () => {
    settledBatch([
      ['a.md', 'name_conflict'],
      ['b.md', 'name_conflict'],
      ['c.md', 'ingested'],
    ]);
    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-conflicts-line')).toHaveTextContent(/^2 documents share/u);
    fireEvent.press(screen.getByTestId('seed-conflicts-keep-both'));
    expect(answerConflicts).toHaveBeenLastCalledWith('keep_both');
    fireEvent.press(screen.getByTestId('seed-conflicts-replace'));
    expect(answerConflicts).toHaveBeenLastCalledWith('replace');
    expect(screen.getByTestId('seed-conflicts-keep-both')).toHaveTextContent('Keep both for all 2');
    expect(screen.getByTestId('seed-conflicts-replace')).toHaveTextContent('Replace all 2');
  });

  test('a single conflict is answered on its row alone', () => {
    settledBatch([['a.md', 'name_conflict']]);

    const screen = render(<Harness />);

    expect(screen.queryByTestId('seed-conflicts-keep-both')).toBeNull();
  });

  test('is offered while the queue is still going, since an answer joins its run', () => {
    settledBatch([
      ['a.md', 'name_conflict'],
      ['b.md', 'name_conflict'],
    ]);
    act(() => {
      useUploadQueueStore.setState({ isSending: true });
    });

    const screen = render(<Harness />);

    expect(screen.getByTestId('seed-conflicts-keep-both')).toBeTruthy();
  });
});
