import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Page, type Response } from '@playwright/test';

import { bearer } from './journalHabitsBrowserSupport';
import {
  digestOf,
  expectLanded,
  importPosts,
  IMPORT_ROUTE,
  lane,
  loginVaultOwner,
  openSeedScreen,
  recordRequests,
  registerSeedSpec,
  runRow,
  uploadCount,
  uploadFragments,
  uploadsSince,
  vaultLedger,
  type LedgerUpload,
} from './seedBrowserSupport';

/**
 * A different file under a name the Corpus already holds waits on the writer
 * (#3992, the Seed half of #3869).
 *
 * A loose pick carries a name and bytes and nothing else, so the device cannot
 * tell an edited re-send from a different file that shares a name. Seed sends
 * every loose file asking (`on_conflict: "ask"`); a vault serving Creek 0.57
 * refuses to replace a different document under that name (`409
 * document_exists`), the server answers `name_conflict` with nothing stored,
 * and the row offers "Keep both" and "Replace it". Nothing is replaced until
 * the writer chooses.
 *
 * Nothing is faked on adepthood's side of the seam. The lane's Creek vault --
 * the process the server's production `CREEK_VAULT_URL` names -- is told to
 * list 0.57 (`POST /__lane/advertise-upload-if-exists`), which makes the real
 * HTTP adapter declare 0.57 and send `if_exists`. One file lands; a different
 * file under its name is sent through Chromium's own file input and answered
 * "Keep both", which lands beside the first under the first free sibling name;
 * a third under the same name is answered "Replace it", which replaces the
 * first in place. Each step is read back from the vault's own ledger first,
 * then off the wire, then off the screen.
 */

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;

/** The server's `UPLOAD_MESSAGES[NAME_CONFLICT]`, which the row shows, opening it. */
const CONFLICT_LINE_START = 'A different document with this name is already in your Corpus.';

/** One name, three different files. Unique to this spec, so no other lands on it. */
const NAME = 'same-name-3992.md';
/** Where "Keep both" lands the second: the first free sibling name. */
const SIBLING = 'same-name-3992 (2).md';
const FIRST_TEXT = 'same-name sentinel 3992: the first notes, landed on their own.\n';
const SECOND_TEXT = 'same-name sentinel 3992: a different file that shares the name.\n';
const THIRD_TEXT = 'same-name sentinel 3992: a third file, meant to replace the first.\n';

const { root: scratch } = registerSeedSpec('adepthood-seed-same-name-');

async function laneControl(page: Page, control: string): Promise<void> {
  const state = lane();
  const response = await page.request.post(`${state.vaultUrl}/__lane/${control}`, {
    headers: bearer(state.vaultApiKey),
  });
  expect(response.status()).toBe(HTTP_OK);
}

test.afterEach(async ({ page }) => {
  await laneControl(page, 'withdraw-upload-if-exists');
});

/** Write `text` as `NAME` in a folder of its own, so three files can share one name. */
function fileNamed(folder: string, text: string): string {
  const directory = join(scratch(), folder);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, NAME);
  writeFileSync(path, text);
  return path;
}

/** The next import answer the page receives. */
function nextImportAnswer(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === IMPORT_ROUTE && response.request().method() === 'POST',
  );
}

/** Pick one loose file through the app's own file input; answers the server's reply. */
async function pickLoose(page: Page, path: string): Promise<Response> {
  const answer = nextImportAnswer(page);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('seed-choose-button').click();
  await (await chooser).setFiles(path);
  return answer;
}

/** What a request asked of a taken name, as the browser sent it. */
function onConflictOf(body: string | null): unknown {
  return (JSON.parse(body ?? '{}') as { on_conflict?: unknown }).on_conflict;
}

/** The one ledger entry since `from` carrying `digest`. */
function onlyUploadOf(uploads: readonly LedgerUpload[], digest: string): LedgerUpload {
  const matching = uploads.filter((entry) => entry.digest === digest);
  expect(matching).toHaveLength(1);
  const [entry] = matching;
  if (entry === undefined) throw new Error('the vault recorded no upload of these bytes');
  return entry;
}

test('a different file under a taken name waits on the writer, and both answers do what they say', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const first = fileNamed('first', FIRST_TEXT);
  const second = fileNamed('second', SECOND_TEXT);
  const third = fileNamed('third', THIRD_TEXT);
  const sent = recordRequests(page);
  await loginVaultOwner(page);
  await openSeedScreen(page);
  await laneControl(page, 'advertise-upload-if-exists');
  const start = uploadCount(await vaultLedger(page));

  // The first file lands on its own: the name was free.
  const landed = await pickLoose(page, first);
  expect(landed.status()).toBe(HTTP_ACCEPTED);
  await expectLanded(page, NAME);
  const original = onlyUploadOf(uploadsSince(await vaultLedger(page), start), digestOf(FIRST_TEXT));
  expect(original.action).toBe('created');

  // A different file under the same name: refused, nothing stored, and asked.
  const beforeSecond = uploadCount(await vaultLedger(page));
  const asked = await pickLoose(page, second);
  const refused = onlyUploadOf(
    uploadsSince(await vaultLedger(page), beforeSecond),
    digestOf(SECOND_TEXT),
  );
  expect(refused).toMatchObject({ action: 'exists', externalId: original.externalId });
  expect(
    uploadFragments(await vaultLedger(page)).find((f) => f.externalId === original.externalId)
      ?.digest,
  ).toBe(digestOf(FIRST_TEXT));
  expect(asked.status()).toBe(HTTP_ACCEPTED);
  expect(await asked.json()).toMatchObject({ vault_status: 'name_conflict', stored: false });
  expect(onConflictOf(importPosts(sent).at(-1)?.body ?? null)).toBe('ask');
  const conflicted = runRow(page, NAME);
  await expect(conflicted).toContainText(CONFLICT_LINE_START);
  await expect(page.getByTestId('seed-summary')).toContainText('1 waiting on your answer');
  const keepBoth = conflicted.getByRole('button', { name: /^Keep both: .*same-name-3992\.md/u });
  const replace = conflicted.getByRole('button', { name: /^Replace it: .*same-name-3992\.md/u });
  await expect(keepBoth).toBeVisible();
  await expect(replace).toBeVisible();

  // "Keep both": the same bytes go again and land beside the first.
  const beforeKeep = uploadCount(await vaultLedger(page));
  const kept = nextImportAnswer(page);
  await keepBoth.click();
  expect(await (await kept).json()).toMatchObject({ vault_status: 'accepted', stored_as: SIBLING });
  expect(onConflictOf(importPosts(sent).at(-1)?.body ?? null)).toBe('keep_both');
  await expect(conflicted).toContainText(`Kept as ${SIBLING}`);
  const besideFirst = uploadsSince(await vaultLedger(page), beforeKeep).filter(
    (entry) => entry.action === 'created',
  );
  expect(besideFirst).toHaveLength(1);
  expect(besideFirst[0]?.digest).toBe(digestOf(SECOND_TEXT));
  expect(besideFirst[0]?.externalId).not.toBe(original.externalId);

  // A third file under the name, answered "Replace it": the first is replaced in place.
  await pickLoose(page, third);
  const toReplace = runRow(page, NAME);
  await expect(toReplace).toContainText(CONFLICT_LINE_START);
  const beforeReplace = uploadCount(await vaultLedger(page));
  const replaced = nextImportAnswer(page);
  await toReplace.getByRole('button', { name: /^Replace it: /u }).click();
  expect(await (await replaced).json()).toMatchObject({ vault_status: 'accepted', stored: true });
  expect(onConflictOf(importPosts(sent).at(-1)?.body ?? null)).toBe('replace');
  await expectLanded(page, NAME);
  const replacement = onlyUploadOf(
    uploadsSince(await vaultLedger(page), beforeReplace),
    digestOf(THIRD_TEXT),
  );
  expect(replacement).toMatchObject({ action: 'updated', externalId: original.externalId });
  await expect(page.getByTestId('seed-summary')).not.toContainText('waiting on your answer');
});
