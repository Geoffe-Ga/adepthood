import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import {
  answerModelCalls,
  finishedPage,
  HTTP_SERVICE_UNAVAILABLE,
  ownKey,
  PAGE,
  providerCalls,
  recordedLane,
  refusal,
  SOURCE_UNAVAILABLE,
  vaultCalls,
  wallet,
} from './vaultModelAnswers';

import { auth, journal, resonance, setTokenGetter } from '@/api';

/**
 * A connected vault that can't answer is never stood in for (#3061, #3062).
 *
 * The lane's vault owner may have their writing read by their own vault and by
 * nothing else. The isolated Creek contract process is told how to answer its
 * model-backed calls: with Creek's published outage, with its published wait at
 * a full model budget, or with its published "nothing to add". The live server
 * resolves its production vault client against it.
 *
 * What only this lane can show together: the server's refusal reaches the
 * production client as the one retryable code, the wallet reads the same after
 * as before, the page is still there with no note on it, and the app's own AI
 * provider is not called, although every ask here carries a key it would accept.
 */

const REFLECTIONS_PATH = '/v1/reflections';

describe("a reflection the writer's own vault can't give", () => {
  const written: number[] = [];

  beforeAll(async () => {
    const { vaultOwnerEmail, vaultOwnerPassword } = recordedLane();
    const session = await auth.login({ email: vaultOwnerEmail, password: vaultOwnerPassword });
    setTokenGetter(() => session.token);
  });

  afterEach(async () => {
    // The vault is shared, so no setting may outlive the case that made it.
    await answerModelCalls('served');
  });

  afterAll(async () => {
    for (const entryId of written) await journal.delete(entryId);
    setTokenGetter(null);
  });

  it.each(['down', 'capped'] as const)(
    'is refused as one to try again, free, and asked of nothing else (vault %s)',
    async (as) => {
      const entryId = await finishedPage();
      written.push(entryId);
      const walletBefore = await wallet();
      const providerBefore = await providerCalls();
      const askedBefore = await vaultCalls(REFLECTIONS_PATH, as);
      await answerModelCalls(as);

      const refused = await refusal(resonance.generate(entryId, undefined, ownKey()));

      expect(refused.status).toBe(HTTP_SERVICE_UNAVAILABLE);
      expect(refused.detail).toBe(SOURCE_UNAVAILABLE);
      expect(await vaultCalls(REFLECTIONS_PATH, as)).toBeGreaterThan(askedBefore);
      expect(await providerCalls()).toEqual(providerBefore);
      expect(await wallet()).toEqual(walletBefore);
      expect((await resonance.list(entryId)).items).toEqual([]);
      await expect(journal.get(entryId)).resolves.toMatchObject({
        message: PAGE,
        status: 'finished',
      });
    },
  );

  it('says why there are no notes, free, when the vault has nothing to add', async () => {
    const entryId = await finishedPage();
    written.push(entryId);
    const walletBefore = await wallet();
    const providerBefore = await providerCalls();
    await answerModelCalls('empty');

    const pass = await resonance.generate(entryId, undefined, ownKey());

    expect(pass.marginalia).toEqual([]);
    expect(pass.no_notes_message).toEqual(expect.any(String));
    expect(pass.no_notes_message).not.toBe('');
    // Answered by the vault, and named so, though it left nothing to label (#3062).
    expect(pass.provenance).toMatchObject({ notes: { source: 'creek_vault' }, paid_by: 'free' });
    expect(await providerCalls()).toEqual(providerBefore);
    expect(await wallet()).toEqual(walletBefore);
    expect((await resonance.list(entryId)).items).toEqual([]);
  });
});
