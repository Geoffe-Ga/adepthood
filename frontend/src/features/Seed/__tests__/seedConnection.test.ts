/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import * as FileSystem from 'expo-file-system';

import type { SeedAttempt } from '../importSeedDocument';
import type { PickedDocument } from '../pickSeedDocuments';
import { createVaultBackpressure, type VaultBackpressure } from '../seedBackpressure';
import {
  CONNECTION_FAILURES_TO_PAUSE,
  CONNECTION_RECHECK_MS,
  connectionReady,
  createConnectionWatch,
  probeRelayAnswers,
  type SeedDeviceSignals,
} from '../seedConnection';
import type { SeedRunAction } from '../seedRun';
import { sendOne, type SendContext } from '../seedSend';
import { createSeedUploadPacer } from '../seedUploadPacing';

import { setNetworkOnlineGetter } from '@/api/networkSignal';

/**
 * The connection watch behind a run's pause (#3868), below the queue: what it
 * counts, when a session counts as back, and that an answer which never came is
 * never read as a healthy vault.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const mocked = FileSystem as unknown as { __fileBase64: jest.Mock; __fileSize: jest.Mock };

const ANSWERED: SeedAttempt = {
  status: 'ingested',
  answered: true,
  retryAfterSeconds: null,
  sent: true,
  passRunning: false,
};

function troubled(connection: NonNullable<SeedAttempt['connection']>): SeedAttempt {
  return { ...ANSWERED, status: 'unconfirmed', connection };
}

/** Device signals a test moves by hand. */
function fakeSignals(): SeedDeviceSignals & { session: number; token: boolean } {
  const signals = {
    session: 1,
    token: true,
    authSession: () => signals.session,
    hasSession: () => signals.token,
  };
  return signals;
}

beforeEach(() => {
  jest.useFakeTimers();
  mockFetch.mockReset();
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue('c2VlZA==');
  mocked.__fileSize.mockReturnValue(64);
});

afterEach(() => {
  setNetworkOnlineGetter(null);
  jest.useRealTimers();
});

describe('the connection watch', () => {
  test('pauses after enough unanswered documents in a row, and any answer breaks the streak', () => {
    const watch = createConnectionWatch(fakeSignals());
    for (let count = 1; count < CONNECTION_FAILURES_TO_PAUSE; count += 1) {
      watch.observe(troubled('unreachable'));
    }
    expect(watch.relayPaused()).toBe(false);

    watch.observe(ANSWERED);
    watch.observe(troubled('unreachable'));
    expect(watch.relayPaused()).toBe(false);
    for (let count = 1; count < CONNECTION_FAILURES_TO_PAUSE; count += 1) {
      watch.observe(troubled('unreachable'));
    }
    expect(watch.relayPaused()).toBe(true);

    watch.relayAnswered();
    expect(watch.relayPaused()).toBe(false);
  });

  test('a document decided on device neither breaks nor adds to the streak', () => {
    const watch = createConnectionWatch(fakeSignals());
    for (let count = 0; count < CONNECTION_FAILURES_TO_PAUSE; count += 1) {
      watch.observe(troubled('unreachable'));
      watch.observe({ ...ANSWERED, status: 'too_large', answered: false, sent: false });
      watch.observe(troubled('offline'));
    }

    expect(watch.relayPaused()).toBe(true);
  });

  test('a session counts as back only once a new one has begun and holds a token', () => {
    const signals = fakeSignals();
    const watch = createConnectionWatch(signals);
    expect(watch.sessionLost()).toBe(false);

    watch.observe(troubled('session'));
    expect(watch.sessionLost()).toBe(true);

    // The ended session's token, still held for a moment, is not a sign-in.
    expect(watch.sessionLost()).toBe(true);
    // A new session that holds no token yet is not one either.
    signals.session += 1;
    signals.token = false;
    expect(watch.sessionLost()).toBe(true);

    signals.token = true;
    expect(watch.sessionLost()).toBe(false);
  });

  test('a new run forgets what the last one learned', () => {
    const watch = createConnectionWatch(fakeSignals());
    for (let count = 0; count < CONNECTION_FAILURES_TO_PAUSE; count += 1) {
      watch.observe(troubled('unreachable'));
    }
    watch.observe(troubled('session'));

    watch.reset();

    expect(watch.relayPaused()).toBe(false);
    expect(watch.sessionLost()).toBe(false);
  });
});

describe('the relay check', () => {
  test('any answer at all means the relay is answering, a reachable vault or not', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ state: 'unreachable', checked_at: '2026-11-30T09:00:00Z' }),
    });

    await expect(probeRelayAnswers()).resolves.toBe(true);
  });

  test('no answer means it is not', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));

    await expect(probeRelayAnswers()).resolves.toBe(false);
  });
});

describe('a held document', () => {
  test('a send stopped while the device is offline never goes', async () => {
    setNetworkOnlineGetter(() => false);
    const stop = new AbortController();
    const actions: SeedRunAction[] = [];
    const ready = connectionReady('seed-0', {
      dispatch: (action) => actions.push(action),
      signal: stop.signal,
      connection: createConnectionWatch(fakeSignals()),
      probeRelay: () => Promise.resolve(true),
    });

    await jest.advanceTimersByTimeAsync(CONNECTION_RECHECK_MS);
    stop.abort();

    await expect(ready).resolves.toBe(false);
    expect(actions).toEqual([{ type: 'wait', id: 'seed-0', cause: 'connection' }]);
  });
});

describe('an answer that never came', () => {
  test('is not read as a healthy vault, however fast it failed', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));
    const backpressure: VaultBackpressure = createVaultBackpressure(() => Date.now());
    const observe = jest.spyOn(backpressure, 'observe');
    const document: PickedDocument = {
      name: 'a.md',
      uri: 'file:///cache/a.md',
      size: 64,
      seedable: true,
    };
    const context: SendContext = {
      dispatch: () => undefined,
      signal: new AbortController().signal,
      requestSignal: new AbortController().signal,
      pacer: createSeedUploadPacer(() => Date.now()),
      backpressure,
      probe: () => Promise.resolve(true),
      connection: createConnectionWatch(fakeSignals()),
      probeRelay: () => Promise.resolve(true),
      runId: 'run',
    };

    const settled = sendOne('seed-0', { document, tier: 'personal' }, context);
    await jest.advanceTimersByTimeAsync(0);

    await expect(settled).resolves.toEqual({ status: 'unconfirmed' });
    expect(observe).not.toHaveBeenCalled();
  });
});
