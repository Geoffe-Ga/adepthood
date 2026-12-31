/* global describe, test, expect, beforeEach, jest */
import { ApiError, ApiValidationError, vault } from '../index';
import type { VaultPraxisDetail, VaultPraxisList } from '../index';

/**
 * The client half of Your Corpus's Praxis pages (#3908): both reads are
 * validated at the edge, so a praxis type, cadence or derivation the client
 * has no words for is a validation error rather than a row presented as
 * something it is not.
 */

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(data),
  });
}

const PAGE: VaultPraxisList['pages'][number] = {
  praxis_id: 'praxis-frag-abc',
  cadence: 'Daily',
  praxis_type: 'habit',
  status: 'proposed',
  title: 'A ten-minute morning sit',
  excerpt: 'Ten minutes.',
  sources: [{ title: 'Morning sit', journal_entry_id: 42 }],
  derivation: { potential: 'model', cadence: 'keyword' },
};

const LISTING: VaultPraxisList = {
  vault_status: 'ok',
  vault_unreachable: false,
  vault_waking: false,
  vault_answered: true,
  pages: [PAGE],
  keyword_derived: 1,
};

const DETAIL: VaultPraxisDetail = { page: PAGE, markdown: '# A sit' };

beforeEach(() => {
  mockFetch.mockReset();
});

describe('vault.praxis', () => {
  test('GETs /vault/praxis and returns the listing', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(LISTING));

    await expect(vault.praxis({ token: 'tok' })).resolves.toEqual(LISTING);
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/vault/praxis');
  });

  test.each([
    { praxis_type: 'ritual' },
    { cadence: 'Weekly' },
    { derivation: { potential: 'rules', cadence: 'model' } },
  ])('refuses a page outside the published vocabulary: %j', async (drift) => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...LISTING, pages: [{ ...PAGE, ...drift }] }));

    await expect(vault.praxis({ token: 'tok' })).rejects.toBeInstanceOf(ApiValidationError);
  });
});

describe('vault.praxisPage', () => {
  test('GETs one page by its id, encoded as one path segment', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(DETAIL));

    await expect(vault.praxisPage('praxis a:b', 'tok')).resolves.toEqual(DETAIL);
    expect(mockFetch.mock.calls[0][0]).toBe('http://test/vault/praxis/praxis%20a%3Ab');
  });

  test('a page the Corpus will not serve is a 404 with its token', async () => {
    mockFetch.mockReturnValue(jsonResponse({ detail: 'praxis_not_available' }, 404));

    const failure = await vault
      .praxisPage('praxis-frag-abc', 'tok')
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(404);
    expect((failure as ApiError).detail).toBe('praxis_not_available');
  });
});
