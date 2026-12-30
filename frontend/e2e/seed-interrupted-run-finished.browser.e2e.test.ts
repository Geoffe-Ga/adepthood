import { expect, test, type Route } from '@playwright/test';

import { bearer, frontendUrl } from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';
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
  startImport,
  uploadCount,
  uploadOf,
  uploadsSince,
  vaultLedger,
} from './seedBrowserSupport';

/**
 * A Seed run the client never finished is finished by the server (#3810, #4004).
 *
 * Someone brings in a folder and leaves before the app presses
 * `POST /corpus/import/complete` -- a closed tab, an app switch, a reload. The
 * documents landed, but a document of an upload run drives no inline pass, so
 * without the press nothing would classify or link them. The recovery loop's
 * sweep (`backend/src/services/upload_run_sweep.py`) finds a run whose newest
 * receipt is older than its ten-minute idle window and starts the same one
 * pass the press would have.
 *
 * Here the press never reaches the server: the browser drops it, every
 * attempt, which is what a page that went away does. Ten minutes cannot be
 * waited out in a lane, so `tests.e2e.upload_run_age` moves this run's
 * receipts back past the window -- the one thing the passing minutes would
 * have done -- and the live server's own recovery loop does the rest on its
 * next tick. Nothing between the browser, the server and the vault is stubbed.
 *
 * The stored outcome is asserted first, then the wire, then the screen.
 */

const { writeFolder } = registerSeedSpec('adepthood-seed-interrupted-');

const AGE_HELPER = 'tests.e2e.upload_run_age';
const CLASSIFY_PATH = '/v1/classifications';
const LINKS_PATH = '/v1/links';
const COMPLETE_ROUTE = '**/corpus/import/complete**';
/** The recovery loop ticks every thirty seconds; the pass then runs in full. */
const SWEEP_TIMEOUT_MS = 120_000;

interface PipelineEntry {
  method: string;
  path: string;
  linkMethod?: string;
}

interface StoredRun {
  run: { landed: number; state: string } | null;
}

async function control(name: string): Promise<void> {
  const state = lane();
  const response = await fetch(`${state.vaultUrl}/__lane/${name}`, {
    method: 'POST',
    headers: bearer(state.vaultApiKey),
  });
  expect(response.status).toBe(200);
}

function uploadRun(command: 'age' | 'show', run: string): unknown {
  return JSON.parse(
    runBackendModule(AGE_HELPER, [command, '--email', lane().vaultOwnerEmail, '--run', run]),
  );
}

function storedRun(run: string): StoredRun['run'] {
  return (uploadRun('show', run) as StoredRun).run;
}

function pipelineCalls(received: readonly PipelineEntry[]): PipelineEntry[] {
  return received.filter((entry) => [CLASSIFY_PATH, LINKS_PATH].includes(entry.path));
}

test.afterEach(async () => {
  await control('disable-pipeline');
});

test('a run the client left before pressing is finished by the server once it goes quiet', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const notes: Record<string, string> = {
    'a.md': 'interrupted sentinel 4004 a: the first note of a run left midway.\n',
    'b.md': 'interrupted sentinel 4004 b: the second note of the same run.\n',
  };
  const folder = writeFolder('Interrupted Run 4004', notes);
  const sent = recordRequests(page);
  // The page that would have pressed is gone: no press ever reaches the server.
  const dropped: string[] = [];
  await page.route(COMPLETE_ROUTE, async (route: Route) => {
    dropped.push(route.request().url());
    await route.abort('connectionclosed');
  });
  await loginVaultOwner(page);
  await clearImportNotices(page);
  // Advertise the pipeline and let its jobs run as soon as they are asked for.
  await control('enable-pipeline');
  await control('release-pipeline-jobs');
  await openSeedScreen(page);

  const before = await vaultLedger(page);
  const pipelineBefore = pipelineCalls(before.received as PipelineEntry[]).length;
  await chooseFolder(page, folder);
  await startImport(page);
  for (const path of Object.keys(notes)) {
    await expectLanded(page, path);
  }
  await expect.poll(() => dropped.length, { timeout: SWEEP_TIMEOUT_MS }).toBeGreaterThan(0);

  const runs = new Set(
    importPosts(sent).map(
      (entry) => (JSON.parse(entry.body ?? '{}') as { upload_run?: string }).upload_run,
    ),
  );
  expect(runs.size).toBe(1);
  const run = String([...runs][0]);

  // Before the run goes quiet nothing has started it, and the vault was asked for no pass.
  expect(storedRun(run)).toBeNull();
  expect(
    pipelineCalls((await vaultLedger(page)).received as PipelineEntry[]).slice(pipelineBefore),
  ).toEqual([]);

  // The minutes pass; the live recovery loop finds the run and finishes it.
  expect(uploadRun('age', run)).toEqual({ aged: 2 });
  await expect
    .poll(() => storedRun(run), { timeout: SWEEP_TIMEOUT_MS })
    .toEqual({ landed: 2, state: 'completed' });

  // Stored outcome first: both notes landed once, and after the last of them the
  // vault was asked for one classification and then each linker stage, once.
  const after = await vaultLedger(page);
  const uploads = uploadsSince(after, uploadCount(before));
  expect(uploads).toHaveLength(2);
  for (const content of Object.values(notes)) {
    expect(uploadOf(uploads, digestOf(content)).action).toBe('created');
  }
  const fresh = (after.received as PipelineEntry[]).slice(before.received.length);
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

  // Then the wire: the browser tried to press and every attempt was dropped.
  expect(dropped.every((url) => new URL(url).pathname === '/corpus/import/complete')).toBe(true);

  // Then the screen: a fresh visit finds the server's notice for this run in Prompts.
  await page.unroute(COMPLETE_ROUTE);
  await page.goto(`${frontendUrl()}/prompts`);
  await expect(page.getByTestId(`import-notice-${run}`)).toHaveText(
    /^Your Corpus has worked through the 2 documents you sent on /u,
  );
  await page.getByTestId('import-notice-open').click();
  await expect(page.getByTestId('vault-dashboard-screen')).toBeVisible();
});
