import { createHash } from 'node:crypto';

import { describe, expect, it } from '@jest/globals';

import { runBackendModule } from './laneDatabase';
import { readLaneState } from './laneState';

import {
  auth,
  corpus,
  corpusConsent,
  journal,
  resetLlmApiKey,
  setLlmApiKeyGetter,
  setTokenGetter,
  vaultRequestKeys,
} from '@/api';

/** Production journal client → live server → managed vault; keys stay request-scoped. */
const SCOPE_MINOR = '0.40';
const OWN_KEY = 'sk-ant-api03-lane3550classificationKEYzz'; // pragma: allowlist secret
const HELPER = 'tests.e2e.keyed_classification';
const CLASSIFY = '/v1/classifications';
const HTTP_OK = 200;
const POLL_INTERVAL_MS = 100;
const SETTLE_MS = 15000;

interface Run {
  run_id: number;
  job_id: string | null;
  outcome: string;
  attempt_count: number;
}

interface Ledger {
  received: Array<{
    method: string;
    path: string;
    journalExternalIds?: string[];
    declared?: string | null;
  }>;
  keyed: Array<{ method: string; path: string; provider: string; keyDigest: string }>;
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

async function settled(): Promise<Run> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    const state = run('show');
    if (state.outcome === 'completed') return state;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error('the admitted classification never completed');
}

/**
 * The ledger once the Finish's scoped pass has reached the vault (#4038).
 *
 * Finish answers before it asks for the pass, so the submit lands just after
 * the response. Waits for the first classification submit since `before`.
 */
async function afterScopedSubmit(before: Ledger): Promise<Ledger> {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline) {
    const current = await ledger();
    const sent = current.received.slice(before.received.length);
    if (sent.some((call) => call.path === CLASSIFY)) return current;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error('the finished entry was never submitted for classification');
}

function digest(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

async function signIn(): Promise<void> {
  resetLlmApiKey();
  const session = await auth.login({
    email: lane().vaultOwnerEmail,
    password: lane().vaultOwnerPassword,
  });
  setTokenGetter(() => session.token);
}

/**
 * #3859: a journal save starts no pipeline stage, autosave or not. Only the
 * writer's explicit Finish classifies, and only that entry: one keyed
 * `POST /v1/classifications` naming its id in `journal_external_ids`, declared
 * at contract 0.40 to a vault that lists it. No whole-corpus pass is queued.
 * The submit goes out just after the Finish has answered (#4038), and only
 * while the writer's journal sorting switch is on (#4002).
 */
describe('a managed vault classifies a journal entry only when it is finished', () => {
  it('sends nothing for a save or an autosave, and one keyed scoped pass on Finish', async () => {
    await signIn();
    const journalSwitch = (await corpusConsent.list()).find((row) => row.source === 'journal');
    try {
      await corpusConsent.set('journal', true);
      await control('advertise-request-keys');
      await control('enable-pipeline');
      await control('release-pipeline-jobs');
      // Saves start from a cold vendor answer and wait briefly for discovery.
      resetLlmApiKey();
      setLlmApiKeyGetter(() => OWN_KEY);
      const before = await ledger();
      const runBefore = run('show');

      const entry = await journal.create({
        message: 'The willow bent all night and did not break.',
        classification: 'personal',
      });
      const autosaved = await journal.update(entry.id, {
        message: 'The willow bent all night, and by morning it stood.',
      });
      expect(autosaved.id).toBe(entry.id);
      const saved = await ledger();
      expect(saved.received.slice(before.received.length).map((call) => call.path)).not.toContain(
        CLASSIFY,
      );
      expect(saved.keyed.slice(before.keyed.length)).toEqual([]);

      const finished = await journal.update(entry.id, {
        message: 'The willow bent all night, and by morning it stood tall.',
        status: 'finished',
      });
      expect(finished.status).toBe('finished');
      const after = await afterScopedSubmit(before);
      const submits = after.received
        .slice(before.received.length)
        .filter((call) => call.path === CLASSIFY);
      expect(submits).toEqual([
        expect.objectContaining({
          method: 'POST',
          journalExternalIds: [String(entry.id)],
          declared: SCOPE_MINOR,
        }),
      ]);
      expect(after.keyed.slice(before.keyed.length)).toEqual([
        { method: 'POST', path: CLASSIFY, provider: 'anthropic', keyDigest: digest(OWN_KEY) },
      ]);
      // The scoped pass is not a whole-corpus stage: no pipeline run was queued for it.
      expect(run('show').run_id).toBe(runBefore.run_id);
    } finally {
      if (journalSwitch?.granted !== true) await corpusConsent.set('journal', false);
      setLlmApiKeyGetter(null);
      setTokenGetter(null);
      await control('disable-pipeline');
      await control('withdraw-request-keys');
    }
  });
});

describe('a managed vault classifies with the writing request key', () => {
  it.each(['document', 'upgraded document'] as const)(
    '%s commits the keyed handle before replying and polls it without the key',
    async (kind) => {
      resetLlmApiKey();
      const session = await auth.login({
        email: lane().vaultOwnerEmail,
        password: lane().vaultOwnerPassword,
      });
      setTokenGetter(() => session.token);
      setLlmApiKeyGetter(() => OWN_KEY);
      let arranged = false;
      try {
        if (kind === 'upgraded document') {
          await control('withdraw-request-keys');
          expect(await vaultRequestKeys.get()).toEqual([]);
        }
        await control('advertise-request-keys');
        await control('enable-pipeline');
        const before = await ledger();
        const queued = run('queue');
        arranged = true;
        const imported = await corpus.importDocument({
          filename: `byok-${kind.replace(' ', '-')}-upload.md`,
          contentBase64: Buffer.from('A willow bent in the wind and kept its roots.').toString(
            'base64',
          ),
          classification: 'personal',
        });
        expect(imported.stored).toBe(true);
        expect(imported.vault_status).toBe('accepted');
        const admitted = run('show');
        expect(admitted).toMatchObject({
          run_id: queued.run_id,
          outcome: 'attempted',
          attempt_count: 1,
        });
        expect(admitted.job_id).toMatch(/^[a-f0-9-]{36}$/u);
        expect((await ledger()).keyed.slice(before.keyed.length)).toEqual([
          {
            method: 'POST',
            path: CLASSIFY,
            provider: 'anthropic',
            keyDigest: digest(OWN_KEY),
          },
        ]);

        await control('release-pipeline-jobs');
        const finished = await settled();
        expect(finished).toMatchObject({
          run_id: admitted.run_id,
          job_id: admitted.job_id,
          attempt_count: 1,
        });
        const after = await ledger();
        const calls = after.received.slice(before.received.length);
        expect(calls.filter((call) => call.path === CLASSIFY)).toHaveLength(1);
        expect(calls.some((call) => call.path === `/v1/jobs/${admitted.job_id}`)).toBe(true);
        expect(after.keyed.slice(before.keyed.length)).toHaveLength(1);
      } finally {
        setLlmApiKeyGetter(null);
        setTokenGetter(null);
        await control('release-pipeline-jobs');
        if (arranged) await settled();
        await control('disable-pipeline');
        await control('withdraw-request-keys');
      }
    },
  );
});
