/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Platform } from 'react-native';

import {
  SEED_KEEP_TAB_OPEN_LINE,
  SEED_RESUMED_AFTER_AWAY_LINE,
  SETTLE_DEFERRED_LINE,
  SETTLE_UNFINISHED_LINE,
  SETTLED_LINE,
  SETTLING_LINE,
} from '../seedCopy';
import { seedRunReducer, EMPTY_SEED_RUN, type SeedEntry } from '../seedRun';
import { UploadQueueIndicator } from '../UploadQueueIndicator';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';
import { useVaultSettleStore } from '@/store/useVaultSettleStore';

/**
 * #3772: the queue outlives the Seed screen, so a small indicator shows it from
 * anywhere in the app and opens the run.
 */

const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

const globalRef = globalThis as {
  window?: Window & typeof globalThis;
  document?: unknown;
};

/** A browser window whose pointer is `pointer` -- coarse on a phone, fine at a desk. */
function browserWindow(pointer: 'coarse' | 'fine'): void {
  const view = {
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    matchMedia: (query: string) => ({ matches: query === `(pointer: ${pointer})` }),
  };
  globalRef.window = view as unknown as Window & typeof globalThis;
}
const originalOS = Platform.OS;

function setPlatform(os: string): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/** Put the queue mid-run: one landed, one in flight, the rest still queued. */
function queueMidRun(queued: number): void {
  const entries: SeedEntry[] = [
    { id: 'seed-0', name: 'a.md', status: 'ingested' },
    { id: 'seed-1', name: 'b.md', status: 'queued' },
    ...Array.from({ length: queued }, (_unused, index) => ({
      id: `seed-${index + 2}`,
      name: `${index}.md`,
      status: 'queued' as const,
    })),
  ];
  let run = seedRunReducer(EMPTY_SEED_RUN, { type: 'add', entries });
  run = seedRunReducer(run, { type: 'start', id: 'seed-1' });
  useUploadQueueStore.setState({ run, isSending: true });
}

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  mockNavigate.mockReset();
});

afterEach(() => {
  setPlatform(originalOS);
  delete globalRef.window;
  delete globalRef.document;
});

describe('the upload queue indicator', () => {
  test('shows nothing while the queue is idle', () => {
    const { queryByTestId } = render(<UploadQueueIndicator />);

    expect(queryByTestId('upload-queue-indicator')).toBeNull();
  });

  test('adds what failed once anything has, and leaves skipped files out of it (#3771)', () => {
    queueMidRun(2);
    const { run } = useUploadQueueStore.getState();
    let next = seedRunReducer(run, {
      type: 'add',
      entries: [
        { id: 'seed-x', name: 'x.md', status: 'failed' },
        { id: 'seed-y', name: 'export.json', status: 'unsupported_format' },
      ],
    });
    next = seedRunReducer(next, { type: 'settle', id: 'seed-x', status: 'failed' });
    act(() => {
      useUploadQueueStore.setState({ run: next });
    });
    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('upload-queue-indicator-line').props.children).toBe(
      'Uploading · 3 remaining · 1 failed',
    );
  });

  test('counts what is still to go, from anywhere, and follows the queue', () => {
    queueMidRun(36);
    const { getByTestId, queryByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('upload-queue-indicator-line').props.children).toBe(
      'Uploading · 37 remaining',
    );

    act(() => {
      useUploadQueueStore.getState().reset();
    });
    expect(queryByTestId('upload-queue-indicator')).toBeNull();
  });

  test('opens the run on the seeding screen', () => {
    queueMidRun(1);
    const { getByTestId } = render(<UploadQueueIndicator />);

    fireEvent.press(getByTestId('upload-queue-indicator'));

    expect(mockNavigate).toHaveBeenCalledWith('SeedCorpus');
  });

  test('warns before the tab closes while the queue is going over, on the web', () => {
    setPlatform('web');
    const view = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
    globalRef.window = view as unknown as Window & typeof globalThis;
    queueMidRun(1);

    const { unmount } = render(<UploadQueueIndicator />);

    expect(view.addEventListener).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    unmount();
    expect(view.removeEventListener).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });
});

describe('on a phone browser, where leaving the tab pauses the queue (#3811)', () => {
  test('says plainly, while it runs, to keep this tab open', () => {
    setPlatform('web');
    browserWindow('coarse');
    queueMidRun(1);

    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('upload-queue-keep-tab-open').props.children).toBe(SEED_KEEP_TAB_OPEN_LINE);
  });

  test('a desk browser keeps its own warning and needs no line', () => {
    setPlatform('web');
    browserWindow('fine');
    queueMidRun(1);

    const { queryByTestId } = render(<UploadQueueIndicator />);

    expect(queryByTestId('upload-queue-keep-tab-open')).toBeNull();
  });

  test('a device says nothing of tabs', () => {
    setPlatform('ios');
    queueMidRun(1);

    const { queryByTestId } = render(<UploadQueueIndicator />);

    expect(queryByTestId('upload-queue-keep-tab-open')).toBeNull();
  });

  test('says once, on coming back, that it paused and is carrying on', () => {
    queueMidRun(3);
    useUploadQueueStore.setState({ resumedAfterAway: true });

    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('upload-queue-indicator-line').props.children).toBe(
      SEED_RESUMED_AFTER_AWAY_LINE,
    );
    act(() => {
      useUploadQueueStore.setState({ resumedAfterAway: false });
    });
    expect(getByTestId('upload-queue-indicator-line').props.children).toBe(
      'Uploading · 4 remaining',
    );
  });

  test('listens for the page coming and going while the queue sends', () => {
    setPlatform('web');
    browserWindow('coarse');
    const page = {
      visibilityState: 'visible',
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    globalRef.document = page;
    queueMidRun(1);

    render(<UploadQueueIndicator />);

    expect(page.addEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });
});

describe('after the queue drains (#3773)', () => {
  beforeEach(() => {
    useVaultSettleStore.getState().reset();
  });

  test('says quietly that what was sent is settling, and opens nothing', () => {
    useVaultSettleStore.setState({ batchId: 'ab'.repeat(16), phase: 'settling' });

    const { getByTestId, queryByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('vault-settle-line').props.children).toBe(SETTLING_LINE);
    expect(queryByTestId('upload-queue-indicator')).toBeNull();
  });

  test('says when it has settled', () => {
    useVaultSettleStore.setState({ batchId: 'ab'.repeat(16), phase: 'settled' });

    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('vault-settle-line').props.children).toBe(SETTLED_LINE);
  });

  test('says a vault out of reach without alarm', () => {
    useVaultSettleStore.setState({ batchId: 'ab'.repeat(16), phase: 'deferred' });

    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('vault-settle-line').props.children).toBe(SETTLE_DEFERRED_LINE);
  });

  test('says a pass that ended unfinished without calling it settled (#3867)', () => {
    useVaultSettleStore.setState({ batchId: 'ab'.repeat(16), phase: 'unfinished' });

    const { getByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('vault-settle-line').props.children).toBe(SETTLE_UNFINISHED_LINE);
    expect(SETTLE_UNFINISHED_LINE).not.toBe(SETTLED_LINE);
  });

  test('gives way to the queue line while documents are still going over', () => {
    useVaultSettleStore.setState({ batchId: 'ab'.repeat(16), phase: 'settling' });
    queueMidRun(2);

    const { getByTestId, queryByTestId } = render(<UploadQueueIndicator />);

    expect(getByTestId('upload-queue-indicator')).toBeTruthy();
    expect(queryByTestId('vault-settle-line')).toBeNull();
  });
});
