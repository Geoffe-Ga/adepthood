import { createHash } from 'node:crypto';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { bearer, frontendUrl } from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';
import { lane, loginVaultOwner, vaultLedger } from './seedBrowserSupport';

/**
 * The Voice line on "Your Corpus" (#3816): Creek's model-judged voice pass,
 * waiting for AI, run with the owner's own key, then gone once the vault no
 * longer offers it.
 *
 * The real client, the real server and the lane's Creek vault, nothing stubbed
 * between them. The lane vault is armed to name `voice-profiles` and list
 * contract 0.50, the minor whose voice pass is a model's judgment, and to list
 * the vendors whose writer key it spends, as a managed vault does. A voice pass
 * no model could run is arranged in the lane database
 * (`tests.e2e.pipeline_stage_rows arrange --with-voice`), because the lane
 * vault answers every pass it is asked for; everything after that is the wire.
 *
 * The Voice row says it is waiting for AI and asks for a key, never that it
 * cannot be done. Its Retry asks the owner, in the voice pass's own words,
 * whether this press may use their key; on yes the press carries it, and the
 * vault's own ledger shows the key arrived -- by digest -- on
 * `POST /v1/voice-profiles`, declared 0.50 with no body, and on nothing else.
 * The vault's job answers Creek's vendored 0.50 voice cell, and the row reads
 * the register samples it wrote. Then the vault withdraws `voice-profiles`: the
 * dashboard's own answer says voice is no longer offered, and the row is gone.
 */

const STAGE_ROWS_HELPER = 'tests.e2e.pipeline_stage_rows';
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
/** A well-formed lane key; the lane vault never calls a vendor, so it is never used. */
const OWN_KEY = 'sk-ant-api03-lane3816voicePASSownKEYzz'; // pragma: allowlist secret
const KEY_DIGEST = createHash('sha256').update(OWN_KEY, 'utf8').digest('hex');
const VOICE_PATH = '/v1/voice-profiles';
const VOICE_MINOR = '0.50';
const VOICE_PRESS = '/vault/pipeline/stages/voice/run';
const DASHBOARD_READ = '/vault/pipeline';
const VOICE_WAITING_FOR_AI =
  'Waiting for AI: add your own AI key in Settings, or use it when you press Retry.';
const VOICE_TITLE = 'Use your own Anthropic key to learn your voice?';
const VOICE_BODY =
  'Your Corpus will send passages of your writing to Anthropic so it can learn how you write. ' +
  'Intimate writing is never sent. Without your key, Voice waits for AI.';
/** What Creek's vendored 0.50 voice cell wrote, as the row says it. */
const VOICE_DONE = 'Done · 37 samples';
/** Generous: a going pass is re-read every ten seconds. */
const STAGE_SETTLE_MS = 60_000;

interface KeyedRequest {
  method: string;
  path: string;
  provider: string | null;
  keyDigest: string;
}

interface VoiceEntry {
  method: string;
  path: string;
  externalId: string | null;
  tier: string | null;
  declared?: string | null;
  ceiling?: string | null;
  bodyBytes?: number;
}

function stageRows(command: 'arrange' | 'clear', extra: readonly string[] = []): unknown {
  return JSON.parse(
    runBackendModule(STAGE_ROWS_HELPER, [command, '--email', lane().vaultOwnerEmail, ...extra]),
  );
}

async function vaultControl(page: Page, name: string): Promise<void> {
  const response = await page.request.post(`${lane().vaultUrl}/__lane/${name}`, {
    headers: bearer(lane().vaultApiKey),
  });
  expect(response.status()).toBe(HTTP_OK);
}

async function keyedRequests(page: Page): Promise<KeyedRequest[]> {
  return ((await vaultLedger(page)) as unknown as { keyed: KeyedRequest[] }).keyed;
}

async function voiceSubmits(page: Page): Promise<VoiceEntry[]> {
  const ledger = await vaultLedger(page);
  return (ledger.received as VoiceEntry[]).filter(
    (entry) => entry.method === 'POST' && entry.path === VOICE_PATH,
  );
}

async function saveKey(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/api-key-settings`);
  await page.getByTestId('api-key-input').fill(OWN_KEY);
  await page.getByTestId('save-key-button').click();
  await expect(page.getByTestId('stored-key-card')).toBeVisible();
}

/** Open Your Corpus, answering with the dashboard read the screen made. */
async function openDashboard(page: Page): Promise<{ voice_offered: boolean | null }> {
  const read = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === DASHBOARD_READ &&
      response.request().method() === 'GET' &&
      response.status() === HTTP_OK,
  );
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();
  return (await (await read).json()) as { voice_offered: boolean | null };
}

function voiceStatus(page: Page): Locator {
  return page.getByTestId('vault-pass-status-voice');
}

let arrangedFrom: number | null = null;

test.afterEach(async ({ page }) => {
  // The lane vault is shared by every spec: leave it as it was found.
  await vaultControl(page, 'withdraw-voice-profiles');
  await vaultControl(page, 'withdraw-request-keys');
  await vaultControl(page, 'disable-pipeline');
  if (arrangedFrom !== null) {
    stageRows('clear', ['--from-id', String(arrangedFrom)]);
    arrangedFrom = null;
  }
});

test("the Voice line waits for AI, runs on the owner's key, and goes once voice is withdrawn", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await loginVaultOwner(page);
  await saveKey(page);
  await vaultControl(page, 'advertise-request-keys');
  await vaultControl(page, 'enable-pipeline');
  await vaultControl(page, 'release-pipeline-jobs');
  await vaultControl(page, 'advertise-voice-profiles');
  arrangedFrom = (stageRows('arrange', ['--with-voice']) as { from_id: number }).from_id;
  const keyedBefore = (await keyedRequests(page)).length;
  const submitsBefore = (await voiceSubmits(page)).length;

  // Waiting for AI, in the voice pass's words: it asks for a key.
  expect((await openDashboard(page)).voice_offered).toBe(true);
  await expect(page.getByTestId('vault-pass-name-voice')).toHaveText('Voice');
  await expect(voiceStatus(page)).toHaveText('Awaiting AI');
  await expect(page.getByTestId('vault-pass-waiting-for-ai')).toContainText(VOICE_WAITING_FOR_AI);
  await expect(page.getByText(/can't do this yet/iu)).toHaveCount(0);

  // Retry asks before anything goes over, in the voice pass's own words.
  await page.getByTestId('vault-pass-action-voice').click();
  const dialog = page.getByTestId('key-consent-dialog');
  await expect(dialog.getByRole('heading')).toHaveText(VOICE_TITLE);
  await expect(page.getByTestId('key-consent-body')).toHaveText(VOICE_BODY);
  expect(await voiceSubmits(page)).toHaveLength(submitsBefore);

  const press = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === VOICE_PRESS && response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Use my key' }).click();
  const pressed = await press;
  expect(pressed.status()).toBe(HTTP_ACCEPTED);
  expect(pressed.request().headers()['x-llm-api-key']).toBe(OWN_KEY);

  // Stored outcome first: the row reads what Creek's voice job wrote.
  await expect(voiceStatus(page)).toHaveText(VOICE_DONE, { timeout: STAGE_SETTLE_MS });
  // Then the vault's own ledger: the key rode the one voice submit, and nothing else.
  expect((await keyedRequests(page)).slice(keyedBefore)).toEqual([
    { method: 'POST', path: VOICE_PATH, provider: 'anthropic', keyDigest: KEY_DIGEST },
  ]);
  expect((await voiceSubmits(page)).slice(submitsBefore)).toEqual([
    {
      method: 'POST',
      path: VOICE_PATH,
      externalId: null,
      tier: null,
      declared: VOICE_MINOR,
      ceiling: 'personal',
      bodyBytes: 0,
    },
  ]);

  // The vault withdraws voice: the dashboard says so, and the line is gone.
  await vaultControl(page, 'withdraw-voice-profiles');
  expect((await openDashboard(page)).voice_offered).toBe(false);
  await expect(page.getByTestId('vault-pass-classify')).toBeVisible();
  await expect(page.getByTestId('vault-pass-voice')).toHaveCount(0);
  await expect(page.getByTestId('vault-pass-name-voice')).toHaveCount(0);
});
