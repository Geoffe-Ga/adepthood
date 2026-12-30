import { readLaneState } from './laneState';

import { ApiError, botmasonUsage, journal } from '@/api';

/**
 * What the journeys on a vault that can't answer share (#3061, #3062): how to
 * tell the lane's Creek contract process to answer its model-backed calls, and
 * how to read what must not move -- the wallet, and the app's own AI provider.
 */

/** `POST /__lane/answer-model-calls`, as `fakeCreekVault.mjs` documents it. */
export type ModelAnswer = 'served' | 'down' | 'capped' | 'empty';

const HTTP_OK = 200;
export const HTTP_SERVICE_UNAVAILABLE = 503;
export const SOURCE_UNAVAILABLE = 'reflection_source_unavailable';
export const PAGE = 'The lantern swung on its hook until the wind let go. I watched it settle.';

const lane = readLaneState();

export function recordedLane(): NonNullable<typeof lane> {
  if (lane === null) throw new Error('globalSetup recorded no lane state');
  return lane;
}

/** A key the app's provider would take, so a fallback would be a call it records. */
export const ownKey = (): string => recordedLane().spentOpenaiKey;

async function vaultLane(path: string, body?: unknown): Promise<unknown> {
  const { vaultUrl, vaultApiKey } = recordedLane();
  const response = await fetch(`${vaultUrl}/__lane/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${vaultApiKey}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status !== HTTP_OK) {
    throw new Error(`the lane's vault answered ${path} with ${response.status}`);
  }
  return response.json();
}

export const answerModelCalls = (as: ModelAnswer): Promise<unknown> =>
  vaultLane('answer-model-calls', { as });

/** Calls the vault recorded answering this way, on the path that starts so. */
export async function vaultCalls(pathPrefix: string, action: ModelAnswer): Promise<number> {
  const { received } = (await vaultLane('uploads')) as {
    received: Array<{ path: string; action?: string }>;
  };
  return received.filter((call) => call.path.startsWith(pathPrefix) && call.action === action)
    .length;
}

/** Every request the app's own provider has had, by kind. */
export async function providerCalls(): Promise<unknown> {
  return (await fetch(`${recordedLane().providerUrl}/__lane/attempts`)).json();
}

export async function wallet(): Promise<{ monthly: number; offerings: number }> {
  const usage = await botmasonUsage.get();
  return { monthly: usage.monthly_messages_remaining, offerings: usage.offering_balance };
}

export async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected the request to be refused, but it was answered');
}

export async function finishedPage(): Promise<number> {
  const entry = await journal.create({ message: PAGE, classification: 'personal' });
  await journal.update(entry.id, { status: 'finished' });
  return entry.id;
}
