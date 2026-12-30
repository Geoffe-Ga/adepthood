import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { bearer, frontendUrl } from './journalHabitsBrowserSupport';
import {
  chooseFolder,
  expectLanded,
  lane,
  loginVaultOwner,
  openSeedScreen,
  registerSeedSpec,
  startImport,
  vaultLedger,
} from './seedBrowserSupport';

/**
 * An upload run's pass with the owner's own key, asked once (#3815).
 *
 * The real client, the real server and the lane's Creek vault, nothing stubbed
 * between them. The bound owner saves an Anthropic key; the lane vault
 * advertises `request_key_providers` like a managed vault, and its batch
 * pipeline, with its durable jobs held. Before the folder's run starts the app
 * asks whether this upload may use the key. On "Use my key" the run's
 * documents still go keyless, and the run's one press carries the key, which
 * the server spends on that run's classification inside the press: the vault's
 * own ledger shows the key arrived -- by digest -- on `POST /v1/classifications`
 * and on nothing else, job polls and linkers included.
 *
 * On "Not now" nothing carries the key. The lane vault is set to answer a
 * keyless sort by keywords, which the server refuses (#3817), so the app-wide
 * line never says the upload settled -- the run's pass ended with its
 * classification unfinished (#3867) -- and the Corpus dashboard shows
 * classification as "Awaiting AI", never as done. Pressing that row's Retry
 * asks again, and a yes there sends the key on that one classification.
 *
 * Every frame of the dialog, the unfinished line and the waiting state is taken
 * at 390x844 and 1280x720, with both buttons held to the 44pt touch floor.
 */

/** A well-formed lane key; the lane vault never calls a vendor, so it is never used. */
const OWN_KEY = 'sk-ant-api03-lane3815uploadRUNownKEYzz'; // pragma: allowlist secret
const KEY_DIGEST = createHash('sha256').update(OWN_KEY, 'utf8').digest('hex');
const CLASSIFY_PATH = '/v1/classifications';
const COMPLETE_ROUTE = '/corpus/import/complete';
const UPLOAD_TITLE = 'Use your own Anthropic key for this upload?';
const RETRY_TITLE = 'Use your own Anthropic key to sort your writing?';
const COST = 'Your key pays for it, not your BotMason messages.';
const SETTLED = "What you've sent has settled into your Corpus.";
const UNFINISHED = 'What you sent is saved, but not all of it has settled into your Corpus yet.';
const WAITING_FOR_AI =
  'Waiting for AI: add your own AI key in Settings, or allow it when you upload.';
const TOUCH_TARGET_MIN = 44;
/** Generous: the app's reads back off to thirty seconds while the pass runs. */
const SETTLE_TIMEOUT_MS = 90_000;
const PHONE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 720 } as const;
const SHOTS = process.env.SEED_OWN_KEY_SHOTS ?? join(__dirname, 'artifacts', 'seed-upload-own-key');

interface KeyedRequest {
  method: string;
  path: string;
  provider: string | null;
  keyDigest: string;
}

interface SentWithKey {
  path: string;
  key: string | undefined;
}

async function control(page: Page, name: string): Promise<void> {
  const response = await page.request.post(`${lane().vaultUrl}/__lane/${name}`, {
    headers: bearer(lane().vaultApiKey),
  });
  expect(response.status()).toBe(200);
}

async function keyedRequests(page: Page): Promise<KeyedRequest[]> {
  return ((await vaultLedger(page)) as unknown as { keyed: KeyedRequest[] }).keyed;
}

/** Every request the app sent, with the key header it carried, if any. */
function recordKeyHeaders(page: Page): SentWithKey[] {
  const sent: SentWithKey[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    sent.push({
      path: new URL(request.url()).pathname,
      key: request.headers()['x-llm-api-key'],
    });
  });
  return sent;
}

async function saveKey(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/api-key-settings`);
  await page.getByTestId('api-key-input').fill(OWN_KEY);
  await page.getByTestId('save-key-button').click();
  await expect(page.getByTestId('stored-key-card')).toBeVisible();
}

const { writeFolder } = registerSeedSpec('adepthood-seed-own-key-');

/** A folder of one note, written fresh for this test. */
function oneNote(name: string): string {
  return writeFolder(`Own Key ${name} 3815`, {
    'note.md': `own key sentinel 3815 ${name}: one note of an upload run.\n`,
  });
}

/** The dialog fits the window, and each button meets the touch floor. */
async function expectDialogFits(page: Page, dialog: Locator): Promise<void> {
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) throw new Error('the dialog has no box');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  for (const name of ['Use my key', 'Not now']) {
    const button = await dialog.getByRole('button', { name }).boundingBox();
    expect(button?.height ?? 0).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN);
    expect(button?.width ?? 0).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN);
  }
}

/** Frame the page at both widths while ``target`` is up. */
async function frames(page: Page, name: string, target: Locator, dialog: boolean): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const size of [PHONE, DESKTOP]) {
    await page.setViewportSize(size);
    await expect(target).toBeVisible();
    if (dialog) await expectDialogFits(page, target);
    else await target.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(SHOTS, `${name}-${size.width}x${size.height}.png`),
      animations: 'disabled',
    });
  }
  await page.setViewportSize(PHONE);
}

test.afterEach(async ({ page }) => {
  // The lane vault is shared by every spec: leave it as it was found.
  await control(page, 'withdraw-request-keys');
  await control(page, 'classify-with-llm');
  await control(page, 'disable-pipeline');
});

test("an upload run asks once, and on yes only its press carries the owner's key", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(PHONE);
  const sent = recordKeyHeaders(page);
  await loginVaultOwner(page);
  await saveKey(page);
  await control(page, 'advertise-request-keys');
  await control(page, 'enable-pipeline');
  await openSeedScreen(page);
  const keyedBefore = (await keyedRequests(page)).length;

  await chooseFolder(page, oneNote('use-my-key'));
  await startImport(page);
  const dialog = page.getByTestId('key-consent-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading')).toHaveText(UPLOAD_TITLE);
  await expect(page.getByTestId('key-consent-body')).toContainText(
    'Intimate writing is never sent',
  );
  await expect(page.getByTestId('key-consent-cost')).toHaveText(COST);
  // Nothing goes over until the owner answers.
  expect(sent.filter((entry) => entry.path === '/corpus/import')).toEqual([]);
  await frames(page, 'upload-dialog', dialog, true);

  await dialog.getByRole('button', { name: 'Use my key' }).click();
  await expect(dialog).toHaveCount(0);
  await expectLanded(page, 'note.md');

  // The press admitted the sort with the key before it answered.
  await expect
    .poll(async () => (await keyedRequests(page)).slice(keyedBefore).length, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBe(1);
  await control(page, 'release-pipeline-jobs');
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLED, {
    timeout: SETTLE_TIMEOUT_MS,
  });

  // Stored outcome first: the vault received the key on one classification only.
  expect((await keyedRequests(page)).slice(keyedBefore)).toEqual([
    { method: 'POST', path: CLASSIFY_PATH, provider: 'anthropic', keyDigest: KEY_DIGEST },
  ]);
  // Then the wire: the document went keyless; the run's one press carried the key.
  expect(sent.filter((entry) => entry.path === '/corpus/import')).toEqual([
    { path: '/corpus/import', key: undefined },
  ]);
  expect(sent.filter((entry) => entry.path === COMPLETE_ROUTE)).toEqual([
    { path: COMPLETE_ROUTE, key: OWN_KEY },
  ]);
});

test('"Not now" sends no key, nothing says it settled, the dashboard says it is waiting for AI, and Retry asks again', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.setViewportSize(PHONE);
  const sent = recordKeyHeaders(page);
  await loginVaultOwner(page);
  await saveKey(page);
  await control(page, 'advertise-request-keys');
  await control(page, 'enable-pipeline');
  // A keyless sort comes back by keywords, which the server refuses (#3817).
  await control(page, 'classify-with-rules');
  await openSeedScreen(page);
  const keyedBefore = (await keyedRequests(page)).length;

  await chooseFolder(page, oneNote('not-now'));
  await startImport(page);
  await page.getByTestId('key-consent-dialog').getByRole('button', { name: 'Not now' }).click();
  await expectLanded(page, 'note.md');
  await control(page, 'release-pipeline-jobs');
  // The pass ended with its classification refused: the line says so, not "settled".
  await expect(page.getByTestId('vault-settle-line')).toHaveText(UNFINISHED, {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await frames(page, 'settle-unfinished', page.getByTestId('vault-settle'), false);
  expect((await keyedRequests(page)).slice(keyedBefore)).toEqual([]);
  expect(sent.filter((entry) => entry.key !== undefined)).toEqual([]);

  // The dashboard: classification is waiting for AI, never done.
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();
  const status = page.getByTestId('vault-pass-status-classify');
  await expect(status).toHaveText('Awaiting AI', { timeout: SETTLE_TIMEOUT_MS });
  const waiting = page.getByTestId('vault-pass-waiting-for-ai');
  await expect(waiting).toHaveText(WAITING_FOR_AI);
  await frames(page, 'dashboard-waiting', page.getByTestId('vault-dashboard-passes'), false);

  // Retry asks again; a yes sends the key on that one classification.
  await control(page, 'classify-with-llm');
  await page.getByTestId('vault-pass-action-classify').click();
  const dialog = page.getByTestId('key-consent-dialog');
  await expect(dialog.getByRole('heading')).toHaveText(RETRY_TITLE);
  await frames(page, 'retry-dialog', dialog, true);
  const press = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/vault/pipeline/stages/classify/run' &&
      response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Use my key' }).click();
  expect((await press).status()).toBe(202);
  await expect
    .poll(async () => (await keyedRequests(page)).slice(keyedBefore), {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toEqual([
      { method: 'POST', path: CLASSIFY_PATH, provider: 'anthropic', keyDigest: KEY_DIGEST },
    ]);
  // The model's own sort lands, and the row says so: no pass is left going for
  // the next spec on this shared lane.
  await expect(status).toHaveText(/^Done/u, { timeout: SETTLE_TIMEOUT_MS });
});
