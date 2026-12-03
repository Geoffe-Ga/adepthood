/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import {
  ApiError,
  ApiTimeoutError,
  FETCH_TIMEOUT_MS,
  LLM_API_KEY_HEADER,
  PROVIDER_REFLECTION_DEADLINE_MS,
  REFLECTION_SERVER_MARGIN_MS,
  REFLECTION_TIMEOUT_MS,
  VAULT_REFLECTION_DEADLINE_MS,
  botmasonUsage,
  journal,
  resonance,
  setLlmApiKeyGetter,
} from '../index';
import type { Marginalia, ResonanceResponse } from '../index';
import { botmasonUsageSchema } from '../schemas';

import { loadCostState, unknownCostState } from '@/features/Journal/resonanceCost';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

function marginalia(overrides: Partial<Marginalia> = {}): Marginalia {
  return {
    id: 1,
    journal_entry_id: 7,
    kind: 'theme',
    anchor_start: 0,
    anchor_end: 5,
    anchor_text: 'I walk',
    note: 'A beginning.',
    essay: null,
    essay_generated_at: null,
    status: 'active',
    created_at: '2026-06-01T00:00:00Z',
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function resonancePayload(): ResonanceResponse {
  return {
    marginalia: [marginalia()],
    suggestions: [],
    remaining_messages: 49,
    remaining_balance: 0,
    monthly_reset_date: '2026-07-01T00:00:00Z',
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  setLlmApiKeyGetter(null);
});

describe('BotMason pricing inputs', () => {
  test('reads and validates the deployment-served usage policy', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        resonance_route: 'vault_bound',
        monthly_messages_used: 3,
        monthly_messages_remaining: 4,
        monthly_cap: 7,
        monthly_reset_date: '2026-07-01T00:00:00Z',
        offering_balance: 2,
      }),
    );

    const result = await botmasonUsage.get('tok');

    expect(mockFetch.mock.calls[0][0]).toBe('http://test/user/usage');
    expect(result.monthly_cap).toBe(7);
    expect(result.monthly_messages_remaining).toBe(4);
  });
});

describe('server-reported resonance route (#3262)', () => {
  const usage = {
    monthly_messages_used: 0,
    monthly_messages_remaining: 20,
    monthly_cap: 20,
    monthly_reset_date: '2026-11-01T00:00:00Z',
    offering_balance: 0,
  };
  test.each([false, true])('preserves the explicit demo boolean %s', async (available) => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        ...usage,
        resonance_route: 'app_provider',
        resonance_demo_available: available,
      }),
    );
    expect((await botmasonUsage.get('tok')).resonance_demo_available).toBe(available);
  });
  test.each(['true', 1, null])('rejects a nonboolean demo capability %s', (available) => {
    expect(
      botmasonUsageSchema.safeParse({
        ...usage,
        resonance_route: 'app_provider',
        resonance_demo_available: available,
      }).success,
    ).toBe(false);
  });
  test('keeps a legacy app-provider response without the capability key-required', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...usage, resonance_route: 'app_provider' }));
    const result = await loadCostState(false, 'reading', 'tok');
    expect(result.canContinue).toBe(false);
    expect(result.keyNeeded).toBe(true);
  });
  test.each([undefined, 'future_route'])(
    'an explicit demo capability cannot admit the invalid route %s',
    async (route) => {
      mockFetch.mockReturnValueOnce(
        jsonResponse({ ...usage, resonance_route: route, resonance_demo_available: true }),
      );
      expect(await loadCostState(false, 'reading', 'tok')).toEqual(unknownCostState());
    },
  );
  test.each(['vault_bound', 'app_provider'] as const)(
    'preserves %s through the usage client',
    async (route) => {
      mockFetch.mockReturnValueOnce(jsonResponse({ ...usage, resonance_route: route }));
      const result = await botmasonUsage.get('tok');
      expect(result.resonance_route).toBe(route);
      expect(mockFetch.mock.calls[0][0]).toBe('http://test/user/usage');
    },
  );
  test('rejects a usage response missing the required route', async () => {
    expect(botmasonUsageSchema.safeParse(usage).success).toBe(false);
    mockFetch.mockReturnValueOnce(jsonResponse(usage));
    await expect(botmasonUsage.get('tok')).rejects.toThrow();
  });
  test.each([false, true])(
    'blocks a missing route through the real usage client and cost reader, own key=%s',
    async (hasKey) => {
      mockFetch.mockReturnValueOnce(jsonResponse(usage));
      const result = await loadCostState(hasKey, 'reading', 'tok');
      expect(result).toEqual(unknownCostState());
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('http://test/user/usage');
    },
  );
  test.each([false, true])(
    'blocks an unsupported route through the real usage client and cost reader, own key=%s',
    async (hasKey) => {
      mockFetch.mockReturnValueOnce(jsonResponse({ ...usage, resonance_route: 'future_route' }));
      const result = await loadCostState(hasKey, 'reading', 'tok');
      expect(result).toEqual(unknownCostState());
      expect(mockFetch).toHaveBeenCalledTimes(1);
    },
  );
  test.each(['shared_provider', 'vault_available', null, true])(
    'rejects unsupported route %s',
    (route) => {
      expect(botmasonUsageSchema.safeParse({ ...usage, resonance_route: route }).success).toBe(
        false,
      );
    },
  );
});

describe('journal.update', () => {
  test('PATCHes the entry and serializes only the provided fields', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ id: 7, message: 'edited', sender: 'user' }));
    await journal.update(7, { title: 'New title' }, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/7');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ title: 'New title' });
  });

  test('omits undefined fields from the body', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ id: 7, message: 'edited', sender: 'user' }));
    await journal.update(7, { message: 'edited', title: undefined }, 'tok');

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toEqual({ message: 'edited' });
    expect('title' in body).toBe(false);
  });
});

describe('resonance.generate', () => {
  test('POSTs the resonance endpoint and parses the response', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(resonancePayload(), 200));
    const result = await resonance.generate(7, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/7/resonance');
    expect(init.method).toBe('POST');
    expect(result.remaining_messages).toBe(49);
    expect(result.marginalia[0]!.kind).toBe('theme');
  });

  test('sends the BYOK header only when an api key is supplied', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(resonancePayload(), 200));
    await resonance.generate(7, 'tok', 'sk-byok');
    expect(mockFetch.mock.calls[0][1].headers[LLM_API_KEY_HEADER]).toBe('sk-byok');

    mockFetch.mockReturnValueOnce(jsonResponse(resonancePayload(), 200));
    await resonance.generate(7, 'tok');
    expect(mockFetch.mock.calls[1][1].headers[LLM_API_KEY_HEADER]).toBeUndefined();
  });

  test('an explicit no-key payer snapshot cannot be replaced by a later global key', async () => {
    setLlmApiKeyGetter(() => 'sk-key-that-loaded-after-disclosure');
    mockFetch.mockReturnValueOnce(jsonResponse(resonancePayload(), 200));

    await resonance.generate(7, 'tok', null);

    expect(mockFetch.mock.calls[0][1].headers[LLM_API_KEY_HEADER]).toBeUndefined();
  });

  test('names the payer route the writer was shown, so a changed route is refused (#3385)', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(resonancePayload(), 200));

    await resonance.generate(7, 'tok', 'sk-byok', 'app_provider');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/7/resonance?disclosed_route=app_provider');
    expect(init.headers[LLM_API_KEY_HEADER]).toBe('sk-byok');
  });

  test('surfaces a changed route as the unconfirmed-payment ApiError (#3385)', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'resonance_payment_unconfirmed' }, 409));
    await expect(resonance.generate(7, 'tok', null, 'vault_bound')).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      detail: 'resonance_payment_unconfirmed',
    });
  });

  test('surfaces a 402 as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'insufficient_offerings' }, 402));
    await expect(resonance.generate(7, 'tok')).rejects.toMatchObject({
      name: 'ApiError',
      status: 402,
      detail: 'insufficient_offerings',
    });
  });
});

describe('resonance.freeExits', () => {
  test('asks the same route for its free exits only, with no key a later load could add', async () => {
    setLlmApiKeyGetter(() => 'sk-saved-key-the-vault-never-uses');
    mockFetch.mockReturnValueOnce(
      jsonResponse(
        {
          ...resonancePayload(),
          marginalia: [],
          private: true,
          private_message: 'This entry stays private.',
        },
        200,
      ),
    );

    const result = await resonance.freeExits(7, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/7/resonance?free_only=true');
    expect(init.method).toBe('POST');
    expect(init.headers[LLM_API_KEY_HEADER]).toBeUndefined();
    expect(result.private).toBe(true);
  });

  test('surfaces the unconfirmed-payment refusal as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'resonance_payment_unconfirmed' }, 409));
    await expect(resonance.freeExits(7, 'tok')).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      detail: 'resonance_payment_unconfirmed',
    });
  });
});

describe('resonance.list', () => {
  test('GETs the marginalia list and parses items', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ items: [marginalia(), marginalia({ id: 2 })] }));
    const result = await resonance.list(7, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/7/marginalia');
    expect(init.method ?? 'GET').toBe('GET');
    expect(result.items).toHaveLength(2);
  });

  test('surfaces a 404 as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'journal_entry_not_found' }, 404));
    const err = await resonance.list(7, 'tok').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
  });
});

/** The balances every essay answer carries (#623), beside the note itself. */
const ESSAY_BALANCES = {
  remaining_messages: 19,
  remaining_balance: 2,
  monthly_reset_date: '2026-10-01T00:00:00Z',
};

describe('resonance.essay', () => {
  test('POSTs the essay endpoint and parses the note with its balances', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...marginalia({ essay: 'A warm letter.' }), ...ESSAY_BALANCES }),
    );
    const result = await resonance.essay(1, { token: 'tok' });

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/journal/marginalia/1/essay');
    expect(init.method).toBe('POST');
    expect(result.essay).toBe('A warm letter.');
    expect(result.remaining_messages).toBe(19);
    expect(result.remaining_balance).toBe(2);
    expect(result.monthly_reset_date).toBe('2026-10-01T00:00:00Z');
  });

  test("carries a vault care escalation's reviewed care surface through validation (#3380)", async () => {
    const care = {
      title: "You're not alone in this",
      message: 'Reaching out to a person is a sign of strength.',
      resources: [
        {
          kind: 'hotline',
          name: '988 Suicide & Crisis Lifeline',
          contact: 'Call or text 988',
          what_it_is: 'Free, confidential support, 24/7.',
        },
      ],
    };
    mockFetch.mockReturnValueOnce(jsonResponse({ ...marginalia(), ...ESSAY_BALANCES, care }));

    const result = await resonance.essay(1, { priceAcknowledged: true });

    expect(result.essay).toBeNull();
    expect(result.care).toEqual(care);
  });

  test('reads an answer with no care field as no care surface', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...marginalia({ essay: 'A warm letter.' }), ...ESSAY_BALANCES }),
    );

    const result = await resonance.essay(1, { priceAcknowledged: true });

    expect(result.care ?? null).toBeNull();
  });

  test('refuses a care surface that is not the published shape', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...marginalia(), ...ESSAY_BALANCES, care: { title: '', resources: [] } }),
    );

    await expect(resonance.essay(1, { priceAcknowledged: true })).rejects.toThrow();
  });

  test('sends the price acknowledgement only when the caller gives it', async () => {
    mockFetch
      .mockReturnValueOnce(jsonResponse({ ...marginalia(), ...ESSAY_BALANCES }))
      .mockReturnValueOnce(jsonResponse({ ...marginalia(), ...ESSAY_BALANCES }));

    await resonance.essay(1, { priceAcknowledged: true });
    await resonance.essay(1);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ price_acknowledged: true });
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({ price_acknowledged: false });
  });

  test('sends the disclosed payer route beside the acknowledgement when given (#3385)', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...marginalia(), ...ESSAY_BALANCES }));

    await resonance.essay(1, { priceAcknowledged: true, disclosedRoute: 'vault_bound' });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      price_acknowledged: true,
      disclosed_route: 'vault_bound',
    });
  });

  test('rejects an answer without balances instead of pretending it is free', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(marginalia({ essay: 'A warm letter.' })));
    await expect(resonance.essay(1, { priceAcknowledged: true })).rejects.toThrow();
  });

  test('surfaces a 404 (marginalia not found) as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'marginalia_not_found' }, 404));
    await expect(resonance.essay(999, { token: 'tok' })).rejects.toMatchObject({
      status: 404,
      detail: 'marginalia_not_found',
    });
  });
});

/**
 * #3871: a reflection or a letter waits past the server's whole vault deadline.
 *
 * The server gives the vault 30 s for either call and does its own work around
 * it, so a client that also stopped at 30 s said "took too long" for a reading
 * the server could still deliver. These pin the client's wait above the mirror
 * of that deadline; a backend test pins the mirror to the server's constant.
 */
describe('reflection and letter timeout (#3871)', () => {
  /** A fetch that never answers and rejects only when its signal aborts. */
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

  beforeEach(() => {
    jest.useFakeTimers();
    hangUntilAborted();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('the wait is the longer server deadline plus a named margin for the server around it', () => {
    expect(REFLECTION_SERVER_MARGIN_MS).toBeGreaterThan(0);
    expect(REFLECTION_TIMEOUT_MS).toBe(
      Math.max(VAULT_REFLECTION_DEADLINE_MS, PROVIDER_REFLECTION_DEADLINE_MS) +
        REFLECTION_SERVER_MARGIN_MS,
    );
    expect(REFLECTION_TIMEOUT_MS).toBeGreaterThan(FETCH_TIMEOUT_MS);
  });

  test('without a vault the wait outlasts the whole provider budget too (#3916)', () => {
    expect(REFLECTION_TIMEOUT_MS).toBeGreaterThan(PROVIDER_REFLECTION_DEADLINE_MS);
    expect(REFLECTION_TIMEOUT_MS).toBeGreaterThan(VAULT_REFLECTION_DEADLINE_MS);
  });

  test.each([
    ['a reflection', () => resonance.generate(7, 'tok')],
    ['a letter', () => resonance.essay(1, { priceAcknowledged: true, token: 'tok' })],
  ])('%s is still waiting once the vault deadline has passed', async (_name, call) => {
    const pending = call();
    pending.catch(() => undefined);

    expect(await settledAfter(pending, VAULT_REFLECTION_DEADLINE_MS + 1)).toBe(false);
    await expect(
      (async () => {
        await jest.advanceTimersByTimeAsync(REFLECTION_SERVER_MARGIN_MS);
        return pending;
      })(),
    ).rejects.toBeInstanceOf(ApiTimeoutError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
