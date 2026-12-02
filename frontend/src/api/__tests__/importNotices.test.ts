/* global describe, test, expect, beforeEach, jest */
/**
 * The notice a finished upload run leaves (#3878): read from
 * ``GET /corpus/import/notices`` and set aside with
 * ``POST /corpus/import/notices/dismiss``.
 */
import { corpus } from '../index';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const RUN = 'a1'.repeat(16);
const NOTICE = {
  batch_id: RUN,
  outcome: 'done',
  landed: 40,
  sent_at: '2026-11-30T22:10:00+00:00',
  finished_at: '2026-12-01T04:40:00+00:00',
};

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('corpus.importNotices', () => {
  test('reads the waiting notices', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ notices: [NOTICE] }));

    const notices = await corpus.importNotices('tok');

    expect(notices).toEqual([NOTICE]);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://test/corpus/import/notices');
    expect(init.method ?? 'GET').toBe('GET');
  });

  test('refuses a notice whose outcome is not in the closed vocabulary', async () => {
    mockFetch.mockReturnValue(jsonResponse({ notices: [{ ...NOTICE, outcome: 'exploded' }] }));

    await expect(corpus.importNotices('tok')).rejects.toThrow();
  });
});

describe('corpus.dismissImportNotices', () => {
  test('posts the instant up to which the shown notices are set aside', async () => {
    mockFetch.mockReturnValueOnce(
      Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve(null) }),
    );

    await corpus.dismissImportNotices(NOTICE.finished_at, 'tok');

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://test/corpus/import/notices/dismiss');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ through: NOTICE.finished_at });
  });
});
