/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import {
  clearUploadRunMarker,
  markUploadRunGoing,
  takeStoppedUploadRun,
  UPLOAD_RUN_MARKER_KEY,
} from '../uploadRunMarker';

/**
 * #3811: a phone browser may discard a page it suspended, and the picked files
 * go with it. A small mark this tab keeps while the queue sends -- two counts,
 * never a name or a byte -- lets the next open of the Seed screen say the last
 * upload stopped partway and how much of it landed.
 */

interface FakeStorage {
  values: Map<string, string>;
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
}

function fakeStorage(): FakeStorage {
  const values = new Map<string, string>();
  return {
    values,
    getItem: jest.fn((key: string) => values.get(key) ?? null),
    setItem: jest.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: jest.fn((key: string) => {
      values.delete(key);
    }),
  };
}

interface MutableGlobal {
  sessionStorage?: unknown;
}

const globalRef = globalThis as MutableGlobal;
let storage: FakeStorage;

beforeEach(() => {
  storage = fakeStorage();
  globalRef.sessionStorage = storage;
});

afterEach(() => {
  delete globalRef.sessionStorage;
});

describe('the mark of an upload still going (#3811)', () => {
  test('a run the page lost is read back once, as counts only', () => {
    markUploadRunGoing({ sent: 12, landed: 11 });

    expect(JSON.parse(storage.values.get(UPLOAD_RUN_MARKER_KEY) ?? '')).toEqual({
      sent: 12,
      landed: 11,
    });
    expect(takeStoppedUploadRun()).toEqual({ sent: 12, landed: 11 });
    expect(takeStoppedUploadRun()).toBeNull();
  });

  test('a run that ended leaves nothing to say', () => {
    markUploadRunGoing({ sent: 3, landed: 3 });

    clearUploadRunMarker();

    expect(takeStoppedUploadRun()).toBeNull();
  });

  test('nothing marked reads as nothing', () => {
    expect(takeStoppedUploadRun()).toBeNull();
  });

  test.each([
    ['not JSON', '{'],
    ['not an object', '7'],
    ['null', 'null'],
    ['a count missing', JSON.stringify({ sent: 2 })],
    ['a count that is not a number', JSON.stringify({ sent: 2, landed: 'two' })],
    ['a negative count', JSON.stringify({ sent: 2, landed: -1 })],
  ])('a mark that is %s is dropped and reads as nothing', (_label, raw) => {
    storage.values.set(UPLOAD_RUN_MARKER_KEY, raw);

    expect(takeStoppedUploadRun()).toBeNull();
    expect(storage.values.has(UPLOAD_RUN_MARKER_KEY)).toBe(false);
  });

  test('a device with no session storage keeps no mark, and nothing throws', () => {
    delete globalRef.sessionStorage;

    expect(() => markUploadRunGoing({ sent: 1, landed: 0 })).not.toThrow();
    expect(() => clearUploadRunMarker()).not.toThrow();
    expect(takeStoppedUploadRun()).toBeNull();
  });

  test('a session storage the browser blocks outright reads as none, and nothing throws', () => {
    // Where storage is blocked (a sandboxed frame, cookies refused), merely
    // reading the global throws a SecurityError before any method is called.
    Object.defineProperty(globalRef, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('SecurityError');
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(() => markUploadRunGoing({ sent: 1, landed: 0 })).not.toThrow();
    expect(() => clearUploadRunMarker()).not.toThrow();
    expect(takeStoppedUploadRun()).toBeNull();
    const storageNamed = { storage: 'upload_run_marker' };
    expect(warn.mock.calls).toEqual([
      ['storage_read_failed', storageNamed],
      ['storage_read_failed', storageNamed],
      ['storage_read_failed', storageNamed],
    ]);
    warn.mockRestore();
  });

  test('storage that refuses (a private window, say) never stops the upload', () => {
    const refusing = {
      getItem: jest.fn(() => {
        throw new Error('SecurityError');
      }),
      setItem: jest.fn(() => {
        throw new Error('QuotaExceededError');
      }),
      removeItem: jest.fn(() => {
        throw new Error('SecurityError');
      }),
    };
    globalRef.sessionStorage = refusing;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(() => markUploadRunGoing({ sent: 1, landed: 0 })).not.toThrow();
    expect(() => clearUploadRunMarker()).not.toThrow();
    expect(takeStoppedUploadRun()).toBeNull();
    const storageNamed = { storage: 'upload_run_marker' };
    expect(warn.mock.calls).toEqual([
      ['storage_write_failed', storageNamed],
      ['storage_clear_failed', storageNamed],
      ['storage_read_failed', storageNamed],
    ]);
    warn.mockRestore();
  });
});
