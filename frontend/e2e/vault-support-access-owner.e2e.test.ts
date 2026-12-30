import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { readLaneState } from './laneState';

import { ApiError, auth, setTokenGetter, vault } from '@/api';

/**
 * Support access the writer gives, across the wire (#3887).
 *
 * The writer is the lane's vault-bound owner, through the production client:
 * they give support a two-hour look, a second is refused while it stands, and
 * Stop now revokes it. The test leaves the grant ended, since the lane's owner
 * is shared. The operator-requested journey is
 * ``vault-support-access-operator.e2e.test.ts``.
 *
 * Not driven here: the token an open grant mints (the lane's deployment vault
 * names no agent address) -- pinned in-process by
 * ``backend/tests/test_vault_operator_grants.py``.
 */

const HTTP_CONFLICT = 409;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const lane = readLaneState();

let ownerToken: string | null = null;

async function refusal(call: () => Promise<unknown>): Promise<number> {
  try {
    await call();
  } catch (error) {
    if (error instanceof ApiError) return error.status;
    throw error;
  }
  throw new Error('expected the call to be refused, but it succeeded');
}

describe('vault.support-access-owner-given against a live server', () => {
  beforeAll(async () => {
    if (lane === null) throw new Error('globalSetup recorded no lane state');
    const owner = await auth.login({
      email: lane.vaultOwnerEmail,
      password: lane.vaultOwnerPassword,
    });
    ownerToken = owner.token;
    setTokenGetter(() => ownerToken);
  });

  afterAll(() => {
    setTokenGetter(null);
  });

  it('lets support look for two hours, and stops it now', async () => {
    const given = await vault.giveSupportAccess(2);

    expect(given.state).toBe('open');
    expect(given.owner_initiated).toBe(true);
    expect(given.reason).toBe('owner_requested_support');
    expect(Date.parse(given.ends_at ?? '') - Date.parse(given.opened_at ?? '')).toBe(TWO_HOURS_MS);
    expect(await refusal(() => vault.giveSupportAccess(8))).toBe(HTTP_CONFLICT);

    const stopped = await vault.stopOperatorGrant(given.grant_id);
    expect(stopped.state).toBe('revoked');
  });
});
