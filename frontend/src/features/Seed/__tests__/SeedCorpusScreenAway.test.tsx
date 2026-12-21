/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { act, render, waitFor } from '@testing-library/react-native';
import React, { Suspense } from 'react';
import { Platform, View } from 'react-native';

import { SEED_KEEP_TAB_OPEN_LINE, seedStoppedRunLine } from '../seedCopy';
import SeedCorpusScreen from '../SeedCorpusScreen';
import { UPLOAD_RUN_MARKER_KEY } from '../uploadRunMarker';

import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/**
 * #3811: on a phone browser an upload only runs while its tab is open and in
 * front, so the screen says so before anything is sent; and when the page was
 * discarded mid-run, the next open says the last upload stopped partway and
 * how much of it landed, so the person knows to choose the rest again.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/features/Settings/useVaultPipeline', () => ({
  refreshVaultPipeline: () => Promise.resolve(false),
  useVaultPipeline: () => ({ answer: null, failed: false }),
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    navigate: jest.fn(),
    dispatch: jest.fn(),
    addListener: () => () => undefined,
  }),
}));

/** The account has a vault, so the screen offers its pickers. */
global.fetch = (() =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({ connected: true, vault_url: 'https://v.example', mcp_address: null }),
  })) as unknown as typeof fetch;

interface MutableGlobal {
  window?: unknown;
  sessionStorage?: unknown;
}

const globalRef = globalThis as MutableGlobal;
const originalOS = Platform.OS;
const marks = new Map<string, string>();

function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/** A browser window whose pointer is `pointer` -- coarse on a phone, fine at a desk. */
function browserWindow(pointer: 'coarse' | 'fine'): void {
  globalRef.window = {
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    matchMedia: (query: string) => ({ matches: query === `(pointer: ${pointer})` }),
  };
}

/**
 * A sibling that suspends on its first render, so React discards the tree it
 * was mounting and renders it again once released -- the render a consuming
 * read in a state initializer would spend the mark on.
 */
function suspendOnce(): { Sibling: () => null; release: () => void } {
  let release = (): void => undefined;
  let settled = false;
  const pending = new Promise<void>((resolve) => {
    release = () => {
      settled = true;
      resolve();
    };
  });
  const Sibling = (): null => {
    if (!settled) throw pending;
    return null;
  };
  return { Sibling, release: () => release() };
}

beforeEach(() => {
  useUploadQueueStore.getState().reset();
  marks.clear();
  globalRef.sessionStorage = {
    getItem: (key: string) => marks.get(key) ?? null,
    setItem: (key: string, value: string) => {
      marks.set(key, value);
    },
    removeItem: (key: string) => {
      marks.delete(key);
    },
  };
});

afterEach(() => {
  setPlatform(originalOS);
  delete globalRef.window;
  delete globalRef.sessionStorage;
});

describe('before anything is sent, on a phone browser (#3811)', () => {
  test('says to keep this tab open until it finishes', async () => {
    setPlatform('web');
    browserWindow('coarse');

    const { findByTestId } = render(<SeedCorpusScreen />);

    expect((await findByTestId('seed-keep-tab-open')).props.children).toBe(SEED_KEEP_TAB_OPEN_LINE);
  });

  test('a desk browser has its close prompt, and no line', async () => {
    setPlatform('web');
    browserWindow('fine');

    const { findByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    await findByTestId('seed-choose-button');

    expect(queryByTestId('seed-keep-tab-open')).toBeNull();
  });
});

describe('after a page that was discarded mid-upload (#3811)', () => {
  test('says the last upload stopped partway, and how many landed', async () => {
    marks.set(UPLOAD_RUN_MARKER_KEY, JSON.stringify({ sent: 12, landed: 11 }));

    const { findByTestId } = render(<SeedCorpusScreen />);

    expect((await findByTestId('seed-stopped-run')).props.children).toBe(seedStoppedRunLine(11));
    expect(marks.has(UPLOAD_RUN_MARKER_KEY)).toBe(false);
  });

  test('under Strict Mode the line still shows, and the mark is read once (#4023)', async () => {
    marks.set(UPLOAD_RUN_MARKER_KEY, JSON.stringify({ sent: 12, landed: 11 }));
    const storage = globalRef.sessionStorage as { getItem: (key: string) => string | null };
    const getItem = jest.spyOn(storage, 'getItem');

    const { findByTestId } = render(
      <React.StrictMode>
        <SeedCorpusScreen />
      </React.StrictMode>,
    );

    expect((await findByTestId('seed-stopped-run')).props.children).toBe(seedStoppedRunLine(11));
    expect(marks.has(UPLOAD_RUN_MARKER_KEY)).toBe(false);
    expect(getItem.mock.calls.filter(([key]) => key === UPLOAD_RUN_MARKER_KEY)).toHaveLength(1);
  });

  test('a first render React throws away does not spend the mark (#4023)', async () => {
    marks.set(UPLOAD_RUN_MARKER_KEY, JSON.stringify({ sent: 12, landed: 11 }));
    const gate = suspendOnce();

    const { findByTestId } = render(
      <View>
        <Suspense fallback={null}>
          <SeedCorpusScreen />
          <gate.Sibling />
        </Suspense>
      </View>,
    );
    await act(async () => {
      gate.release();
      await Promise.resolve();
    });

    expect((await findByTestId('seed-stopped-run')).props.children).toBe(seedStoppedRunLine(11));
  });

  test('says it once: the next open has nothing to say', async () => {
    marks.set(UPLOAD_RUN_MARKER_KEY, JSON.stringify({ sent: 2, landed: 1 }));
    const first = render(<SeedCorpusScreen />);
    await first.findByTestId('seed-stopped-run');
    first.unmount();

    const { findByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    await findByTestId('seed-choose-button');

    expect(queryByTestId('seed-stopped-run')).toBeNull();
  });

  test('a run still going in this page is its own, not a stopped one', async () => {
    marks.set(UPLOAD_RUN_MARKER_KEY, JSON.stringify({ sent: 2, landed: 1 }));
    useUploadQueueStore.setState({ isSending: true });

    const { findByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    await findByTestId('seed-choose-button');

    expect(queryByTestId('seed-stopped-run')).toBeNull();
    await waitFor(() => {
      expect(marks.has(UPLOAD_RUN_MARKER_KEY)).toBe(true);
    });
  });

  test('nothing marked, nothing said', async () => {
    const { findByTestId, queryByTestId } = render(<SeedCorpusScreen />);
    await findByTestId('seed-choose-button');

    expect(queryByTestId('seed-stopped-run')).toBeNull();
  });
});
