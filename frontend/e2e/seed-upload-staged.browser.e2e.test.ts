import { expect, test, type Page, type Response } from '@playwright/test';

import { backendUrl, bearer } from './journalHabitsBrowserSupport';
import {
  chooseFolder,
  countsLine,
  DEGRADED_LINE_START,
  digestOf,
  expectLanded,
  IMPORT_ROUTE,
  lane,
  loginVaultOwner,
  openSeedScreen,
  registerSeedSpec,
  runRow,
  startImport,
  uploadCount,
  uploadFragments,
  uploadsSince,
  vaultLedger,
  type LedgerUpload,
  type VaultLedger,
} from './seedBrowserSupport';

/**
 * A document sent while the vault is busy is kept to file later, and the row
 * follows it to where it ended (#4006, #4073, #4074).
 *
 * From Creek 0.59 a vault whose classify or link pass holds its content lock
 * keeps an upload and answers `202 staged` with a job id instead of a `503`.
 * The server answers the device `staged` and keeps a pending row, never a
 * receipt; its recovery loop polls `GET /v1/jobs/{job_id}` at 0.59 and writes
 * the receipt the job earned once it ends. The Seed screen, while it holds a
 * staged row and is not sending, reads `GET /vault/pipeline` every thirty
 * seconds and moves the row to the outcome of the receipt written for it.
 *
 * Nothing is faked on adepthood's side of the seam. The lane's Creek vault --
 * the process the server's production `CREEK_VAULT_URL` names -- lists 0.59
 * (`POST /__lane/advertise-upload-staged`) and holds its content lock
 * (`POST /__lane/hold-content-lock`), so the real adapter declares 0.59 and
 * meets a real staged answer. The lock is let go with
 * `POST /__lane/release-content-lock`, and the server's own recovery loop does
 * the rest on its next tick.
 *
 * Deterministic without a sleep. The vault's job stays `queued` until the spec
 * lets go of the lock, so the screen's first read -- the baseline its match is
 * judged against -- is answered before any receipt can exist. The browser's
 * clock is then paused, so the screen reads again only when the spec moves it
 * on, and it is moved on only once the server's own read shows the receipt.
 * Every wait is on a condition: the screen's text, a response, or the receipt.
 *
 * Stored outcome first in each arm, then the wire, then the screen.
 */

const HTTP_ACCEPTED = 202;
const HTTP_OK = 200;
const PIPELINE_ROUTE = '/vault/pipeline';
/** The minor the adapter declares to a vault that stages (Creek 0.59). */
const STAGED_MINOR = '0.59';
/** The screen's `SEED_STAGED_FOLLOW_INTERVAL_MS`: how often a staged run reads its receipts. */
const STAGED_FOLLOW_INTERVAL_MS = 30_000;
/** How far ahead the browser's clock is paused, so the pause never lands in its past. */
const PAUSE_LEAD_MS = 1_000;
/** The recovery loop ticks every thirty seconds; a tick may start just before the release. */
const SETTLE_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 240_000;
/** The upload code the failed arm's job ends with: degraded, as its synchronous twin. */
const FAILED_JOB_CODE = 'invalid_request';

/** The row while the vault holds the document, in the screen's own words. */
const STAGED_LINE = 'Your Corpus was busy, so it kept this one to file as soon as it is free.';
/** The run's staged count, which follows the four counts while the vault holds any. */
const STAGED_COUNT = '1 kept by your Corpus, filed once it is free';

/** One receipt as `GET /vault/pipeline` lists it. */
interface Receipt {
  id: number;
  filename: string;
  destination: string;
  vault_status: string;
  vault_ref: string | null;
}

interface PipelineAnswer {
  recent_uploads: Receipt[];
}

/** One `/v1` arrival with the minor it declared, as the fake records it. */
interface DeclaredArrival extends LedgerUpload {
  declared?: string | null;
  jobId?: string;
}

const { writeFolder } = registerSeedSpec('adepthood-seed-staged-');

async function control(page: Page, name: string, data?: Record<string, string>): Promise<void> {
  const state = lane();
  const answer = await page.request.post(`${state.vaultUrl}/__lane/${name}`, {
    headers: bearer(state.vaultApiKey),
    ...(data === undefined ? {} : { data }),
  });
  expect(answer.status()).toBe(HTTP_OK);
}

test.afterEach(async ({ page }) => {
  // Lists 0.59 no more and lets go of the lock, so no later journey meets either.
  await control(page, 'withdraw-upload-staged');
});

/** The vault owner's own receipts, read through the real route the screen reads. */
async function ownerReceipts(page: Page): Promise<Receipt[]> {
  const state = lane();
  const login = await page.request.post(`${backendUrl()}/auth/login`, {
    data: { email: state.vaultOwnerEmail, password: state.vaultOwnerPassword },
  });
  expect(login.status()).toBe(HTTP_OK);
  const token = ((await login.json()) as { token: string }).token;
  const read = await page.request.get(`${backendUrl()}${PIPELINE_ROUTE}`, {
    headers: bearer(token),
  });
  expect(read.status()).toBe(HTTP_OK);
  return ((await read.json()) as PipelineAnswer).recent_uploads;
}

function isRoute(response: Response, method: string, pathname: string): boolean {
  return response.request().method() === method && new URL(response.url()).pathname === pathname;
}

/** The arrivals since `from` for the note whose bytes digest to `digest`. */
function arrivalsOf(ledger: VaultLedger, from: number, digest: string): DeclaredArrival[] {
  return (ledger.received as DeclaredArrival[])
    .slice(from)
    .filter((entry) => entry.digest === digest);
}

interface StagedNote {
  /** The file's name, which names its row (it sits at the folder's root) and its receipt. */
  filename: string;
  digest: string;
  jobId: string;
  /** How many arrivals the vault had recorded before the note was sent. */
  from: number;
}

/**
 * Send one note while the vault holds its lock, prove it was kept and not
 * filed, and pause the browser's clock once the screen has taken its baseline.
 */
async function stageOneNote(page: Page, folderName: string, filename: string, content: string) {
  const folder = writeFolder(folderName, { [filename]: content });
  const digest = digestOf(content);
  await page.clock.install();
  await loginVaultOwner(page);
  await control(page, 'advertise-upload-staged');
  await control(page, 'hold-content-lock');
  await openSeedScreen(page);
  const before = await vaultLedger(page);
  const from = before.received.length;

  const imported = page.waitForResponse((response) => isRoute(response, 'POST', IMPORT_ROUTE));
  const baseline = page.waitForResponse((response) => isRoute(response, 'GET', PIPELINE_ROUTE));
  await chooseFolder(page, folder);
  await startImport(page);

  // The wire: the server answered the device `staged` -- pending, never stored.
  const answer = await imported;
  expect(answer.status()).toBe(HTTP_ACCEPTED);
  expect(await answer.json()).toMatchObject({
    destination: 'vault',
    stored: false,
    vault_status: 'staged',
    vault_ref: null,
  });

  // The screen: the row says the vault kept it, and the run counts it on its own.
  await expect(runRow(page, filename)).toContainText(STAGED_LINE);
  await expect(page.getByTestId('seed-summary')).toHaveText(`${countsLine({})} · ${STAGED_COUNT}`);

  // The screen's first read is its baseline, answered while no receipt can exist.
  const first = await baseline;
  const held = ((await first.json()) as PipelineAnswer).recent_uploads;
  expect(held.filter((receipt) => receipt.filename === filename)).toEqual([]);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + PAUSE_LEAD_MS);

  // Stored outcome: the vault was sent the note once, at 0.59, and kept it as a
  // job without filing it; the server wrote no receipt for it.
  const ledger = await vaultLedger(page);
  const sent = arrivalsOf(ledger, from, digest);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: '/v1/uploads', action: 'staged', declared: STAGED_MINOR });
  expect(uploadFragments(ledger).filter((fragment) => fragment.digest === digest)).toEqual([]);
  expect(uploadsSince(ledger, uploadCount(before))).toHaveLength(1);
  expect((await ownerReceipts(page)).filter((receipt) => receipt.filename === filename)).toEqual(
    [],
  );
  return { filename, digest, jobId: String(sent[0]?.jobId), from } satisfies StagedNote;
}

/** Wait for the server's recovery loop to write the note's receipt, and answer it. */
async function settledReceipt(page: Page, note: StagedNote): Promise<Receipt> {
  const mine = async (): Promise<Receipt[]> =>
    (await ownerReceipts(page)).filter((receipt) => receipt.filename === note.filename);
  await expect.poll(async () => (await mine()).length, { timeout: SETTLE_TIMEOUT_MS }).toBe(1);
  const [receipt] = await mine();
  if (receipt === undefined) throw new Error('the receipt the server wrote went missing');
  return receipt;
}

/** Every poll of the note's job the server sent, and the minor each declared. */
function jobPolls(ledger: VaultLedger, note: StagedNote): DeclaredArrival[] {
  return (ledger.received as DeclaredArrival[])
    .slice(note.from)
    .filter((entry) => entry.method === 'GET' && entry.path === `/v1/jobs/${note.jobId}`);
}

/** Move the browser's clock one follow interval on, and wait for the read it starts. */
async function readOnce(page: Page): Promise<void> {
  const read = page.waitForResponse((response) => isRoute(response, 'GET', PIPELINE_ROUTE));
  await page.clock.fastForward(STAGED_FOLLOW_INTERVAL_MS);
  expect((await read).status()).toBe(HTTP_OK);
}

test('a note the busy vault kept lands once the vault is free, and its row says so', async ({
  page,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const content = 'staged sentinel 4074: sent while a pass held the lock.\n';
  const note = await stageOneNote(page, 'Staged Lands 4074', 'staged-lands-4074.md', content);

  await control(page, 'release-content-lock', {});
  const receipt = await settledReceipt(page, note);

  // Stored outcome: the job filed the note once, and the server kept the
  // accepted receipt with the vault's ref.
  expect(receipt).toMatchObject({ destination: 'vault', vault_status: 'accepted' });
  const ledger = await vaultLedger(page);
  const fragments = uploadFragments(ledger).filter((fragment) => fragment.digest === note.digest);
  expect(fragments).toHaveLength(1);
  expect(receipt.vault_ref).toBe(fragments[0]?.fragmentId);
  const filed = arrivalsOf(ledger, note.from, note.digest).filter(
    (entry) => entry.method === 'FILE',
  );
  expect(filed).toEqual([expect.objectContaining({ action: 'created', jobId: note.jobId })]);

  // The wire: the server followed the job at 0.59, and never sent the note again.
  const polls = jobPolls(ledger, note);
  expect(polls.length).toBeGreaterThan(0);
  expect(polls.every((poll) => poll.declared === STAGED_MINOR)).toBe(true);
  expect(uploadsSince(ledger, 0).filter((entry) => entry.digest === note.digest)).toHaveLength(1);

  // The screen: its next read finds the receipt, and the row and the counts follow.
  await readOnce(page);
  await expectLanded(page, note.filename);
  await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ landed: 1 }));
});

test('a note whose kept job fails settles as its synchronous twin would, unconfirmed', async ({
  page,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const content = 'staged sentinel 4074: a job the vault could not file.\n';
  const note = await stageOneNote(page, 'Staged Fails 4074', 'staged-fails-4074.md', content);

  await control(page, 'release-content-lock', { failure_code: FAILED_JOB_CODE });
  const receipt = await settledReceipt(page, note);

  // Stored outcome: nothing was filed, and the server kept the degraded
  // receipt the same refusal earns synchronously, with no ref.
  expect(receipt).toMatchObject({
    destination: 'vault',
    vault_status: 'degraded',
    vault_ref: null,
  });
  const ledger = await vaultLedger(page);
  expect(uploadFragments(ledger).filter((fragment) => fragment.digest === note.digest)).toEqual([]);
  const filed = arrivalsOf(ledger, note.from, note.digest).filter(
    (entry) => entry.method === 'FILE',
  );
  expect(filed).toEqual([expect.objectContaining({ action: 'failed', jobId: note.jobId })]);

  // The wire: followed at 0.59, so the job's upload code was served to it.
  const polls = jobPolls(ledger, note);
  expect(polls.length).toBeGreaterThan(0);
  expect(polls.every((poll) => poll.declared === STAGED_MINOR)).toBe(true);

  // The screen: the row says it could not be confirmed, counted failed, no longer kept.
  await readOnce(page);
  await expect(runRow(page, note.filename)).toContainText(DEGRADED_LINE_START);
  await expect(page.getByTestId('seed-summary')).toHaveText(countsLine({ failed: 1 }));
});
