import { createHash } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import { runBackendModule } from './laneDatabase';
import { readLaneState } from './laneState';

import { auth, corpus, resetLlmApiKey, setLlmApiKeyGetter, setTokenGetter, vault } from '@/api';

/** Production client → live server → a vault whose model skipped part of the writing. */
const OWN_KEY = 'sk-ant-api03-lane3577partialsortKEYzzzz'; // pragma: allowlist secret
const HELPER = 'tests.e2e.keyed_classification';
const CLASSIFY = '/v1/classifications';
const HTTP_OK = 200;
const POLL_INTERVAL_MS = 100;
const SETTLE_MS = 15000;
/** The server's sentence, word for word: the client renders it and writes none of its own. */
const ROUGH_SORT =
  'Some of your writing has only had a rough sort so far. A fuller sort has not finished yet. ' +
  'Nothing is waiting on you.';

interface Run {
  run_id: number;
  job_id: string | null;
  outcome: string;
  attempt_count: number;
}

interface Ledger {
  received: Array<{ method: string; path: string }>;
}

function lane() {
  const state = readLaneState();
  if (state === null) throw new Error('globalSetup recorded no lane state');
  return state;
}

async function control(name: string): Promise<void> {
  const response = await fetch(`${lane().vaultUrl}/__lane/${name}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${lane().vaultApiKey}` },
  });
  expect(response.status).toBe(HTTP_OK);
}

async function ledger(): Promise<Ledger> {
  const response = await fetch(`${lane().vaultUrl}/__lane/uploads`, {
    headers: { Authorization: `Bearer ${lane().vaultApiKey}` },
  });
  expect(response.status).toBe(HTTP_OK);
  return (await response.json()) as Ledger;
}

function run(command: 'queue' | 'show'): Run {
  return JSON.parse(runBackendModule(HELPER, [command, '--email', lane().vaultOwnerEmail])) as Run;
}

/**
 * Import one page as a document. Since #3859 a journal save starts no pipeline
 * stage, so a document import is the write that still admits a queued
 * whole-corpus classification -- the pass this journey owns.
 */
async function importPage(message: string): Promise<void> {
  const imported = await corpus.importDocument({
    filename: `${createHash('sha256').update(message, 'utf8').digest('hex').slice(0, 12)}.md`,
    contentBase64: Buffer.from(message).toString('base64'),
    classification: 'personal',
  });
  expect(imported.stored).toBe(true);
}

async function landed(outcome: 'completed' | 'incomplete'): Promise<Run> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    const state = run('show');
    if (state.outcome === outcome) return state;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`the classification never landed ${outcome}`);
}

/** Wait until no classification is in flight, whichever way it landed. */
async function drained(): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    if (!['queued', 'attempted'].includes(run('show').outcome)) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error('the classification never drained');
}

/** Import one page and let the vault answer the classification it admits. */
async function classifyOnePage(message: string): Promise<Run> {
  run('queue');
  await importPage(message);
  const admitted = run('show');
  expect(admitted.outcome).toBe('attempted');
  await control('release-pipeline-jobs');
  return admitted;
}

/**
 * #3577: the model's own pass can finish `method: 'llm'`, `complete: false`:
 * it skipped some of the writing. The live server lands that row `incomplete`
 * -- once, with no retry -- and the production vault client reads
 * `classification_state: 'incomplete'` and the server's own sentence off
 * GET /vault/connection, which is what Settings renders. A later pass that
 * completes turns the state `complete` and the sentence off.
 *
 * Only the model's pass can read this way. A keyword sort is never recorded as
 * a sort at all (#3817): `vault-keyword-sort-refused.e2e.test.ts` covers that.
 *
 * The lane's vault owner is the deployment-wide vault's owner, so the answer
 * says `connected: true` from the deployment source with no address (#3608).
 */
describe('a vault whose model skipped part of the writing', () => {
  it('reads as not finished until a full sort lands', async () => {
    resetLlmApiKey();
    const session = await auth.login({
      email: lane().vaultOwnerEmail,
      password: lane().vaultOwnerPassword,
    });
    setTokenGetter(() => session.token);
    let arranged = false;
    try {
      await control('advertise-request-keys');
      await control('enable-pipeline');
      await control('classify-partially');
      setLlmApiKeyGetter(() => OWN_KEY);
      const before = await ledger();
      arranged = true;
      const rough = await classifyOnePage('The river carved a rough channel first.');
      expect(await landed('incomplete')).toMatchObject({
        run_id: rough.run_id,
        attempt_count: 1,
      });
      const calls = (await ledger()).received.slice(before.received.length);
      expect(calls.filter((call) => call.path === CLASSIFY)).toHaveLength(1);
      const roughAnswer = await vault.connection();
      expect(roughAnswer.connected).toBe(true);
      expect(roughAnswer.source).toBe('deployment');
      expect(roughAnswer.vault_url).toBeNull();
      expect(roughAnswer.classification_state).toBe('incomplete');
      expect(roughAnswer.classification_message).toBe(ROUGH_SORT);

      await control('classify-with-llm');
      // Hold the next job again so its admission can be seen before it lands.
      await control('enable-pipeline');
      const full = await classifyOnePage('Then the water smoothed every stone in it.');
      expect(await landed('completed')).toMatchObject({ run_id: full.run_id });
      const fullAnswer = await vault.connection();
      expect(fullAnswer.classification_state).toBe('complete');
      expect(fullAnswer.classification_message).toBeNull();
    } finally {
      setLlmApiKeyGetter(null);
      await control('release-pipeline-jobs');
      if (arranged) await drained();
      setTokenGetter(null);
      await control('classify-with-llm');
      await control('disable-pipeline');
      await control('withdraw-request-keys');
    }
  });
});
