import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { runBackendModule } from './laneDatabase';
import { readLaneState } from './laneState';
import { freshLicenseKey } from './licenseKey';

import { auth, setTokenGetter, vault } from '@/api';

/**
 * Support access an operator asks for, across the wire (#3887).
 *
 * The writer is the lane's vault-bound owner, through the production client:
 * they read an operator's request -- its reason in plain words and the operator's note verbatim --
 * and decline it, or let it open now; and a security incident is open the
 * moment it is asked for, still shown to them. The operator's half rides plain
 * fetch as an account the lane's database made an admin
 * (``backend/tests/e2e/promote_admin.py``), because no app screen sends it.
 * A writer asking on the admin route is refused, and while one grant stands a
 * second is refused. Every test leaves its grant ended, since the lane's owner
 * is shared.
 *
 * Not driven here: the token an open grant mints (the lane's deployment vault
 * names no agent address) and the clock that opens a request after 24 hours --
 * both pinned in-process by ``backend/tests/test_vault_operator_grants.py``.
 */

const PROMOTE_MODULE = 'tests.e2e.promote_admin';
const PASSWORD = 'correct horse battery staple'; // pragma: allowlist secret
const HTTP_CREATED = 201;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const lane = readLaneState();
const operatorEmail = `e2e-grant-operator-${randomUUID()}@example.com`;
const note = `You asked us to find your March entries -- ${randomUUID()}`;

let ownerToken: string | null = null;
let ownerId = 0;
let operatorToken = '';

interface AdminGrant {
  grant_id: string;
  state: string;
}

/** The operator asks, over plain fetch; the status and the body. */
async function operatorAsks(
  reason: string,
  token: string = operatorToken,
): Promise<{ status: number; body: AdminGrant }> {
  if (lane === null) throw new Error('globalSetup recorded no lane state');
  const response = await fetch(`${lane.baseUrl}/admin/vault-operator-grants`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: ownerId, reason, note, hours: 2 }),
  });
  return { status: response.status, body: (await response.json()) as AdminGrant };
}

describe('vault.support-access-operator-requested against a live server', () => {
  beforeAll(async () => {
    if (lane === null) throw new Error('globalSetup recorded no lane state');
    const owner = await auth.login({
      email: lane.vaultOwnerEmail,
      password: lane.vaultOwnerPassword,
    });
    ownerToken = owner.token;
    ownerId = owner.user_id;
    const operator = await auth.signup({
      email: operatorEmail,
      password: PASSWORD,
      timezone: 'UTC',
      license_key: freshLicenseKey(),
    });
    operatorToken = operator.token;
    runBackendModule(PROMOTE_MODULE, ['promote', '--email', operatorEmail]);
    setTokenGetter(() => ownerToken);
  });

  afterAll(() => {
    setTokenGetter(null);
  });

  it("shows an operator's request with its note verbatim, and declines it", async () => {
    const asked = await operatorAsks('owner_data_recovery');
    expect(asked.status).toBe(HTTP_CREATED);
    expect(asked.body.state).toBe('pending');
    expect(JSON.stringify(asked.body)).not.toContain(note);
    expect((await operatorAsks('owner_data_recovery')).status).toBe(HTTP_CONFLICT);

    const [shown] = await vault.operatorGrants();
    expect(shown?.grant_id).toBe(asked.body.grant_id);
    expect(shown?.state).toBe('pending');
    expect(shown?.note).toBe(note);
    expect(shown?.reason_label).toBe('You asked to recover your writing');
    expect(shown?.opens_at).not.toBeNull();

    const declined = await vault.declineOperatorGrant();
    expect(declined.state).toBe('declined');
  });

  it('lets a request open now, for the hours asked, until stopped', async () => {
    expect((await operatorAsks('owner_requested_support')).status).toBe(HTTP_CREATED);

    const opened = await vault.approveOperatorGrant();

    expect(opened.state).toBe('open');
    expect(Date.parse(opened.ends_at ?? '') - Date.parse(opened.opened_at ?? '')).toBe(
      TWO_HOURS_MS,
    );
    expect((await vault.stopOperatorGrant(opened.grant_id)).state).toBe('revoked');
  });

  it('opens a security incident at once, and still shows it to the writer', async () => {
    const asked = await operatorAsks('security_incident');

    expect(asked.body.state).toBe('open');
    const [shown] = await vault.operatorGrants();
    expect(shown?.state).toBe('open');
    expect(shown?.reason).toBe('security_incident');
    expect((await vault.stopOperatorGrant(asked.body.grant_id)).state).toBe('revoked');
  });

  it('refuses the admin route to a writer', async () => {
    expect((await operatorAsks('security_incident', ownerToken ?? '')).status).toBe(HTTP_FORBIDDEN);
  });
});
