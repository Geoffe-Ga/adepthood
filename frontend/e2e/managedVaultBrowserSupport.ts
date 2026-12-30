import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, type APIRequestContext } from '@playwright/test';

import { ACCOUNT_PHRASE, backendUrl, bearer } from './journalHabitsBrowserSupport';
import { readLaneState } from './laneState';
import { freshLicenseKey } from './licenseKey';

/**
 * Shared drivers for the browser journeys that need a ready managed vault.
 *
 * The allocation is made the way a person makes one: a pilot account signed up
 * over the real route, then the production activation routes driving the lane's
 * protocol-shaped Creek control plane (`fakeCreekServer.mjs`) through to its
 * authenticated handoff. Nothing here touches the database or stubs a request.
 */

/** `globalSetup` enrols exactly these ids in the managed-vault pilot. */
const PILOT_ACCOUNT_IDS = 100;
/** Pending, provisioning, then the handoff: a few reads, bounded. */
const ACTIVATION_READS = 8;
/** The control plane's own bearer, as `globalSetup` names the file it mints. */
const CONTROL_BEARER_FILE = 'creek-control-bearer';
const HTTP_OK = 200;

/**
 * Hand the next allocation over at an address no resolver answers.
 *
 * Spent by the one handoff it changes, so no other journey's managed vault
 * moves off the address it has always had.
 */
export async function handOffUnresolvableAddressNext(request: APIRequestContext): Promise<void> {
  const state = readLaneState();
  if (state === null) throw new Error('the lane recorded no state, so there is no control plane');
  const token = readFileSync(join(state.credentialDir, CONTROL_BEARER_FILE), 'utf8').trim();
  const armed = await request.post(`${state.creekUrl}/__lane/unresolvable-next-handoff`, {
    headers: bearer(token),
  });
  expect(armed.status()).toBe(HTTP_OK);
}

export interface PilotAccount {
  email: string;
  token: string;
}

interface VaultActivationStatus {
  state: string;
  recovery_available: boolean;
  credential_received: boolean;
}

/** A pilot account, signed up over the real route and past the welcome. */
export async function pilotAccount(
  request: APIRequestContext,
  prefix = 'managed-agent',
): Promise<PilotAccount> {
  const email = `${prefix}-${randomBytes(6).toString('hex')}@example.com`;
  const signup = await request.post(`${backendUrl()}/auth/signup`, {
    data: { email, password: ACCOUNT_PHRASE, timezone: 'UTC', license_key: freshLicenseKey() },
  });
  expect(signup.status()).toBe(HTTP_OK);
  const { token, user_id: userId } = (await signup.json()) as { token: string; user_id: number };
  // An id past the allowlist is refused activation, which would turn this spec
  // into one about the pilot gate. Fail naming the cause instead.
  expect(userId, 'the managed-vault pilot allowlist covers ids 1..100').toBeLessThanOrEqual(
    PILOT_ACCOUNT_IDS,
  );
  const flags = await request.patch(`${backendUrl()}/ui-flags`, {
    headers: bearer(token),
    data: { has_seen_welcome: true },
  });
  expect(flags.status()).toBe(HTTP_OK);
  return { email, token };
}

async function activationCall(
  request: APIRequestContext,
  token: string,
  method: 'get' | 'post',
  path = '',
): Promise<VaultActivationStatus> {
  const response = await request[method](`${backendUrl()}/vault/activation${path}`, {
    headers: bearer(token),
  });
  expect(response.ok(), `${method.toUpperCase()} /vault/activation${path}`).toBe(true);
  return (await response.json()) as VaultActivationStatus;
}

/**
 * Activate a managed vault and read it to `ready`.
 *
 * The fake answers the run's first activation with a terminal provider
 * rejection; whichever spec meets it recovers, exactly as a person would.
 */
export async function activateManagedVault(
  request: APIRequestContext,
  token: string,
): Promise<void> {
  let status = await activationCall(request, token, 'post');
  if (status.state === 'failed') {
    expect(status.recovery_available).toBe(true);
    status = await activationCall(request, token, 'post', '/recover');
  }
  for (let read = 0; status.state !== 'ready' && read < ACTIVATION_READS; read += 1) {
    status = await activationCall(request, token, 'get');
  }
  expect(status).toMatchObject({ state: 'ready', credential_received: true });
}
