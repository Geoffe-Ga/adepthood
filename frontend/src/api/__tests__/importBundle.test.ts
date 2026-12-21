/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { corpus, DocumentUploadError } from '../index';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

/** Distinctive fixture so a leak into a log or an error message is unmistakable. */
const SENTINEL_BASE64 = 'WlpaWl9TRU5USU5FTF9CVU5ETEVfWlpaWg==';

const ANSWERED = {
  destination: 'vault',
  vault_status: 'accepted',
  corpus_status: null,
  retry_after_seconds: null,
  vault_pass_running: false,
  message: 'Your Corpus answered for every file in this bundle.',
  members: [
    { relative_path: 'Work/Index.md', stored: true, vault_status: 'accepted', vault_ref: 'f-1' },
    { relative_path: 'Home/Index.md', stored: false, vault_status: 'deferred', vault_ref: null },
  ],
};

function jsonResponse(data: unknown, status = 202) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

function sendBundle() {
  return corpus.importBundle(
    {
      contentBase64: SENTINEL_BASE64,
      classification: 'personal',
      namespace: 'My Vault',
      members: ['Work/Index.md', 'Home/Index.md'],
      runId: 'run-abcdef0123456789',
    },
    'tok',
  );
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('corpus.importBundle (#3993)', () => {
  test('POSTs /corpus/import/bundle with the ZIP, the folder, the run and the members in order', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(ANSWERED));

    const answer = await sendBundle();

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/corpus/import/bundle');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      content_base64: SENTINEL_BASE64,
      classification: 'personal',
      source_namespace: 'My Vault',
      upload_run: 'run-abcdef0123456789',
      members: ['Work/Index.md', 'Home/Index.md'],
    });
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(answer.members.map((member) => member.vault_status)).toEqual(['accepted', 'deferred']);
  });

  test('never asks a folder member about a taken name', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(ANSWERED));

    await sendBundle();

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty('on_conflict');
  });

  test('reads a whole-bundle answer that carries no member rows', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        destination: 'vault',
        vault_status: 'capability_unsupported',
        message: 'not yet',
        members: [],
      }),
    );

    const answer = await sendBundle();

    expect(answer.vault_status).toBe('capability_unsupported');
    expect(answer.members).toEqual([]);
  });

  test('hands the caller signal to the request, so signing out can abort it', async () => {
    const controller = new AbortController();
    mockFetch.mockImplementationOnce(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );

    const sending = corpus
      .importBundle(
        {
          contentBase64: SENTINEL_BASE64,
          classification: 'personal',
          namespace: 'My Vault',
          members: ['a.md'],
          runId: 'run-abcdef0123456789',
          signal: controller.signal,
        },
        'tok',
      )
      .catch((error: unknown) => error);
    controller.abort();

    expect(await sending).toBeInstanceOf(DocumentUploadError);
  });

  test('turns a refusal into a DocumentUploadError that never quotes the bytes', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'invalid' }, 422));

    const error = await sendBundle().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DocumentUploadError);
    expect((error as DocumentUploadError).kind).toBe('invalid_document');
    expect((error as DocumentUploadError).status).toBe(422);
    expect(String((error as Error).message)).not.toContain(SENTINEL_BASE64);
  });

  test('refuses an answer whose member rows are off-schema', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...ANSWERED, members: [{ relative_path: 'a.md', vault_status: 'lost' }] }),
    );

    await expect(sendBundle()).rejects.toBeInstanceOf(DocumentUploadError);
  });
});
