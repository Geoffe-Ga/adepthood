/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import { attemptSeedBundle, type SeedBundleRequest } from '../importSeedDocument';

import { setNetworkOnlineGetter } from '@/api/networkSignal';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

const BUNDLE: SeedBundleRequest = {
  contentBase64: 'UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==',
  namespace: 'My Vault',
  members: ['a.md', 'b.md', 'c.md'],
};

const RUN = 'run-abcdef0123456789';

function reply(body: unknown, status = 202) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
  });
}

function answered(statuses: (string | null)[], paths = BUNDLE.members) {
  return reply({
    destination: 'vault',
    vault_status: 'accepted',
    vault_pass_running: true,
    message: 'answered',
    members: statuses.map((status, index) => ({
      relative_path: paths[index],
      stored: status === 'accepted',
      vault_status: status,
      vault_ref: status === 'accepted' ? `f-${index}` : null,
    })),
  });
}

function whole(vaultStatus: string, retryAfter: number | null = null) {
  return reply({
    destination: 'vault',
    vault_status: vaultStatus,
    retry_after_seconds: retryAfter,
    message: 'whole',
    members: [],
  });
}

beforeEach(() => {
  mockFetch.mockReset();
});

afterEach(() => {
  setNetworkOnlineGetter(null);
});

describe('one bundle attempt (#3993)', () => {
  test('reads each member its own outcome, in the run vocabulary', async () => {
    mockFetch.mockReturnValueOnce(answered(['accepted', 'deferred', 'unsupported_source']));

    const attempt = await attemptSeedBundle(BUNDLE, 'personal', RUN);

    expect(attempt).toMatchObject({
      status: 'ingested',
      answered: true,
      sent: true,
      passRunning: true,
      members: ['ingested', 'deferred', 'unsupported_source'],
    });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.members).toEqual(BUNDLE.members);
    expect(body.upload_run).toBe(RUN);
    expect(body.source_namespace).toBe('My Vault');
    expect(body).not.toHaveProperty('on_conflict');
  });

  test('cannot vouch for a member whose row is missing, unstated or names another path', async () => {
    mockFetch.mockReturnValueOnce(answered(['accepted', null], ['a.md', 'b.md']));
    expect((await attemptSeedBundle(BUNDLE, 'personal', RUN)).members).toEqual([
      'ingested',
      'unconfirmed',
      'unconfirmed',
    ]);

    mockFetch.mockReturnValueOnce(
      answered(['accepted', 'accepted', 'accepted'], ['a.md', 'x.md', 'c.md']),
    );
    expect((await attemptSeedBundle(BUNDLE, 'personal', RUN)).members).toEqual([
      'ingested',
      'unconfirmed',
      'ingested',
    ]);
  });

  test('an Intimate bundle is settled on the device, and nothing is sent (#4197)', async () => {
    const attempt = await attemptSeedBundle(BUNDLE, 'intimate', RUN);

    expect(attempt).toMatchObject({ status: 'tier_refused', sent: false });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a vault that cannot take bundles answers for the whole bundle, with no members', async () => {
    mockFetch.mockReturnValueOnce(whole('capability_unsupported'));

    const attempt = await attemptSeedBundle(BUNDLE, 'personal', RUN);

    expect(attempt.status).toBe('capability_unsupported');
    expect(attempt.members).toBeUndefined();
  });

  test('a busy vault is a wait, not charged against the pace, with the wait it named', async () => {
    mockFetch.mockReturnValueOnce(whole('vault_busy', 7));

    expect(await attemptSeedBundle(BUNDLE, 'personal', RUN)).toMatchObject({
      status: 'vault_busy',
      answered: false,
      retryAfterSeconds: 7,
    });
  });

  test('an unresponsive vault is a counted wait', async () => {
    mockFetch.mockReturnValueOnce(whole('vault_unresponsive', 3));

    expect(await attemptSeedBundle(BUNDLE, 'personal', RUN)).toMatchObject({
      status: 'vault_unresponsive',
      answered: true,
      retryAfterSeconds: 3,
    });
  });

  test('an account with no vault is told so for the whole bundle', async () => {
    mockFetch.mockReturnValueOnce(
      reply({ destination: 'corpus', corpus_status: 'vault_required', message: 'm', members: [] }),
    );

    expect((await attemptSeedBundle(BUNDLE, 'personal', RUN)).status).toBe('vault_required');
  });

  test('a 429 carries its Retry-After and is not counted', async () => {
    mockFetch.mockReturnValueOnce(
      Promise.resolve({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '4' }),
        json: () => Promise.resolve({ detail: 'rate_limit_exceeded' }),
      }),
    );

    expect(await attemptSeedBundle(BUNDLE, 'personal', RUN)).toMatchObject({
      status: 'rate_limited',
      answered: false,
      retryAfterSeconds: 4,
    });
  });

  test('a request that never came back is the connection, not the bundle', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Network request failed'));

    expect(await attemptSeedBundle(BUNDLE, 'personal', RUN)).toMatchObject({
      status: 'unconfirmed',
      connection: 'unreachable',
    });
  });

  test('an offline device sends nothing', async () => {
    setNetworkOnlineGetter(() => false);

    expect(await attemptSeedBundle(BUNDLE, 'personal', RUN)).toMatchObject({
      status: 'offline',
      sent: false,
      connection: 'offline',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
