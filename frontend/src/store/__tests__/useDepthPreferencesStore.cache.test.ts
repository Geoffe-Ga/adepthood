import { describe, expect, it, jest, beforeEach } from '@jest/globals';

import type { DepthPreferences, DepthPreferencesUpdate } from '../../api';

/**
 * The device copy of the last-known depth choices (#4047 follow-up): a cold
 * start publishes it at once so the shell opens on the screens the person
 * kept, and the server's answer reconciles it. The copy may never override
 * anything the server has already said in this session, and never survives
 * into another account's session.
 */

jest.mock('../../api', () => ({
  depthPreferences: { get: jest.fn(), update: jest.fn() },
}));

jest.mock('@/storage/depthPreferencesStorage', () => ({
  loadCachedDepthPreferences: jest.fn(),
  saveCachedDepthPreferences: jest.fn(() => Promise.resolve()),
  clearCachedDepthPreferences: jest.fn(() => Promise.resolve()),
}));

const mockApi = jest.requireMock('../../api') as {
  depthPreferences: {
    get: jest.Mock<(token?: string) => Promise<DepthPreferences>>;
    update: jest.Mock<
      (partial: DepthPreferencesUpdate, token?: string) => Promise<DepthPreferences>
    >;
  };
};
const mockCache = jest.requireMock('@/storage/depthPreferencesStorage') as {
  loadCachedDepthPreferences: jest.Mock<() => Promise<DepthPreferences | null>>;
  saveCachedDepthPreferences: jest.Mock<(prefs: DepthPreferences) => Promise<void>>;
};

import { setActiveUser } from '@/storage/userScope';
import {
  hydrateFromCache,
  useDepthPreferencesStore as store,
} from '@/store/useDepthPreferencesStore';

const ALL_ON: DepthPreferences = {
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};
const JOURNAL_OFF: DepthPreferences = { ...ALL_ON, enable_journal: false, enable_course: false };

function deferred<T>() {
  let resolve!: (_value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  store.getState().reset();
  mockCache.loadCachedDepthPreferences.mockResolvedValue(null);
});

describe('cold-start cache', () => {
  it('is not ready before the device copy has been read', () => {
    expect(store.getState().cacheReady).toBe(false);
  });

  it('publishes the cached choices and marks itself ready', async () => {
    mockCache.loadCachedDepthPreferences.mockResolvedValueOnce(JOURNAL_OFF);

    await hydrateFromCache();

    expect(store.getState().enable_journal).toBe(false);
    expect(store.getState().enable_course).toBe(false);
    expect(store.getState().cacheReady).toBe(true);
    expect(store.getState().serverConfirmed).toBe(false);
  });

  it('is ready on the defaults when the device holds no copy', async () => {
    await hydrateFromCache();

    expect(store.getState().enable_journal).toBe(true);
    expect(store.getState().cacheReady).toBe(true);
  });

  it('lets the server answer reconcile the cached choices', async () => {
    mockCache.loadCachedDepthPreferences.mockResolvedValueOnce(JOURNAL_OFF);
    await hydrateFromCache();
    mockApi.depthPreferences.get.mockResolvedValueOnce(ALL_ON);

    await store.getState().load('tok');

    expect(store.getState().enable_journal).toBe(true);
    expect(store.getState().serverConfirmed).toBe(true);
  });

  it('never overrides a server answer that arrived first', async () => {
    const read = deferred<DepthPreferences | null>();
    mockCache.loadCachedDepthPreferences.mockReturnValueOnce(read.promise);
    const hydrating = hydrateFromCache();
    mockApi.depthPreferences.get.mockResolvedValueOnce(ALL_ON);
    await store.getState().load('tok');

    read.resolve(JOURNAL_OFF);
    await hydrating;

    expect(store.getState().enable_journal).toBe(true);
    expect(store.getState().cacheReady).toBe(true);
  });

  it('never overrides a choice written this session', async () => {
    const read = deferred<DepthPreferences | null>();
    mockCache.loadCachedDepthPreferences.mockReturnValueOnce(read.promise);
    const hydrating = hydrateFromCache();
    mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_course: true });
    await store.getState().update({ enable_course: true }, 'tok');

    read.resolve(JOURNAL_OFF);
    await hydrating;

    expect(store.getState().enable_course).toBe(true);
    // The write's full echo is the server's snapshot, so it outranks the copy
    // for the fields the write did not name too.
    expect(store.getState().enable_journal).toBe(true);
  });

  it('drops a copy read for an account that has since left', async () => {
    const read = deferred<DepthPreferences | null>();
    mockCache.loadCachedDepthPreferences.mockReturnValueOnce(read.promise);
    const hydrating = hydrateFromCache();
    setActiveUser(2);

    read.resolve(JOURNAL_OFF);
    await hydrating;

    expect(store.getState().enable_journal).toBe(true);
    expect(store.getState().cacheReady).toBe(false);
  });

  it('drops a copy read before a reset', async () => {
    const read = deferred<DepthPreferences | null>();
    mockCache.loadCachedDepthPreferences.mockReturnValueOnce(read.promise);
    const hydrating = hydrateFromCache();
    store.getState().reset();

    read.resolve(JOURNAL_OFF);
    await hydrating;

    expect(store.getState().enable_journal).toBe(true);
    expect(store.getState().cacheReady).toBe(false);
  });

  it('remembers what the server confirmed on a read', async () => {
    mockApi.depthPreferences.get.mockResolvedValueOnce(JOURNAL_OFF);

    await store.getState().load('tok');

    expect(mockCache.saveCachedDepthPreferences).toHaveBeenCalledWith(JOURNAL_OFF);
  });

  it('remembers what the server confirmed on a write', async () => {
    mockApi.depthPreferences.update.mockResolvedValueOnce({ ...ALL_ON, enable_map: false });

    await store.getState().update({ enable_map: false }, 'tok');

    expect(mockCache.saveCachedDepthPreferences).toHaveBeenLastCalledWith({
      ...ALL_ON,
      enable_map: false,
    });
  });

  it('remembers nothing from a failed read or write', async () => {
    mockApi.depthPreferences.get.mockRejectedValueOnce(new Error('offline'));
    mockApi.depthPreferences.update.mockRejectedValueOnce(new Error('422'));

    await store.getState().load('tok');
    await store.getState().update({ enable_map: false }, 'tok');

    expect(mockCache.saveCachedDepthPreferences).not.toHaveBeenCalled();
    expect(store.getState().serverConfirmed).toBe(false);
  });

  it('remembers nothing from an answer meant for a previous account', async () => {
    const answer = deferred<DepthPreferences>();
    mockApi.depthPreferences.get.mockReturnValueOnce(answer.promise);
    const loading = store.getState().load('tok');
    setActiveUser(2);

    answer.resolve(JOURNAL_OFF);
    await loading;

    expect(mockCache.saveCachedDepthPreferences).not.toHaveBeenCalled();
    expect(store.getState().serverConfirmed).toBe(false);
  });

  it('reset clears both readiness marks', async () => {
    await hydrateFromCache();
    mockApi.depthPreferences.get.mockResolvedValueOnce(ALL_ON);
    await store.getState().load('tok');

    store.getState().reset();

    expect(store.getState().cacheReady).toBe(false);
    expect(store.getState().serverConfirmed).toBe(false);
  });
});
