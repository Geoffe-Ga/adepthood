/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { ApiError, ApiValidationError, vault, vaultActivation } from '../index';

/**
 * The client half of the vault-connection wire.
 *
 * Three things here are contracts rather than types. The credential travels on
 * the body of one verb and on nothing else, so a wrapper that widened the body
 * or moved a value into the URL would be sending a secret somewhere the server
 * never promised to keep it out of a log. ``connected: false`` with a null
 * address is the answer for an account that has connected nothing, not a
 * malformed response, so a schema that refused the null would turn "you have no
 * vault yet" into an error screen. And the 422 detail is a four-word vocabulary
 * the screen maps to four different sentences, so a wrapper that flattened it
 * would leave every refusal reading the same.
 */

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const CONNECTION_URL = 'http://test/vault/connection';
const VAULT_URL = 'https://vault.example';
const API_KEY = 'vault-key-do-not-echo'; // pragma: allowlist secret
const HTTP_UNPROCESSABLE = 422;
const ACTIVATION_URL = 'http://test/vault/activation';

const INACTIVE_ACTIVATION = {
  active: false,
  state: 'inactive' as const,
  new_activation_available: true,
  recovery_available: false,
  retryable: false,
  failure_reason: null,
  credential_received: false,
  attested_confidential: null,
  custody_mode: null,
};

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

/** A 204: no body at all, and `json()` would throw if anything called it. */
function noContentResponse() {
  return Promise.resolve({
    ok: true,
    status: 204,
    json: () => Promise.reject(new Error('a 204 carries no JSON body')),
  });
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('vault.connection', () => {
  test('GETs /vault/connection with no body and reports where the vault points', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: true, vault_url: VAULT_URL, mcp_address: null }),
    );

    const state = await vault.connection('tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(CONNECTION_URL);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(state).toEqual({ connected: true, vault_url: VAULT_URL, mcp_address: null });
  });

  test('accepts a null address as the state it is, not a malformed response', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: false, vault_url: null, mcp_address: null }),
    );

    const state = await vault.connection('tok');

    expect(state.connected).toBe(false);
    expect(state.vault_url).toBeNull();
  });

  test('reads a refused writer key, and tolerates a server that does not say (#3595)', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        connected: true,
        vault_url: null,
        mcp_address: null,
        classification_key_rejected: true,
      }),
    );
    expect((await vault.connection('tok')).classification_key_rejected).toBe(true);

    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: true, vault_url: null, mcp_address: null }),
    );
    expect((await vault.connection('tok')).classification_key_rejected).toBeUndefined();
  });

  test('raises ApiValidationError when the refused-key flag is not a boolean', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        connected: true,
        vault_url: null,
        mcp_address: null,
        classification_key_rejected: 'yes',
      }),
    );

    const err = await vault.connection('tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiValidationError);
  });

  test('reads the sort state and its sentence, and tolerates a server that does not say (#3577)', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        connected: true,
        vault_url: null,
        mcp_address: null,
        classification_state: 'incomplete',
        classification_message: 'Some of your writing has only had a rough sort so far.',
      }),
    );
    const incomplete = await vault.connection('tok');
    expect(incomplete.classification_state).toBe('incomplete');
    expect(incomplete.classification_message).toBe(
      'Some of your writing has only had a rough sort so far.',
    );

    mockFetch.mockReturnValueOnce(
      jsonResponse({
        connected: false,
        vault_url: null,
        mcp_address: null,
        classification_state: null,
        classification_message: null,
      }),
    );
    expect((await vault.connection('tok')).classification_state).toBeNull();

    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: true, vault_url: null, mcp_address: null }),
    );
    const older = await vault.connection('tok');
    expect(older.classification_state).toBeUndefined();
    expect(older.classification_message).toBeUndefined();
  });

  test('raises ApiValidationError for a sort state it does not know, rather than rendering blank', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        connected: true,
        vault_url: null,
        mcp_address: null,
        classification_state: 'mostly_done',
        classification_message: null,
      }),
    );

    const err = await vault.connection('tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiValidationError);
  });

  test('raises ApiValidationError when connected arrives as something other than a boolean', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: 'yes', vault_url: null, mcp_address: null }),
    );

    const err = await vault.connection('tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiValidationError);
  });
});

describe('vault.connect', () => {
  test('PUTs exactly the address and the key, and nothing else', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: true, vault_url: VAULT_URL, mcp_address: null }),
    );

    const state = await vault.connect({ vault_url: VAULT_URL, api_key: API_KEY }, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(CONNECTION_URL);
    expect(init.method).toBe('PUT');
    // A third field would be something the user did not type travelling under
    // their credential, so the key set is pinned rather than a subset checked.
    expect(Object.keys(JSON.parse(init.body as string)).sort()).toEqual(['api_key', 'vault_url']);
    expect(JSON.parse(init.body as string)).toEqual({
      vault_url: VAULT_URL,
      api_key: API_KEY,
    });
    expect(state).toEqual({ connected: true, vault_url: VAULT_URL, mcp_address: null });
  });

  test('keeps the credential out of the URL entirely', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ connected: true, vault_url: VAULT_URL, mcp_address: null }),
    );

    await vault.connect({ vault_url: VAULT_URL, api_key: API_KEY }, 'tok');

    const [url] = mockFetch.mock.calls[0];
    expect(url).not.toContain(API_KEY);
    expect(url).not.toContain('?');
  });

  test('surfaces a 422 with its refusal code intact', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ detail: 'vault_url_insecure_transport' }, HTTP_UNPROCESSABLE),
    );

    const err = await vault
      .connect({ vault_url: 'http://vault.example', api_key: API_KEY }, 'tok')
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(HTTP_UNPROCESSABLE);
    // The screen maps this code to its own sentence; a swallowed detail would
    // collapse seven different refusals into one piece of copy.
    expect((err as ApiError).detail).toBe('vault_url_insecure_transport');
  });
});

describe('vault.checkReachability', () => {
  const CHECK_URL = 'http://test/vault/connection/check';
  const CHECKED_AT = '2026-10-31T11:24:00Z';

  test('POSTs /vault/connection/check with no body and reads the state and time', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ state: 'unreachable', checked_at: CHECKED_AT }));

    const answer = await vault.checkReachability('tok');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(CHECK_URL);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    expect(answer).toEqual({ state: 'unreachable', checked_at: CHECKED_AT });
  });

  test('refuses a state outside the three it knows instead of rendering a blank', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ state: 'degraded', checked_at: CHECKED_AT }));

    await expect(vault.checkReachability('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });

  test('never retries: each press is one handshake, and a refusal is said once', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'rate_limited' }, 503));

    await expect(vault.checkReachability('tok')).rejects.toBeInstanceOf(ApiError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('vault.disconnect', () => {
  test('DELETEs with no body and resolves on a 204 that carries none either', async () => {
    mockFetch.mockReturnValueOnce(noContentResponse());

    await expect(vault.disconnect('tok')).resolves.toBeUndefined();

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(CONNECTION_URL);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  });

  test('surfaces a rejected disconnect rather than reporting a silent success', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'unauthorized' }, 401));

    const err = await vault.disconnect('bad-tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
  });
});

const AGENTS_URL = 'http://test/vault/agents';

const AGENT_ROW = {
  id: 3,
  name: 'OpenClaw on my Mac mini',
  grants: ['vault:read', 'vault:desk'],
  created_at: '2026-10-24T16:00:00Z',
  last_used_at: '2026-10-24T18:02:11Z',
  redirect_host: '127.0.0.1',
};

describe('vault.agents', () => {
  test('GETs /vault/agents with no body and hands back every row as sent', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse([AGENT_ROW]));

    const agents = await vault.agents('tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(AGENTS_URL);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(agents).toEqual([AGENT_ROW]);
  });

  test('reads an agent that gave no name and has not signed in yet', async () => {
    const unnamed = { ...AGENT_ROW, name: null, last_used_at: null, redirect_host: null };
    mockFetch.mockReturnValueOnce(jsonResponse([unnamed]));

    await expect(vault.agents('tok')).resolves.toEqual([unnamed]);
  });

  test('refuses a row whose timestamp is not a dated instant', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse([{ ...AGENT_ROW, created_at: 'yesterday' }]));

    await expect(vault.agents('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });
});

describe('vault.accessLog', () => {
  const ROW = {
    seq: 4,
    at: '2026-11-30T14:40:09Z',
    who: 'Adepthood support, with your permission',
    tool_label: 'Looked at the balance of your writing',
    outcome: 'admitted',
    operator_reason: 'owner_requested_support',
    reason_label: 'You asked for help',
    not_started_by_you: false,
  };
  const CHAIN_ROW = {
    seq: 4,
    at: '2026-11-30T14:40:09Z',
    consumer: 'operator-grant:g_41c9e2',
    tool: 'creek.wheel',
    outcome: 'admitted',
    returns_content: true,
    on_behalf_of: null,
    prev: 'b'.repeat(64),
    operator_reason: 'owner_requested_support',
  };
  const BODY = {
    status: 'ok',
    vault: 'f'.repeat(64),
    rows: [ROW],
    next_before: 4,
    chain_broken_at: null,
    check: { since: 3, link: null, tail: [CHAIN_ROW], complete: true },
  };

  test('GETs /vault/access-log with the page and the remembered head', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(BODY));

    const log = await vault.accessLog({ limit: 20, before: 9, since: 3 }, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`http://test/vault/access-log?limit=20&before=9&since=3`);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(log).toEqual(BODY);
  });

  test('sends only the limit when there is no page or head yet', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...BODY, status: 'unavailable', vault: null, rows: [], check: null }),
    );

    await vault.accessLog({ limit: 20 }, 'tok');

    expect(mockFetch.mock.calls[0][0]).toBe(`http://test/vault/access-log?limit=20`);
  });

  test('refuses a row carrying anything beyond its fields', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...BODY, rows: [{ ...ROW, path: '/a.md' }] }));

    await expect(vault.accessLog({ limit: 20 }, 'tok')).rejects.toBeInstanceOf(ApiValidationError);
  });

  test('refuses a grant reason outside the closed set', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ ...BODY, rows: [{ ...ROW, operator_reason: 'curious' }] }),
    );

    await expect(vault.accessLog({ limit: 20 }, 'tok')).rejects.toBeInstanceOf(ApiValidationError);
  });
});

describe('vault.revokeAgent', () => {
  test('DELETEs the one agent by id, with no body, and resolves on the 204', async () => {
    mockFetch.mockReturnValueOnce(noContentResponse());

    await expect(vault.revokeAgent(AGENT_ROW.id, 'tok')).resolves.toBeUndefined();

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`${AGENTS_URL}/${AGENT_ROW.id}`);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  });

  test("surfaces a 404 for an agent that is not this account's", async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'agent_not_found' }, 404));

    const err = await vault.revokeAgent(AGENT_ROW.id, 'tok').catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).detail).toBe('agent_not_found');
  });
});

describe('vaultActivation', () => {
  test('reads durable progress without creating an allocation', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(INACTIVE_ACTIVATION));

    await expect(vaultActivation.status('tok')).resolves.toEqual(INACTIVE_ACTIVATION);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(ACTIVATION_URL);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
  });

  test('starts, retries, and recovers only on explicit POST actions', async () => {
    mockFetch
      .mockReturnValueOnce(
        jsonResponse({ ...INACTIVE_ACTIVATION, active: true, state: 'pending' }, 202),
      )
      .mockReturnValueOnce(
        jsonResponse({ ...INACTIVE_ACTIVATION, active: true, state: 'pending' }, 202),
      )
      .mockReturnValueOnce(
        jsonResponse({ ...INACTIVE_ACTIVATION, active: true, state: 'deleting' }, 202),
      );

    await vaultActivation.activate('tok');
    await vaultActivation.retry('tok');
    await vaultActivation.recover('tok');

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[0][0]).toBe(ACTIVATION_URL);
    expect(mockFetch.mock.calls[0][1].method).toBe('POST');
    expect(mockFetch.mock.calls[0][1].body).toBeUndefined();
    expect(mockFetch.mock.calls[1][0]).toBe(`${ACTIVATION_URL}/retry`);
    expect(mockFetch.mock.calls[1][1].method).toBe('POST');
    expect(mockFetch.mock.calls[2][0]).toBe(`${ACTIVATION_URL}/recover`);
    expect(mockFetch.mock.calls[2][1].method).toBe('POST');
  });

  test('accepts only the closed custody vocabulary', async () => {
    const ready = {
      ...INACTIVE_ACTIVATION,
      active: true,
      state: 'ready',
      credential_received: true,
      attested_confidential: false,
      custody_mode: 'provider_managed',
    };
    mockFetch.mockReturnValueOnce(jsonResponse(ready));

    await expect(vaultActivation.status('tok')).resolves.toEqual(ready);

    mockFetch.mockReturnValueOnce(jsonResponse({ ...ready, custody_mode: 'user_held' }));
    await expect(vaultActivation.status('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });

  test('rejects drifted activation progress at the client edge', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...INACTIVE_ACTIVATION, state: 'almost_ready' }));

    await expect(vaultActivation.status('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });
});

describe('vault operator grants', () => {
  const GRANT = {
    grant_id: `g_${'c'.repeat(32)}`,
    state: 'open',
    reason: 'owner_requested_support',
    reason_label: 'You asked for help',
    owner_initiated: true,
    note: null,
    hours: 2,
    requested_at: '2026-12-01T10:00:00Z',
    opens_at: null,
    opened_at: '2026-12-01T10:00:00Z',
    ends_at: '2026-12-01T12:00:00Z',
    closed_at: null,
  };

  test('lists the grants and gives support access for the hours chosen', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse([GRANT]));
    mockFetch.mockReturnValueOnce(jsonResponse(GRANT));

    await expect(vault.operatorGrants('tok')).resolves.toEqual([GRANT]);
    await expect(vault.giveSupportAccess(2, 'tok')).resolves.toEqual(GRANT);

    expect(mockFetch.mock.calls[0][0]).toBe('http://test/vault/operator-grants');
    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe('http://test/vault/operator-grants');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ hours: 2 });
  });

  test('answers the standing request with no id, and stops a grant by its id', async () => {
    mockFetch.mockReturnValue(jsonResponse(GRANT));

    await vault.approveOperatorGrant('tok');
    await vault.declineOperatorGrant('tok');
    await vault.stopOperatorGrant(GRANT.grant_id, 'tok');

    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'http://test/vault/operator-grants/standing/approve',
      'http://test/vault/operator-grants/standing/decline',
      `http://test/vault/operator-grants/${GRANT.grant_id}/stop`,
    ]);
    expect(mockFetch.mock.calls.every(([, init]) => init?.method === 'POST')).toBe(true);
  });

  test('refuses a state outside the lifecycle', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse([{ ...GRANT, state: 'paused' }]));

    await expect(vault.operatorGrants('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });
});
