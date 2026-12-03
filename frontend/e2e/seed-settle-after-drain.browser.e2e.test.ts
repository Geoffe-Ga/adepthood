import { expect, test } from '@playwright/test';

import { bearer, frontendUrl } from './journalHabitsBrowserSupport';
import {
  chooseFolder,
  clearImportNotices,
  digestOf,
  expectLanded,
  importPosts,
  lane,
  loginVaultOwner,
  openSeedScreen,
  recordRequests,
  registerSeedSpec,
  reviewedPaths,
  startImport,
  uploadCount,
  uploadOf,
  uploadsSince,
  vaultLedger,
  type SentRequest,
} from './seedBrowserSupport';

/**
 * One vault pass when a bulk upload drains, in a real browser (#3773).
 *
 * Documents sent as part of an upload run no longer drive the vault's
 * ontologization ladder inside their own requests. When the app-level queue
 * drains with something landed, the app presses `POST /corpus/import/complete`
 * once with the run's own id, and the server hands one full pass to the vault
 * in its background: classification, then embeddings, eddies and threads --
 * past every stage's window. Jest pins the drain calling the route
 * and the backend suite pins the ladder against doubles; what only the seam
 * can prove is that a real folder's uploads reach the lane's Creek vault with
 * no classification among them, that exactly one classification and every
 * linker stage follow once the run drains, and that the screen says
 * that a large import usually takes until tomorrow and the app can be closed
 * while it goes (#3878), and that it settled after. Then Prompts holds the one
 * notice the server left when the run ended: it counts the documents, opens
 * the Corpus dashboard, and once set aside it stays gone across a reload.
 *
 * The lane's vault does not advertise the batch pipeline by default; the spec
 * switches it on through the vault's own lane control, with its durable jobs
 * held so the settling line can be seen, then releases them. Nothing between
 * the browser and the vault is stubbed.
 *
 * The stored outcome is asserted first, then the wire, then the screen.
 */

const { writeFolder } = registerSeedSpec('adepthood-seed-settle-');

const CLASSIFY_PATH = '/v1/classifications';
const LINKS_PATH = '/v1/links';
const COMPLETE_ROUTE = '/corpus/import/complete';
const SETTLING =
  'Your Corpus is working through what you sent. A large import usually takes until ' +
  "tomorrow. You can close the app; you'll find a note in Prompts when it's done.";
const NOTICES_ROUTE = '/corpus/import/notices';
const SETTLED = "What you've sent has settled into your Corpus.";
/** Generous: the app's reads back off to thirty seconds while the pass runs. */
const SETTLE_TIMEOUT_MS = 90_000;

interface PipelineEntry {
  method: string;
  path: string;
  linkMethod?: string;
}

async function control(name: string): Promise<void> {
  const state = lane();
  const response = await fetch(`${state.vaultUrl}/__lane/${name}`, {
    method: 'POST',
    headers: bearer(state.vaultApiKey),
  });
  expect(response.status).toBe(200);
}

function pipelineCalls(received: readonly PipelineEntry[]): PipelineEntry[] {
  return received.filter((entry) => [CLASSIFY_PATH, LINKS_PATH].includes(entry.path));
}

function completePosts(sent: readonly SentRequest[]): SentRequest[] {
  return sent.filter(
    (entry) => entry.method === 'POST' && new URL(entry.url).pathname === COMPLETE_ROUTE,
  );
}

test.afterEach(async () => {
  await control('disable-pipeline');
});

test('a drained folder is woven into the vault once: one classification, every link stage, then settled and noticed', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const notes: Record<string, string> = {
    'a.md': 'settle sentinel 3773 a: the first note of a bulk upload.\n',
    'b.md': 'settle sentinel 3773 b: the second note of the same run.\n',
  };
  const folder = writeFolder('Settle After Drain 3773', notes);
  const sent = recordRequests(page);
  await loginVaultOwner(page);
  // The lane's vault owner is shared by every seed spec, and each earlier run
  // left it a notice; start from none so this run's one notice is countable.
  await clearImportNotices(page);
  // Advertise the pipeline, with its durable jobs held so the pass stays going.
  await control('enable-pipeline');
  await openSeedScreen(page);

  const before = await vaultLedger(page);
  const pipelineBefore = pipelineCalls(before.received as PipelineEntry[]).length;
  await chooseFolder(page, folder);
  expect(await reviewedPaths(page)).toEqual(['a.md', 'b.md']);
  await startImport(page);
  for (const path of Object.keys(notes)) {
    await expectLanded(page, path);
  }

  // While the classification job is held, the line says the run is settling.
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLING, {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await expect
    .poll(
      async () =>
        pipelineCalls((await vaultLedger(page)).received as PipelineEntry[]).slice(pipelineBefore)
          .length,
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .toBe(1);
  await control('release-pipeline-jobs');
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLED, {
    timeout: SETTLE_TIMEOUT_MS,
  });

  // Stored outcome first: both notes landed once, and after the last of them the
  // vault was asked for one classification and then each linker stage, once.
  const after = await vaultLedger(page);
  const uploads = uploadsSince(after, uploadCount(before));
  expect(uploads).toHaveLength(2);
  for (const content of Object.values(notes)) {
    expect(uploadOf(uploads, digestOf(content)).action).toBe('created');
  }
  const received = after.received as PipelineEntry[];
  const fresh = received.slice(before.received.length);
  const lastUpload = fresh.map((entry) => entry.path).lastIndexOf('/v1/uploads');
  const firstPipeline = fresh.findIndex((entry) =>
    [CLASSIFY_PATH, LINKS_PATH].includes(entry.path),
  );
  expect(firstPipeline).toBeGreaterThan(lastUpload);
  expect(
    pipelineCalls(fresh).map((entry) =>
      entry.path === CLASSIFY_PATH ? 'classify' : entry.linkMethod,
    ),
  ).toEqual(['classify', 'embeddings', 'eddies', 'threads']);

  // Then the wire: one press, for the run every document was sent under.
  const posts = importPosts(sent);
  expect(posts).toHaveLength(2);
  const runs = new Set(
    posts.map((entry) => (JSON.parse(entry.body ?? '{}') as { upload_run?: string }).upload_run),
  );
  expect(runs.size).toBe(1);
  const presses = completePosts(sent);
  expect(presses).toHaveLength(1);
  expect(JSON.parse(presses[0]?.body ?? '{}')).toEqual({ batch_id: [...runs][0], landed: 2 });

  // Then the screen: the queue's own line is gone; only the settled line stays.
  await expect(page.getByTestId('upload-queue-indicator')).toHaveCount(0);

  // The notice the server left when the run ended waits in Prompts (#3878):
  // one, for this run, counting what landed, and it opens the Corpus dashboard.
  const batchId = String([...runs][0]);
  await page.goto(`${frontendUrl()}/prompts`);
  const stack = page.getByTestId('import-notice-stack');
  await expect(page.getByTestId(`import-notice-${batchId}`)).toHaveText(
    /^Your Corpus has worked through the 2 documents you sent on /u,
  );
  await expect(stack.getByText(/^Your Corpus (has worked through|stopped before)/u)).toHaveCount(1);
  await page.getByTestId('import-notice-open').click();
  await expect(page.getByTestId('vault-dashboard-screen')).toBeVisible();

  // Set aside on the server, up to the instant shown: gone, and still gone after a reload.
  await page.goto(`${frontendUrl()}/prompts`);
  await expect(page.getByTestId(`import-notice-${batchId}`)).toBeVisible();
  const dismissed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${NOTICES_ROUTE}/dismiss` &&
      response.request().method() === 'POST',
  );
  await page.getByTestId('import-notice-dismiss').click();
  expect((await dismissed).status()).toBe(204);
  await expect(stack).toHaveCount(0);
  const reread = page.waitForResponse(
    (response) => new URL(response.url()).pathname === NOTICES_ROUTE,
  );
  await page.reload();
  expect(await (await reread).json()).toEqual({ notices: [] });
  await expect(stack).toHaveCount(0);
});

test("a retry's documents get a pass of their own, and the line follows it rather than saying settled at once (#3870)", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const kept = 'retry settle sentinel 3870 a: lands the first time.\n';
  const refused = 'retry settle sentinel 3870 b: refused once, then kept.\n';
  const folder = writeFolder('Settle After Retry 3870', { 'a.md': kept, 'b.md': refused });
  const sent = recordRequests(page);
  await loginVaultOwner(page);
  await control('enable-pipeline');
  await openSeedScreen(page);
  const state = lane();
  const armed = await page.request.post(`${state.vaultUrl}/__lane/fail-upload`, {
    headers: bearer(state.vaultApiKey),
    data: { digest: digestOf(refused) },
  });
  expect(armed.status()).toBe(200);
  const before = await vaultLedger(page);
  const pipelineBefore = pipelineCalls(before.received as PipelineEntry[]).length;
  const classificationsSince = async (): Promise<number> =>
    pipelineCalls((await vaultLedger(page)).received as PipelineEntry[])
      .slice(pipelineBefore)
      .filter((entry) => entry.path === CLASSIFY_PATH).length;

  await chooseFolder(page, folder);
  await startImport(page);
  await expectLanded(page, 'a.md');
  await expect(page.getByTestId('seed-retry-button')).toHaveText('Try that one again');
  // The first drain's pass, held, then let go: the line says it settled.
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLING, {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await expect.poll(classificationsSince, { timeout: SETTLE_TIMEOUT_MS }).toBe(1);
  await control('release-pipeline-jobs');
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLED, {
    timeout: SETTLE_TIMEOUT_MS,
  });

  // Hold the vault's jobs again, then try the refused note again.
  await control('enable-pipeline');
  await page.getByTestId('seed-retry-button').click();
  await expectLanded(page, 'b.md');
  // The retry's drain is a pass of its own: the line says settling while it is held,
  // and the vault is asked for a second classification -- not "settled" at once.
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLING, {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await expect.poll(classificationsSince, { timeout: SETTLE_TIMEOUT_MS }).toBe(2);
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLING);
  await control('release-pipeline-jobs');
  await expect(page.getByTestId('vault-settle-line')).toHaveText(SETTLED, {
    timeout: SETTLE_TIMEOUT_MS,
  });

  // Stored outcome first: both notes are in the vault once each.
  const after = await vaultLedger(page);
  const uploads = uploadsSince(after, uploadCount(before));
  expect(uploads.filter((entry) => entry.digest === digestOf(kept))).toHaveLength(1);
  expect(
    uploads.filter((entry) => entry.digest === digestOf(refused)).map((e) => e.action),
  ).toEqual(['failed', 'created']);
  // Then the wire: every upload kept the run's one id; each drain was pressed once, under its own batch.
  const runs = new Set(
    importPosts(sent).map(
      (entry) => (JSON.parse(entry.body ?? '{}') as { upload_run?: string }).upload_run,
    ),
  );
  expect(runs.size).toBe(1);
  const [run] = [...runs];
  expect(completePosts(sent).map((entry) => JSON.parse(entry.body ?? '{}'))).toEqual([
    { batch_id: run, landed: 1 },
    { batch_id: `${run}-2`, landed: 1 },
  ]);
});
