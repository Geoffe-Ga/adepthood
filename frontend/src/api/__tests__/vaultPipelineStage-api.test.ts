/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { ApiError, ApiValidationError, vault } from '../index';
import { VAULT_PIPELINE_STAGES } from '../schemas';

/**
 * The client half of one stage row's "Retry" / "Complete" on the Corpus
 * dashboard: ``POST /vault/pipeline/stages/{stage}/run``.
 *
 * Worth a test rather than a type: the stage travels in the path and nowhere
 * else, the press is never sent twice by the client, both accepted states are
 * read, and a refusal arrives as its status and closed ``detail`` for the
 * screen to word.
 */

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const HTTP_ACCEPTED = 202;
const HTTP_CONFLICT = 409;

function jsonResponse(data: unknown, status = HTTP_ACCEPTED) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(data),
  });
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('vault.runPipelineStage', () => {
  test.each(VAULT_PIPELINE_STAGES)(
    'POSTs the stage %s in the path, with no body',
    async (stage) => {
      mockFetch.mockReturnValueOnce(jsonResponse({ stage, state: 'started' }));

      const result = await vault.runPipelineStage(stage, 'tok');

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe(`http://test/vault/pipeline/stages/${stage}/run`);
      expect(init.method).toBe('POST');
      expect(init.body).toBeUndefined();
      expect(result).toEqual({ stage, state: 'started' });
    },
  );

  test('reads a stage that was already going as an answer, not an error', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ stage: 'eddies', state: 'already_running' }));

    await expect(vault.runPipelineStage('eddies', 'tok')).resolves.toEqual({
      stage: 'eddies',
      state: 'already_running',
    });
  });

  test('a refusal carries its status and closed detail, and is sent once', async () => {
    mockFetch.mockReturnValue(jsonResponse({ detail: 'stage_waiting_on_earlier' }, HTTP_CONFLICT));

    const err = await vault.runPipelineStage('threads', 'tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(HTTP_CONFLICT);
    expect((err as ApiError).detail).toBe('stage_waiting_on_earlier');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('raises ApiValidationError on a state it does not know', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ stage: 'eddies', state: 'pondering' }));

    const err = await vault.runPipelineStage('eddies', 'tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiValidationError);
  });
});
