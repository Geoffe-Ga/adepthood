/* global describe, test, expect, beforeEach, jest */
import AsyncStorage from '@react-native-async-storage/async-storage';

import type { DepthPreferences } from '../../api';
import {
  clearCachedDepthPreferences,
  loadCachedDepthPreferences,
  saveCachedDepthPreferences,
} from '../depthPreferencesStorage';
import { setActiveUser } from '../userScope';

/**
 * The device's copy of an account's last-known screen and ring choices, read
 * on a cold start so the shell opens on the screens the person kept instead of
 * flashing the Journal until the server answers. The scoping assertions are
 * the point: one account's choices must never shape another account's shell.
 */

jest.mock('@react-native-async-storage/async-storage', () => ({
  setItem: jest.fn(() => Promise.resolve()),
  getItem: jest.fn(() => Promise.resolve(null)),
  removeItem: jest.fn(() => Promise.resolve()),
}));

const mockAsyncStorage = AsyncStorage as jest.Mocked<typeof AsyncStorage>;

const KEY_BASE = '@adepthood/depth_preferences';
const ACCOUNT_A = 7;
const ACCOUNT_B = 8;

const JOURNAL_OFF: DepthPreferences = {
  enable_habits: true,
  enable_practices: false,
  enable_course: true,
  enable_sangha: true,
  enable_journal: false,
  enable_prompts: true,
  enable_map: true,
};

let store: Record<string, string>;

beforeEach(() => {
  jest.clearAllMocks();
  store = {};
  mockAsyncStorage.setItem.mockImplementation((key: string, value: string) => {
    store[key] = value;
    return Promise.resolve();
  });
  mockAsyncStorage.getItem.mockImplementation((key: string) => Promise.resolve(store[key] ?? null));
  mockAsyncStorage.removeItem.mockImplementation((key: string) => {
    delete store[key];
    return Promise.resolve();
  });
  setActiveUser(ACCOUNT_A);
});

describe('depth-preferences cache', () => {
  test('is empty until something is saved', async () => {
    expect(await loadCachedDepthPreferences()).toBeNull();
  });

  test('round-trips the saved choices', async () => {
    await saveCachedDepthPreferences(JOURNAL_OFF);

    expect(await loadCachedDepthPreferences()).toEqual(JOURNAL_OFF);
  });

  test('writes under the signed-in account, never the bare key', async () => {
    await saveCachedDepthPreferences(JOURNAL_OFF);

    expect(Object.keys(store)).toEqual([`${KEY_BASE}#u${ACCOUNT_A}`]);
  });

  test('another account on the device never reads the choices', async () => {
    await saveCachedDepthPreferences(JOURNAL_OFF);
    setActiveUser(ACCOUNT_B);

    expect(await loadCachedDepthPreferences()).toBeNull();
  });

  test('neither reads nor writes while no account is signed in', async () => {
    store[KEY_BASE] = JSON.stringify(JOURNAL_OFF);
    setActiveUser(null);

    await saveCachedDepthPreferences(JOURNAL_OFF);

    expect(await loadCachedDepthPreferences()).toBeNull();
    expect(mockAsyncStorage.setItem).not.toHaveBeenCalled();
  });

  test('clear removes only the signed-in account’s copy', async () => {
    await saveCachedDepthPreferences(JOURNAL_OFF);
    setActiveUser(ACCOUNT_B);
    await saveCachedDepthPreferences(JOURNAL_OFF);

    await clearCachedDepthPreferences();

    expect(Object.keys(store)).toEqual([`${KEY_BASE}#u${ACCOUNT_A}`]);
  });

  test('drops a corrupt copy so the next launch starts clean', async () => {
    store[`${KEY_BASE}#u${ACCOUNT_A}`] = '{not json';

    expect(await loadCachedDepthPreferences()).toBeNull();
    expect(store).toEqual({});
  });

  test('drops a copy missing a flag rather than guessing it', async () => {
    const partial = Object.fromEntries(
      Object.entries(JOURNAL_OFF).filter(([field]) => field !== 'enable_map'),
    );
    store[`${KEY_BASE}#u${ACCOUNT_A}`] = JSON.stringify(partial);

    expect(await loadCachedDepthPreferences()).toBeNull();
    expect(store).toEqual({});
  });

  test('a failed read keeps the stored copy and reads as empty', async () => {
    await saveCachedDepthPreferences(JOURNAL_OFF);
    mockAsyncStorage.getItem.mockRejectedValueOnce(new Error('disk'));

    expect(await loadCachedDepthPreferences()).toBeNull();
    expect(Object.keys(store)).toHaveLength(1);
  });

  test('a failed write never rejects', async () => {
    mockAsyncStorage.setItem.mockRejectedValueOnce(new Error('quota'));

    await expect(saveCachedDepthPreferences(JOURNAL_OFF)).resolves.toBeUndefined();
  });
});
