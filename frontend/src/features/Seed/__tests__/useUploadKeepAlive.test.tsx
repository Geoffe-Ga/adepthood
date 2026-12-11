/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { useUploadKeepAlive } from '../useUploadKeepAlive';

import { noteUploadPageHidden, noteUploadPageShown } from '@/store/useUploadQueueStore';

/**
 * #3811: a phone browser shows no `beforeunload` prompt, and switching apps
 * suspends the page without any unload at all. So while the queue is sending
 * the page keeps the screen awake, asks again for that when it comes back to
 * the front (the browser drops it on the way out), and tells the queue when it
 * went and when it came back.
 */

jest.mock('@/store/useUploadQueueStore', () => ({
  noteUploadPageHidden: jest.fn(),
  noteUploadPageShown: jest.fn(),
}));

type Listener = () => void;

/** An event target that remembers its listeners, so a test can fire them. */
interface FakeTarget {
  listeners: Map<string, Set<Listener>>;
  addEventListener: jest.Mock;
  removeEventListener: jest.Mock;
  fire: (_type: string) => void;
}

function fakeTarget(): FakeTarget {
  const listeners = new Map<string, Set<Listener>>();
  return {
    listeners,
    addEventListener: jest.fn((type: string, listener: Listener) => {
      const set = listeners.get(type) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(type, set);
    }),
    removeEventListener: jest.fn((type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    }),
    fire: (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

interface FakePage extends FakeTarget {
  visibilityState: 'visible' | 'hidden';
}

interface FakeSentinel {
  released: boolean;
  release: jest.Mock;
}

interface FakeWakeLock {
  request: jest.Mock;
  sentinels: FakeSentinel[];
}

function fakeSentinel(): FakeSentinel {
  const sentinel: FakeSentinel = {
    released: false,
    release: jest.fn(() => {
      sentinel.released = true;
      return Promise.resolve();
    }),
  };
  return sentinel;
}

function fakeWakeLock(): FakeWakeLock {
  const sentinels: FakeSentinel[] = [];
  return {
    sentinels,
    request: jest.fn(() => {
      const sentinel = fakeSentinel();
      sentinels.push(sentinel);
      return Promise.resolve(sentinel);
    }),
  };
}

interface MutableGlobal {
  window?: unknown;
  document?: unknown;
}

const globalRef = globalThis as MutableGlobal;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
let originalOS: typeof Platform.OS;
let view: FakeTarget;
let page: FakePage;

function setPlatform(os: string): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

function setNavigator(value: unknown): void {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

/** Let the wake lock's promises settle; no timer is involved. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  originalOS = Platform.OS;
  setPlatform('web');
  view = fakeTarget();
  page = { ...fakeTarget(), visibilityState: 'visible' };
  globalRef.window = view;
  globalRef.document = page;
  jest.clearAllMocks();
});

afterEach(() => {
  Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  delete globalRef.window;
  delete globalRef.document;
  if (originalNavigator === undefined) {
    delete (globalThis as { navigator?: unknown }).navigator;
  } else {
    Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});

describe('keeping the screen awake while the queue sends (#3811)', () => {
  test('holds a screen wake lock while active', async () => {
    const wakeLock = fakeWakeLock();
    setNavigator({ wakeLock });

    renderHook(() => useUploadKeepAlive(true));
    await flush();

    expect(wakeLock.request).toHaveBeenCalledTimes(1);
    expect(wakeLock.request).toHaveBeenCalledWith('screen');
  });

  test('lets the screen sleep again once the queue drains', async () => {
    const wakeLock = fakeWakeLock();
    setNavigator({ wakeLock });
    const { rerender } = renderHook<void, { active: boolean }>(
      ({ active }) => useUploadKeepAlive(active),
      { initialProps: { active: true } },
    );
    await flush();

    rerender({ active: false });

    expect(wakeLock.sentinels[0]?.release).toHaveBeenCalledTimes(1);
  });

  test('asks again on coming back to the front, after the browser let it go', async () => {
    const wakeLock = fakeWakeLock();
    setNavigator({ wakeLock });
    renderHook(() => useUploadKeepAlive(true));
    await flush();
    const first = wakeLock.sentinels[0];
    if (first === undefined) throw new Error('no wake lock was held');

    page.visibilityState = 'hidden';
    page.fire('visibilitychange');
    first.released = true;
    page.visibilityState = 'visible';
    page.fire('visibilitychange');
    await flush();

    expect(wakeLock.request).toHaveBeenCalledTimes(2);
  });

  test('does not ask twice while it still holds one', async () => {
    const wakeLock = fakeWakeLock();
    setNavigator({ wakeLock });
    renderHook(() => useUploadKeepAlive(true));
    await flush();

    view.fire('pageshow');
    await flush();

    expect(wakeLock.request).toHaveBeenCalledTimes(1);
  });

  test('a lock granted after the queue drained is let go at once', async () => {
    let grant = (_sentinel: FakeSentinel): void => undefined;
    const wakeLock = {
      request: jest.fn(
        () =>
          new Promise<FakeSentinel>((resolve) => {
            grant = resolve;
          }),
      ),
    };
    setNavigator({ wakeLock });
    const { rerender } = renderHook<void, { active: boolean }>(
      ({ active }) => useUploadKeepAlive(active),
      { initialProps: { active: true } },
    );

    rerender({ active: false });
    const late = fakeSentinel();
    grant(late);
    await flush();

    expect(late.release).toHaveBeenCalledTimes(1);
  });

  test('a refused lock leaves the upload going, and is asked for again on return', async () => {
    const wakeLock = {
      request: jest
        .fn<Promise<FakeSentinel>, [string]>()
        .mockRejectedValueOnce(new Error('NotAllowedError'))
        .mockResolvedValue(fakeSentinel()),
    };
    setNavigator({ wakeLock });

    renderHook(() => useUploadKeepAlive(true));
    await flush();
    page.fire('visibilitychange');
    await flush();

    expect(wakeLock.request).toHaveBeenCalledTimes(2);
  });

  test('a browser without the API still uploads, and still hears the page come and go', () => {
    setNavigator({});

    expect(() => renderHook(() => useUploadKeepAlive(true))).not.toThrow();
    page.visibilityState = 'hidden';
    page.fire('visibilitychange');

    expect(noteUploadPageHidden).toHaveBeenCalledTimes(1);
  });
});

describe('telling the queue when the page went and came back (#3811)', () => {
  test('hidden, then visible again', () => {
    setNavigator({});
    renderHook(() => useUploadKeepAlive(true));

    page.visibilityState = 'hidden';
    page.fire('visibilitychange');
    page.visibilityState = 'visible';
    page.fire('visibilitychange');

    expect(noteUploadPageHidden).toHaveBeenCalledTimes(1);
    expect(noteUploadPageShown).toHaveBeenCalledTimes(1);
  });

  test('a page shown again from the back-forward cache counts as coming back', () => {
    setNavigator({});
    renderHook(() => useUploadKeepAlive(true));

    view.fire('pageshow');

    expect(noteUploadPageShown).toHaveBeenCalledTimes(1);
  });

  test('stops listening once the queue drains', () => {
    setNavigator({});
    const { rerender } = renderHook<void, { active: boolean }>(
      ({ active }) => useUploadKeepAlive(active),
      { initialProps: { active: true } },
    );

    rerender({ active: false });
    page.fire('visibilitychange');
    view.fire('pageshow');

    expect(noteUploadPageHidden).not.toHaveBeenCalled();
    expect(noteUploadPageShown).not.toHaveBeenCalled();
  });

  test('an idle queue listens to nothing', () => {
    setNavigator({ wakeLock: fakeWakeLock() });

    renderHook(() => useUploadKeepAlive(false));

    expect(page.addEventListener).not.toHaveBeenCalled();
    expect(view.addEventListener).not.toHaveBeenCalled();
  });

  test('a device is not a page: nothing is asked of it', () => {
    setPlatform('ios');
    const wakeLock = fakeWakeLock();
    setNavigator({ wakeLock });

    renderHook(() => useUploadKeepAlive(true));

    expect(wakeLock.request).not.toHaveBeenCalled();
    expect(page.addEventListener).not.toHaveBeenCalled();
  });

  test('no window or document, no listener and no throw', () => {
    delete globalRef.window;
    delete globalRef.document;

    expect(() => renderHook(() => useUploadKeepAlive(true))).not.toThrow();
  });
});
