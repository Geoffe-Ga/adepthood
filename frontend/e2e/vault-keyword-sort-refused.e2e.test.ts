import { createHash } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import { runBackendModule } from './laneDatabase';
import { readLaneState } from './laneState';

import { auth, corpus, resetLlmApiKey, setLlmApiKeyGetter, setTokenGetter, vault } from '@/api';

/** Production clients → live server → a managed vault that answers `llm` with a keyword sort. */
const OWN_KEY = 'sk-ant-api03-lane3817keywordsortKEYzzzz'; // pragma: allowlist secret
const HELPER = 'tests.e2e.keyed_classification';
const CLASSIFY = '/v1/classifications';
const LINKS = '/v1/links';
const NO_MODEL = 'inference_unavailable';
const HTTP_OK = 200;
const POLL_INTERVAL_MS = 100;
const SETTLE_MS = 15000;

interface Run {
  run_id: number;
  job_id: string | null;
  outcome: string;
  attempt_count: number;
  failure_code: string | null;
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

async function landed(outcome: 'completed' | 'failed'): Promise<Run> {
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

/** Import one page and let the vault answer the classification it admits. */
async function classifyOnePage(message: string): Promise<Run> {
  run('queue');
  await importPage(message);
  const admitted = run('show');
  expect(admitted.outcome).toBe('attempted');
  await control('release-pipeline-jobs');
  return admitted;
}

/** The newest classification the dashboard's own read lists. */
async function newestClassifyRow(): Promise<{ outcome: string; failure_code: string | null }> {
  const answer = await vault.pipeline();
  const row = answer.stage_runs.find((stage) => stage.stage === 'classify');
  if (row === undefined) throw new Error('the dashboard lists no classification');
  return { outcome: row.outcome, failure_code: row.failure_code };
}

/**
 * #3817, adepthood's side of Creek-Vault#2155 ("AI or nothing"). A managed vault
 * on a contract before Creek-Vault#2156 finishes a requested `llm` pass with
 * `method: 'rules'`, `complete: true`: a keyword sort. The live server refuses
 * that answer. The run lands `failed` with the closed reason
 * `inference_unavailable` -- once, with no retry and no linker after it -- and
 * the production vault client reads that row off GET /vault/pipeline, which is
 * what the Corpus dashboard renders as waiting for AI. It is never a sort: the
 * state GET /vault/connection reports is exactly what it was before the pass.
 * A later pass the model itself answers lands `completed`.
 */
describe('a managed vault that answers an llm pass with a keyword sort', () => {
  it('is recorded as failed for want of a model, never as progress', async () => {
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
      await control('classify-with-rules');
      setLlmApiKeyGetter(() => OWN_KEY);
      const sortBefore = (await vault.connection()).classification_state;
      const before = await ledger();
      arranged = true;

      const refused = await classifyOnePage('The river sorted its stones by weight alone.');

      expect(await landed('failed')).toMatchObject({
        run_id: refused.run_id,
        attempt_count: 1,
        failure_code: NO_MODEL,
      });
      const calls = (await ledger()).received.slice(before.received.length);
      expect(calls.filter((call) => call.path === CLASSIFY)).toHaveLength(1);
      expect(calls.filter((call) => call.path === LINKS)).toHaveLength(0);
      expect(await newestClassifyRow()).toEqual({ outcome: 'failed', failure_code: NO_MODEL });
      const answer = await vault.pipeline();
      expect(answer.stage_runs.map((stage) => stage.stage)).not.toContain('temporal');
      expect((await vault.connection()).classification_state).toBe(sortBefore);

      await control('classify-with-llm');
      // Hold the next job again so its admission can be seen before it lands.
      await control('enable-pipeline');
      const full = await classifyOnePage('Then it read each one before it set it down.');
      expect(await landed('completed')).toMatchObject({ run_id: full.run_id, failure_code: null });
      expect(await newestClassifyRow()).toEqual({ outcome: 'completed', failure_code: null });
      expect((await vault.connection()).classification_state).toBe('complete');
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
