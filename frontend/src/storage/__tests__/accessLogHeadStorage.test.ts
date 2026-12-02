import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { ACCESS_LOG_HEAD_KEY, loadAccessLogHead, saveAccessLogHead } from '../accessLogHeadStorage';
import { setActiveUser } from '../userScope';

/**
 * The head of "Who has read your Corpus" this device was last shown (#3886):
 * per account, per vault, and no head at all whenever it cannot be read.
 */

const mockStore = new Map<string, string>();

jest.mock('@react-native-async-storage/async-storage', () => ({
  setItem: jest.fn((key: string, value: string) => {
    mockStore.set(key, value);
    return Promise.resolve();
  }),
  getItem: jest.fn((key: string) => Promise.resolve(mockStore.get(key) ?? null)),
  removeItem: jest.fn((key: string) => {
    mockStore.delete(key);
    return Promise.resolve();
  }),
}));

const mockAsyncStorage = AsyncStorage as jest.Mocked<typeof AsyncStorage>;
const VAULT = 'a'.repeat(64);
const HEAD = { seq: 412, hash: 'b'.repeat(64) };

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  setActiveUser(1);
});

afterEach(() => {
  setActiveUser(null);
});

describe('access log head storage', () => {
  test('round-trips a head for its vault', async () => {
    await saveAccessLogHead(VAULT, HEAD);
    await expect(loadAccessLogHead()).resolves.toEqual({ vault: VAULT, ...HEAD });
  });

  test("never hands one account another's head", async () => {
    await saveAccessLogHead(VAULT, HEAD);
    setActiveUser(2);
    await expect(loadAccessLogHead()).resolves.toBeNull();
  });

  test('clears a corrupt value and reads it as no head', async () => {
    mockStore.set(`${ACCESS_LOG_HEAD_KEY}#u1`, '{"vault":1}');
    await expect(loadAccessLogHead()).resolves.toBeNull();
    expect(mockStore.has(`${ACCESS_LOG_HEAD_KEY}#u1`)).toBe(false);
  });

  test('clears unparseable JSON', async () => {
    mockStore.set(`${ACCESS_LOG_HEAD_KEY}#u1`, '{');
    await expect(loadAccessLogHead()).resolves.toBeNull();
    expect(mockStore.has(`${ACCESS_LOG_HEAD_KEY}#u1`)).toBe(false);
  });

  test('reads a failed read as no head and keeps the value', async () => {
    await saveAccessLogHead(VAULT, HEAD);
    mockAsyncStorage.getItem.mockRejectedValueOnce(new Error('disk'));
    await expect(loadAccessLogHead()).resolves.toBeNull();
    await expect(loadAccessLogHead()).resolves.toEqual({ vault: VAULT, ...HEAD });
  });

  test('swallows a failed write', async () => {
    mockAsyncStorage.setItem.mockRejectedValueOnce(new Error('disk'));
    await expect(saveAccessLogHead(VAULT, HEAD)).resolves.toBeUndefined();
  });
});
