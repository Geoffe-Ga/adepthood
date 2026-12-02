/* global describe, test, expect, beforeEach, jest */
/**
 * The owner's key on an upload run (#3815): the run's documents never carry it,
 * and only the run's one press -- or a classification row's Retry -- does,
 * and only after the owner said yes for that press.
 */
import {
  LLM_API_KEY_HEADER,
  corpus,
  resetLlmApiKey,
  setLlmApiKeyGetter,
  uploadKeyVendor,
  vault,
} from '../index';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const KEY = 'sk-ant-api03-uploadrun3815'; // pragma: allowlist secret
const VENDORS_PATH = '/user/vault-key-vendors';
const COMPLETE_PATH = '/corpus/import/complete';
const STAGE_PATH = '/vault/pipeline/stages/classify/run';
const RUN = 'a1'.repeat(16);

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

const IMPORTED = { destination: 'vault', stored: true, tags: [], message: 'Stored.' };
const COMPLETION = {
  run: {
    batch_id: RUN,
    state: 'running',
    stop_reason: null,
    landed: 2,
    pass_settled: null,
    started_at: '2026-11-30T00:00:00Z',
    finished_at: null,
  },
};
const STAGE_RUN = { stage: 'classify', state: 'started' };

/** Answer each path as the server would, with ``vendors`` as the vault's answer. */
function serve(vendors: unknown): void {
  mockFetch.mockImplementation((url: string) => {
    if (url.endsWith(VENDORS_PATH)) {
      return vendors === null ? jsonResponse({ detail: 'no' }, 503) : jsonResponse(vendors);
    }
    if (url.endsWith(COMPLETE_PATH)) return jsonResponse(COMPLETION, 202);
    if (url.endsWith(STAGE_PATH)) return jsonResponse(STAGE_RUN, 202);
    return jsonResponse(IMPORTED, 202);
  });
}

function headersTo(path: string): Record<string, string> {
  const call = (mockFetch.mock.calls as [string, { headers?: Record<string, string> }][])
    .filter(([url]) => url.endsWith(path))
    .at(-1);
  if (call === undefined) throw new Error(`no request was sent to ${path}`);
  return call[1].headers ?? {};
}

beforeEach(() => {
  mockFetch.mockReset();
  resetLlmApiKey();
  setLlmApiKeyGetter(() => KEY);
});

describe("an upload run's key (#3815)", () => {
  test("a run's document never carries the key, even to a vault that would spend it", async () => {
    serve({ vendors: ['anthropic'] });

    await corpus.importDocument({
      filename: 'a.md',
      contentBase64: 'YQ==',
      classification: 'personal',
      runId: RUN,
    });

    expect(headersTo('/corpus/import')[LLM_API_KEY_HEADER]).toBeUndefined();
  });

  test('the press carries the key only when the owner said yes', async () => {
    serve({ vendors: ['anthropic'] });

    await corpus.completeImport({ batchId: RUN, landed: 2, useKey: false });
    expect(headersTo(COMPLETE_PATH)[LLM_API_KEY_HEADER]).toBeUndefined();

    await corpus.completeImport({ batchId: RUN, landed: 2, useKey: true });
    expect(headersTo(COMPLETE_PATH)[LLM_API_KEY_HEADER]).toBe(KEY);
  });

  test('a yes sends nothing to a vault that no longer spends that vendor', async () => {
    serve({ vendors: ['openai'] });

    await corpus.completeImport({ batchId: RUN, landed: 2, useKey: true });

    expect(headersTo(COMPLETE_PATH)[LLM_API_KEY_HEADER]).toBeUndefined();
  });

  test('a yes sends nothing once the key is gone', async () => {
    serve({ vendors: ['anthropic'] });
    setLlmApiKeyGetter(() => null);

    await corpus.completeImport({ batchId: RUN, landed: 2, useKey: true });

    expect(headersTo(COMPLETE_PATH)[LLM_API_KEY_HEADER]).toBeUndefined();
  });

  test("a classification row's Retry carries the key only after a yes", async () => {
    serve({ vendors: ['anthropic'] });

    await vault.runPipelineStage('classify');
    expect(headersTo(STAGE_PATH)[LLM_API_KEY_HEADER]).toBeUndefined();

    await vault.runPipelineStage('classify', undefined, { useKey: true });
    expect(headersTo(STAGE_PATH)[LLM_API_KEY_HEADER]).toBe(KEY);
  });
});

describe('uploadKeyVendor', () => {
  test("names the saved key's vendor when the vault spends it", async () => {
    serve({ vendors: ['anthropic'] });
    await expect(uploadKeyVendor()).resolves.toBe('anthropic');
  });

  test('is null when the vault does not spend that vendor', async () => {
    serve({ vendors: [] });
    await expect(uploadKeyVendor()).resolves.toBeNull();
  });

  test('is null when the vendor read fails', async () => {
    serve(null);
    await expect(uploadKeyVendor()).resolves.toBeNull();
  });

  test('is null with no saved key, and asks nothing', async () => {
    serve({ vendors: ['anthropic'] });
    setLlmApiKeyGetter(() => null);
    await expect(uploadKeyVendor()).resolves.toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
