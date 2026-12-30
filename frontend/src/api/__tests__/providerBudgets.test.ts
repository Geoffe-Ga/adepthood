/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import {
  ApiTimeoutError,
  DETECTION_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  JOURNAL_SAVE_SERVER_MARGIN_MS,
  JOURNAL_SAVE_TIMEOUT_MS,
  PROVIDER_CLASSIFICATION_DEADLINE_MS,
  PROVIDER_REFLECTION_DEADLINE_MS,
  REFLECTION_SERVER_MARGIN_MS,
  TRANSCRIBE_PROVIDER_DEADLINE_MS,
  TRANSCRIBE_SERVER_MARGIN_MS,
  TRANSCRIBE_TIMEOUT_MS,
  VAULT_REFLECTION_DEADLINE_MS,
  completionSuggestions,
  journal,
} from '../index';

// The phone never gives up on a provider call before the server's own budget
// for it is spent (#3920). Each `*_DEADLINE_MS` here mirrors a backend
// constant that `backend/tests/test_provider_client_timeouts.py` (or, for the
// reflection pass, `test_reflection_client_timeout.py`) pins; these tests hold
// each wait above its mirror, so either side changing alone fails.

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

function hangUntilAborted(): void {
  mockFetch.mockImplementation(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
  );
}

/** Whether ``pending`` has settled, read after flushing queued microtasks. */
async function settledAfter(pending: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await jest.advanceTimersByTimeAsync(ms);
  return settled;
}

describe('the wait on each provider call outlasts the server budget (#3920)', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  test('a page waits for its provider budget plus a margin', () => {
    expect(TRANSCRIBE_SERVER_MARGIN_MS).toBeGreaterThan(0);
    expect(TRANSCRIBE_TIMEOUT_MS).toBe(
      TRANSCRIBE_PROVIDER_DEADLINE_MS + TRANSCRIBE_SERVER_MARGIN_MS,
    );
  });

  test('a save waits for its classification budget plus a margin', () => {
    expect(JOURNAL_SAVE_SERVER_MARGIN_MS).toBeGreaterThan(0);
    expect(JOURNAL_SAVE_TIMEOUT_MS).toBe(
      PROVIDER_CLASSIFICATION_DEADLINE_MS + JOURNAL_SAVE_SERVER_MARGIN_MS,
    );
  });

  test('a completion check waits past the longer of the provider and vault budgets', () => {
    for (const budget of [PROVIDER_REFLECTION_DEADLINE_MS, VAULT_REFLECTION_DEADLINE_MS]) {
      expect(DETECTION_TIMEOUT_MS).toBeGreaterThanOrEqual(budget + REFLECTION_SERVER_MARGIN_MS);
    }
    expect(DETECTION_TIMEOUT_MS).toBeGreaterThan(FETCH_TIMEOUT_MS);
  });

  describe('timing', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      hangUntilAborted();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test('a completion check is still waiting once the default fetch timeout has passed', async () => {
      const pending = completionSuggestions.detect(7, 'tok');
      pending.catch(() => undefined);

      expect(await settledAfter(pending, FETCH_TIMEOUT_MS + 1)).toBe(false);
      await expect(
        (async () => {
          await jest.advanceTimersByTimeAsync(DETECTION_TIMEOUT_MS - FETCH_TIMEOUT_MS);
          return pending;
        })(),
      ).rejects.toBeInstanceOf(ApiTimeoutError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test('a save is still waiting once its classification budget has passed', async () => {
      const pending = journal.create({ message: 'a page' }, { token: 'tok' });
      pending.catch(() => undefined);

      expect(await settledAfter(pending, PROVIDER_CLASSIFICATION_DEADLINE_MS + 1)).toBe(false);
      const [, init] = mockFetch.mock.calls[0];
      expect(init.signal.aborted).toBe(false);
    });
  });
});
