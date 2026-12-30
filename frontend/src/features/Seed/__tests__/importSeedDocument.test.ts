/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import * as FileSystem from 'expo-file-system';

import { attemptSeedDocument, importSeedDocument } from '../importSeedDocument';
import type { PickedDocument } from '../pickSeedDocuments';
import { MAX_SEED_DOCUMENT_BYTES } from '../readSeedDocument';

import { corpus } from '@/api';
import { setNetworkOnlineGetter } from '@/api/networkSignal';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

const mocked = FileSystem as unknown as {
  __fileBase64: jest.Mock;
  __fileSize: jest.Mock;
};

/** Distinctive fixture so a leak into a log or a payload is unmistakable. */
const SENTINEL_BASE64 = 'WlpaWl9TRU5USU5FTF9ET0NVTUVOVF9aWlpa';

function document(overrides: Partial<PickedDocument> = {}): PickedDocument {
  return { name: 'seed.md', uri: 'file:///cache/seed.md', size: 64, seedable: true, ...overrides };
}

function accepted(status = 202, body: unknown = undefined) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

/** What the endpoint answers an account that has connected no vault. */
function corpusReply(corpusStatus: string, fragmentId: number | null = null) {
  return accepted(202, {
    destination: 'corpus',
    stored: corpusStatus === 'stored',
    vault_status: null,
    vault_ref: null,
    tags: [],
    corpus_status: corpusStatus,
    fragment_id: fragmentId,
    message: 'something honest',
  });
}

/** What it answers an account that has one. */
function vaultReply(vaultStatus: string) {
  return accepted(202, {
    destination: 'vault',
    stored: vaultStatus === 'accepted',
    vault_status: vaultStatus,
    vault_ref: null,
    tags: [],
    corpus_status: null,
    fragment_id: null,
    message: 'something honest',
  });
}

afterEach(() => {
  setNetworkOnlineGetter(null);
});

beforeEach(() => {
  mockFetch.mockReset();
  mocked.__fileBase64.mockReset();
  mocked.__fileSize.mockReset();
  mocked.__fileBase64.mockResolvedValue(SENTINEL_BASE64);
  mocked.__fileSize.mockReturnValue(64);
});

describe('picker to request body', () => {
  test('names where a folder document sat, so same-named notes stay two documents', async () => {
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));

    await importSeedDocument(
      document({
        name: 'Index.md',
        source: { namespace: 'My Vault', relativePath: 'Work/Index.md' },
      }),
      'personal',
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.filename).toBe('Index.md');
    expect(body.source_namespace).toBe('My Vault');
    expect(body.source_relative_path).toBe('Work/Index.md');
  });

  test('sends the picked file as base64 JSON under its own name and tier', async () => {
    mockFetch.mockReturnValueOnce(corpusReply('stored', 7));

    const status = await importSeedDocument(document(), 'personal');

    expect(status).toBe('in_corpus');
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/corpus/import');
    expect(JSON.parse(init.body)).toEqual({
      filename: 'seed.md',
      content_base64: SENTINEL_BASE64,
      classification: 'personal',
      // A loose file asks before it replaces a different document (#3992).
      on_conflict: 'ask',
    });
  });

  test('carries the intimate tier through unchanged', async () => {
    mockFetch.mockReturnValueOnce(corpusReply('tier_refused'));

    await importSeedDocument(document(), 'intimate');

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).classification).toBe('intimate');
  });
});

describe('an account with no vault', () => {
  test('is told it needs a place for its corpus, in one request', async () => {
    // #3015/#3016: a corpus lives in a vault, so with none the server keeps
    // nothing and says so. The run renders that answer as its own status, not
    // as a failure and not as a document that landed.
    mockFetch.mockReturnValueOnce(corpusReply('vault_required'));

    const status = await importSeedDocument(document(), 'personal');

    expect(status).toBe('vault_required');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/corpus/import');
  });

  test.each([
    ['stored', 'in_corpus'],
    ['consent_required', 'consent_required'],
    ['tier_refused', 'tier_refused'],
    ['format_unreadable', 'format_unreadable'],
    ['not_text', 'not_text'],
    ['empty_document', 'empty_document'],
    ['document_too_long', 'document_too_long'],
    ['unclassified', 'unclassified'],
    ['vault_required', 'vault_required'],
  ])('renders the corpus %s answer as %s', async (wire, expected) => {
    mockFetch.mockReturnValueOnce(corpusReply(wire as string));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe(expected);
  });

  test('reaches the import route once and no other surface', async () => {
    mockFetch.mockReturnValue(corpusReply('consent_required'));

    await importSeedDocument(document(), 'personal');

    // Asserted as "exactly this one call" rather than as "not the old vault
    // route": that route has since been retired, so naming it would be a guard
    // against a URL nothing could reach either way.
    expect(mockFetch.mock.calls.map((call) => call[0])).toEqual(['http://test/corpus/import']);
  });
});

describe('an account that has a vault', () => {
  test.each([
    ['accepted', 'ingested'],
    ['vault_unavailable', 'vault_unavailable'],
    ['capability_unsupported', 'capability_unsupported'],
    ['degraded', 'degraded'],
    // A 415 refusing the file's type (#3771): its own outcome, never `degraded`.
    ['unsupported_source', 'unsupported_source'],
    // A busy vault kept it to file later (#4006): pending, never `ingested`.
    ['staged', 'staged'],
  ])('renders the vault %s answer as %s', async (wire, expected) => {
    mockFetch.mockReturnValueOnce(vaultReply(wire as string));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe(expected);
  });

  test('reaches the same route as an account without one', async () => {
    // The routing rule is the server's, so the request is identical either way.
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));

    await importSeedDocument(document(), 'personal');

    expect(mockFetch.mock.calls[0][0]).toBe('http://test/corpus/import');
  });
});

describe('what never reaches the network', () => {
  test('an oversize document is refused on device', async () => {
    const status = await importSeedDocument(
      document({ size: MAX_SEED_DOCUMENT_BYTES + 1 }),
      'personal',
    );

    expect(status).toBe('too_large');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a format nothing can read is refused on device', async () => {
    const status = await importSeedDocument(
      document({ name: 'installer.exe', seedable: false }),
      'personal',
    );

    expect(status).toBe('unsupported_format');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a device known to be offline never sends, and says so', async () => {
    // #3239. Only the platform's own connectivity signal may say "offline";
    // with it, the request is never made, so "wasn't sent" is a fact.
    setNetworkOnlineGetter(() => false);

    const status = await importSeedDocument(document(), 'personal');

    expect(status).toBe('offline');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('a device known to be offline never opens the file either (#3868)', async () => {
    setNetworkOnlineGetter(() => false);

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toEqual({
      status: 'offline',
      answered: false,
      retryAfterSeconds: null,
      sent: false,
      passRunning: false,
      connection: 'offline',
    });
    expect(mocked.__fileBase64).not.toHaveBeenCalled();
  });

  test('a device with no connectivity signal still sends', async () => {
    // "We don't know" is not "offline": with no signal registered the request
    // goes, rather than being refused on a guess.
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('ingested');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('a file that will not open is refused on device', async () => {
    mocked.__fileBase64.mockRejectedValue(new Error('gone'));

    const status = await importSeedDocument(document(), 'personal');

    expect(status).toBe('unreadable');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('a request that produced no outcome', () => {
  // #3239. A request that left the device and then lost its answer may already
  // be stored: these settle as `unconfirmed`, never as a failure that claims
  // nothing was kept.
  test('a server error settles as unconfirmed rather than throwing at the run', async () => {
    mockFetch.mockReturnValue(accepted(500, { detail: 'boom' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('a timeout settles as unconfirmed', async () => {
    // The client's own clock aborting the fetch, which it reports as a timeout.
    mockFetch.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('a dropped connection settles as unconfirmed', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('a 2xx the client cannot read settles as unconfirmed', async () => {
    mockFetch.mockReturnValue(accepted(202, { destination: 'somewhere-new' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('keeps the managed size refusal actionable rather than retryable', async () => {
    mockFetch.mockReturnValue(accepted(413, { detail: 'managed_document_too_large' }));
    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('managed_too_large');
  });

  test('keeps the size verdict when the server is the one who caught it', async () => {
    mockFetch.mockReturnValue(accepted(413, { detail: 'document_too_large' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('too_large');
  });

  test.each([
    [422, 'invalid_document'],
    [401, 'not_authenticated'],
  ])('a definite %s refusal settles as failed', async (status, detail) => {
    // The upload is a single, unretried POST, so a 4xx is the answer to the only
    // attempt there was: the server turned it away and kept nothing.
    mockFetch.mockReturnValue(accepted(status as number, { detail }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('failed');
  });

  test('a rate-limit refusal settles as rate_limited, never as a failure of the document', async () => {
    // #3556: a 429 is the server asking for a pause, not turning the document
    // away. Nothing was kept, and the same document can go again in a moment.
    mockFetch.mockReturnValue(accepted(429, { detail: 'rate_limit_exceeded' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('rate_limited');
  });

  test('a request timeout answer is not treated as a definite refusal', async () => {
    mockFetch.mockReturnValue(accepted(408, { detail: 'request_timeout' }));

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('settles as unconfirmed when the answer names a destination but no outcome', async () => {
    // A 202 means the server took the request; a body that cannot say what
    // happened to it cannot honestly be rendered as "nothing was stored".
    mockFetch.mockReturnValue(
      accepted(202, {
        destination: 'corpus',
        stored: false,
        corpus_status: null,
        tags: [],
        message: 'something honest',
      }),
    );

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('settles as unconfirmed when a vault answer carries no vault status', async () => {
    mockFetch.mockReturnValue(
      accepted(202, {
        destination: 'vault',
        stored: false,
        vault_status: null,
        tags: [],
        message: 'something honest',
      }),
    );

    await expect(importSeedDocument(document(), 'personal')).resolves.toBe('unconfirmed');
  });

  test('never writes the document bytes anywhere but the request body', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockFetch.mockReturnValueOnce(corpusReply('stored', 3));

    await importSeedDocument(document(), 'personal');

    const emitted = [warn, error, log].flatMap((spy) => spy.mock.calls.flat());
    expect(JSON.stringify(emitted)).not.toContain(SENTINEL_BASE64);
    expect(corpus.importDocument).toBeDefined();
    warn.mockRestore();
    error.mockRestore();
    log.mockRestore();
  });
});

describe('what an attempt says about the connection (#3868)', () => {
  function refused(status: number, detail = 'x') {
    return accepted(status, { detail });
  }

  test('a dropped connection is the connection going unanswered', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'unconfirmed',
      connection: 'unreachable',
    });
  });

  test('a gateway or server error is too', async () => {
    mockFetch.mockReturnValue(refused(502));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'unconfirmed',
      connection: 'unreachable',
    });
  });

  test('a refused credential is the session ending, not the document failing', async () => {
    mockFetch.mockReturnValue(refused(401, 'session_expired'));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'failed',
      connection: 'session',
    });
  });

  test('a refusal of the document says nothing about the connection', async () => {
    mockFetch.mockReturnValue(refused(422, 'invalid_document'));

    const attempt = await attemptSeedDocument(document(), 'personal');

    expect(attempt.status).toBe('failed');
    expect(attempt.connection).toBeUndefined();
  });

  test('an answer that came back unreadable is the server answering', async () => {
    mockFetch.mockReturnValue(accepted(202, { destination: 'nowhere' }));

    const attempt = await attemptSeedDocument(document(), 'personal');

    expect(attempt.status).toBe('unconfirmed');
    expect(attempt.connection).toBeUndefined();
  });
});

describe('one attempt, as the run sees it', () => {
  function rateLimited(retryAfter: string | null) {
    return Promise.resolve({
      ok: false,
      status: 429,
      headers: new Headers(retryAfter === null ? {} : { 'Retry-After': retryAfter }),
      json: () => Promise.resolve({ detail: 'rate_limit_exceeded' }),
    });
  }

  test("hands the run a 429's wait, so it can wait out exactly that long", async () => {
    mockFetch.mockReturnValue(rateLimited('12'));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toEqual({
      status: 'rate_limited',
      answered: false,
      retryAfterSeconds: 12,
      sent: true,
      passRunning: false,
    });
  });

  test('names no wait when the 429 named none', async () => {
    mockFetch.mockReturnValue(rateLimited(null));

    const attempt = await attemptSeedDocument(document(), 'personal');

    expect(attempt.retryAfterSeconds).toBeNull();
  });

  test('counts an answered upload toward the pace, whatever the answer said', async () => {
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));
    mockFetch.mockReturnValueOnce(accepted(422, { detail: 'invalid_document' }));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toEqual({
      status: 'ingested',
      answered: true,
      retryAfterSeconds: null,
      sent: true,
      passRunning: false,
    });
    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'failed',
      answered: true,
    });
  });

  test('counts a request whose answer was lost, since the server may have counted it', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'unconfirmed',
      answered: true,
    });
  });

  test('a document already skipped keeps its reason and is never opened (#3798)', async () => {
    // Even one that still carried a handle: the skip is decided before the read.
    await expect(
      attemptSeedDocument(
        document({ name: '141234.my-post.opens.csv', skipped: 'subscriber_data' }),
        'personal',
      ),
    ).resolves.toEqual({
      status: 'subscriber_data',
      answered: false,
      retryAfterSeconds: null,
      sent: false,
      passRunning: false,
    });
    expect(mocked.__fileBase64).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('counts nothing for a document refused on device', async () => {
    await expect(
      attemptSeedDocument(document({ name: 'x.exe', seedable: false }), 'personal'),
    ).resolves.toEqual({
      status: 'unsupported_format',
      answered: false,
      retryAfterSeconds: null,
      sent: false,
      passRunning: false,
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('an unresponsive vault (#3852)', () => {
  function reply(body: Record<string, unknown>) {
    return accepted(202, {
      destination: 'vault',
      stored: false,
      vault_ref: null,
      tags: [],
      corpus_status: null,
      fragment_id: null,
      message: 'slow',
      ...body,
    });
  }

  test('hands the run its wait, and counts toward the pace: the request reached the limiter', async () => {
    mockFetch.mockReturnValue(
      reply({ vault_status: 'vault_unresponsive', retry_after_seconds: 15 }),
    );

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toEqual({
      status: 'vault_unresponsive',
      answered: true,
      retryAfterSeconds: 15,
      sent: true,
      passRunning: false,
    });
  });

  test('carries the word that a pass is going over the vault (#3855)', async () => {
    mockFetch.mockReturnValue(
      reply({ stored: true, vault_status: 'accepted', vault_pass_running: true }),
    );

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toMatchObject({
      status: 'ingested',
      passRunning: true,
    });
  });
});

describe('a busy vault (#3770)', () => {
  function busyReply(retryAfterSeconds: number | null) {
    return accepted(202, {
      destination: 'vault',
      stored: false,
      vault_status: 'vault_busy',
      vault_ref: null,
      tags: [],
      corpus_status: null,
      fragment_id: null,
      retry_after_seconds: retryAfterSeconds,
      message: 'busy',
    });
  }

  test('hands the run the wait the vault named, and is not charged to the pace', async () => {
    mockFetch.mockReturnValue(busyReply(7));

    await expect(attemptSeedDocument(document(), 'personal')).resolves.toEqual({
      status: 'vault_busy',
      answered: false,
      retryAfterSeconds: 7,
      sent: true,
      passRunning: false,
    });
  });

  test('names no wait when the answer named none', async () => {
    mockFetch.mockReturnValue(busyReply(null));

    const attempt = await attemptSeedDocument(document(), 'personal');

    expect(attempt).toEqual({
      status: 'vault_busy',
      answered: false,
      retryAfterSeconds: null,
      sent: true,
      passRunning: false,
    });
  });

  test('sends the run id with the document, and none when there is no run', async () => {
    mockFetch.mockImplementation(() => vaultReply('accepted'));

    await attemptSeedDocument(document(), 'personal', 'run0123456789abcdef');
    await attemptSeedDocument(document(), 'personal');

    const bodies = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies[0].upload_run).toBe('run0123456789abcdef');
    expect(bodies[1]).not.toHaveProperty('upload_run');
  });
});

describe('a name already taken by a different document (#3992)', () => {
  /** The vault's answer to a loose file whose name holds a different document. */
  function conflictReply(storedAs: string | null = null, vaultStatus = 'name_conflict') {
    return accepted(202, {
      destination: 'vault',
      stored: vaultStatus === 'accepted',
      vault_status: vaultStatus,
      vault_ref: null,
      tags: [],
      corpus_status: null,
      fragment_id: null,
      stored_as: storedAs,
      message: 'something honest',
    });
  }

  test('a loose file is sent asking, and a taken name settles as waiting on an answer', async () => {
    mockFetch.mockReturnValueOnce(conflictReply());

    const attempt = await attemptSeedDocument(document({ name: 'notes.md' }), 'personal');

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).on_conflict).toBe('ask');
    expect(attempt.status).toBe('name_conflict');
    expect(attempt.storedAs).toBeUndefined();
  });

  test('a folder file is sent without the question, exactly as before', async () => {
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));

    await attemptSeedDocument(
      document({ name: 'Index.md', source: { namespace: 'My Vault', relativePath: 'Index.md' } }),
      'personal',
    );

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty('on_conflict');
  });

  test.each(['replace', 'keep_both'] as const)(
    "an answered loose file is sent with the writer's %s",
    async (answer) => {
      mockFetch.mockReturnValueOnce(vaultReply('accepted'));

      await attemptSeedDocument(
        document({ name: 'notes.md' }),
        'personal',
        undefined,
        undefined,
        answer,
      );

      expect(JSON.parse(mockFetch.mock.calls[0][1].body).on_conflict).toBe(answer);
    },
  );

  test('an answer never reaches a folder file', async () => {
    mockFetch.mockReturnValueOnce(vaultReply('accepted'));

    await attemptSeedDocument(
      document({ name: 'Index.md', source: { namespace: 'My Vault', relativePath: 'Index.md' } }),
      'personal',
      undefined,
      undefined,
      'keep_both',
    );

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty('on_conflict');
  });

  test('a document kept beside the first carries the name it landed under', async () => {
    mockFetch.mockReturnValueOnce(conflictReply('notes (2).md', 'accepted'));

    const attempt = await attemptSeedDocument(
      document({ name: 'notes.md' }),
      'personal',
      undefined,
      undefined,
      'keep_both',
    );

    expect(attempt).toMatchObject({ status: 'ingested', storedAs: 'notes (2).md' });
  });
});
