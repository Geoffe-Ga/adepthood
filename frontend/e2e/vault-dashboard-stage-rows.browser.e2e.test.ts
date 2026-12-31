import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page, type Response } from '@playwright/test';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { loginVaultOwner } from './seedBrowserSupport';
import { passesAsked, stageRows, vaultControl } from './vaultPipelineBrowserSupport';

/**
 * The stage table on "Your Corpus": what has been done with the Corpus, first
 * on the page, one row per stage on one line, and a button on each row short
 * of done that runs just that stage.
 *
 * The lane's vault answers every pass cleanly, so the unfinished rows are
 * arranged in the lane database (`tests.e2e.pipeline_stage_rows`): a
 * classification no model could run (#3817), an embeddings pass that didn't
 * finish, eddies unconfirmed, and threads done in their thousands. Everything
 * after that is the real wire. The vault's batch
 * pipeline is switched on through its own lane control, with its durable
 * classification job held, so "Running" is the server's own answer and not
 * only the screen's guess. One request is held in the browser for a moment --
 * continued unaltered -- so the row can be read between the press and its
 * answer.
 *
 * The arranged classification kept no praxis count, so no "Read for praxis"
 * row stands at first. The lane vault lists contract 0.43 with its pipeline --
 * its `praxis_marked` is the model's alone (#3814) -- and marks one fragment,
 * so once the pressed classification lands, the server keeps that count and
 * the row follows Classified, with no button of its own.
 */

const STAGE_ARTIFACT_DIR = join(__dirname, 'artifacts', 'pipeline-table');
const PHONE = { width: 390, height: 844 } as const;
const SMALL_PHONE = { width: 360, height: 780 } as const;
/** A desktop window, where the type ramp sets every caption larger than a phone's. */
const DESKTOP = { width: 1280, height: 720 } as const;
const HTTP_ACCEPTED = 202;
const HTTP_CONFLICT = 409;
const TOUCH_TARGET_MIN = 44;
/** Sub-pixel slack when comparing two boxes. */
const EDGE_TOLERANCE_PX = 0.5;
/** A box this many line-heights tall holds one line; two lines would be two or more. */
const ONE_LINE_MAX = 1.5;
/** Generous: a going pass is re-read every ten seconds. */
const STAGE_SETTLE_MS = 45_000;
const LADDER = ['classify', 'embeddings', 'eddies', 'threads'] as const;
/** The rows once a classification kept the model's praxis count, in order. */
const WITH_PRAXIS = ['classify', 'praxis', 'embeddings', 'eddies', 'threads'] as const;
/** What the lane vault's classification marked for praxis, as the row says it. */
const PRAXIS_STATUS = '1 marked';
/** What a stage waiting for AI needs, as the screen says it once under the table. */
const WAITING_FOR_AI =
  'Waiting for AI: add your own AI key in Settings, or allow it when you upload.';
type LadderStage = (typeof LADDER)[number];

function stagePress(page: Page, stage: LadderStage): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/vault/pipeline/stages/${stage}/run` &&
      response.request().method() === 'POST',
  );
}

async function openDashboard(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();
}

function statusOf(page: Page, stage: LadderStage): Locator {
  return page.getByTestId(`vault-pass-status-${stage}`);
}

function actionOf(page: Page, stage: LadderStage): Locator {
  return page.getByTestId(`vault-pass-action-${stage}`);
}

/** The font size a status is set in, which the type ramp chooses by window width. */
async function captionSizeOf(status: Locator): Promise<number> {
  return status.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
}

/** Whether an element's words fit its box on one line: nothing wrapped, nothing cut. */
async function fitsOneLine(page: Page, testId: string): Promise<void> {
  const box = await page.getByTestId(testId).evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      cut: element.scrollWidth - element.clientWidth,
      lines: element.getBoundingClientRect().height / Number.parseFloat(style.lineHeight),
    };
  });
  expect(box.cut, `${testId} is cut short`).toBeLessThanOrEqual(0);
  expect(box.lines, `${testId} runs past one line`).toBeLessThan(ONE_LINE_MAX);
}

/** Every row is one line tall: names and statuses whole, and all rows the same height. */
async function expectSingleLineRows(page: Page, stages: readonly string[] = LADDER): Promise<void> {
  const heights: number[] = [];
  for (const stage of stages) {
    await fitsOneLine(page, `vault-pass-name-${stage}`);
    await fitsOneLine(page, `vault-pass-status-${stage}`);
    const row = await page.getByTestId(`vault-pass-${stage}`).boundingBox();
    if (row === null) throw new Error(`the ${stage} row has no box`);
    heights.push(row.height);
  }
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  const table = await page.getByTestId('vault-dashboard-passes').boundingBox();
  if (table === null) throw new Error('the stage table has no box');
  const viewport = page.viewportSize();
  expect(table.x + table.width).toBeLessThanOrEqual(viewport?.width ?? 0);
}

/** Each section, by testID, starts below the one before it on the page. */
async function expectSectionsInOrder(page: Page, testIds: readonly string[]): Promise<void> {
  const tops: number[] = [];
  for (const testId of testIds) {
    const box = await page.getByTestId(testId).boundingBox();
    if (box === null) throw new Error(`the ${testId} section has no box`);
    tops.push(box.y);
  }
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  expect(new Set(tops).size).toBe(tops.length);
}

let arrangedFrom: number | null = null;

test.afterEach(async ({ page }) => {
  await vaultControl(page, 'disable-pipeline');
  if (arrangedFrom !== null) {
    stageRows('clear', ['--from-id', String(arrangedFrom)]);
    arrangedFrom = null;
  }
});

test('a stage row runs just its own stage, reads Running at once, and stays on one line', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(PHONE);
  await loginVaultOwner(page);
  // Arranged first: it closes earlier journeys' upload runs, whose passes the
  // server could otherwise start here the moment the pipeline is on (#3810).
  arrangedFrom = (stageRows('arrange') as { from_id: number }).from_id;
  await vaultControl(page, 'enable-pipeline');
  await openDashboard(page);

  // First on the page, as a table: one row per stage, in pipeline order, with
  // the whole corpus straight after it and both above what came in (#3812).
  const table = page.getByTestId('vault-dashboard-passes');
  await expect(table).toBeVisible();
  await expectSectionsInOrder(page, [
    'vault-dashboard-creek',
    'corpus-totals',
    'vault-dashboard-uploads',
  ]);
  await expect(table.getByRole('row')).toHaveCount(LADDER.length + 1);
  const shown: string[][] = [];
  for (const stage of LADDER) {
    shown.push([
      await page.getByTestId(`vault-pass-name-${stage}`).innerText(),
      await statusOf(page, stage).innerText(),
    ]);
  }
  expect(shown).toEqual([
    ['Classified', 'Awaiting AI'],
    ['Linked by meaning', "Didn't finish"],
    ['Eddies', 'Unknown'],
    ['Threads', 'Done · 13,144 threads'],
  ]);
  // The stage that wrote nothing is no row at all, and no word on the page.
  await expect(page.getByTestId('vault-pass-temporal')).toHaveCount(0);
  await expect(page.getByText('Linked in time')).toHaveCount(0);
  // A stage no model could run says what it needs, in full, and promises no retry.
  const waiting = page.getByTestId('vault-pass-waiting-for-ai');
  await expect(waiting).toHaveText(WAITING_FOR_AI);
  await expect(statusOf(page, 'classify')).toHaveAttribute(
    'aria-label',
    `Classified — ${WAITING_FOR_AI}`,
  );
  await expect(table.getByText(/try again/iu)).toHaveCount(0);
  const waitingBox = await waiting.boundingBox();
  const tableBox = await table.boundingBox();
  if (waitingBox === null || tableBox === null) throw new Error('the waiting line has no box');
  expect(waitingBox.y).toBeGreaterThanOrEqual(tableBox.y + tableBox.height);
  expect(waitingBox.x + waitingBox.width).toBeLessThanOrEqual(PHONE.width);
  await expect(actionOf(page, 'classify')).toHaveText('Retry');
  await expect(actionOf(page, 'embeddings')).toHaveText('Retry');
  await expect(actionOf(page, 'eddies')).toHaveText('Complete');
  await expect(actionOf(page, 'threads')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry: Linked by meaning' })).toBeVisible();
  const target = await actionOf(page, 'classify').boundingBox();
  expect(target?.height).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN);
  await expectSingleLineRows(page);
  mkdirSync(STAGE_ARTIFACT_DIR, { recursive: true });
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-390.png') });
  // A desktop window sets the statuses larger, and each still fits whole. The
  // screen re-renders on the resize, so measure once its type has grown.
  const phoneType = await captionSizeOf(statusOf(page, 'classify'));
  await page.setViewportSize(DESKTOP);
  await expect.poll(() => captionSizeOf(statusOf(page, 'classify'))).toBeGreaterThan(phoneType);
  await expectSingleLineRows(page);
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-1280.png') });
  await page.setViewportSize(PHONE);
  await expect.poll(() => captionSizeOf(statusOf(page, 'classify'))).toBe(phoneType);

  // A stage that reads what an earlier one has not finished says so, and stays as it was.
  const before = (await passesAsked(page)).length;
  const refused = stagePress(page, 'eddies');
  await actionOf(page, 'eddies').click();
  expect((await refused).status()).toBe(HTTP_CONFLICT);
  await expect(page.getByTestId('vault-pass-note')).toHaveText(
    'This step needs an earlier one to finish first.',
  );
  await fitsOneLine(page, 'vault-pass-note');
  await expect(statusOf(page, 'eddies')).toHaveText('Unknown');
  await expect(actionOf(page, 'eddies')).toBeEnabled();
  expect(await passesAsked(page)).toHaveLength(before);

  // Retry on Classified: the row reads Running before the server has answered.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pressRoute = '**/vault/pipeline/stages/classify/run';
  await page.route(pressRoute, async (route) => {
    await held;
    await route.continue();
  });
  const classifyPress = stagePress(page, 'classify');
  await actionOf(page, 'classify').click();
  await expect(statusOf(page, 'classify')).toHaveText('Running');
  await expect(actionOf(page, 'classify')).toHaveCount(0);
  await expect(actionOf(page, 'embeddings')).toBeDisabled();
  await expect(page.getByTestId('vault-pass-note')).toHaveCount(0);
  // Nothing is waiting for AI while its one stage is going again.
  await expect(page.getByTestId('vault-pass-waiting-for-ai')).toHaveCount(0);
  release();
  const started = await classifyPress;
  expect(started.status()).toBe(HTTP_ACCEPTED);
  expect(await started.json()).toEqual({ stage: 'classify', state: 'started' });
  await page.unroute(pressRoute);

  // Stored outcome: the server recorded that one stage going, under its own scope,
  // and the vault was asked for one classification and no linker.
  await expect
    .poll(() => (stageRows('show') as Record<string, { outcome: string }>).classify?.outcome)
    .toBe('attempted');
  expect((stageRows('show') as Record<string, { trigger: string }>).classify?.trigger).toBe(
    'on_demand_stage',
  );
  await expect(statusOf(page, 'classify')).toHaveText('Running');

  // Where there is room for a mark, the running one really turns (#4211), and
  // rests for a person who has asked for less motion.
  await page.setViewportSize(DESKTOP);
  const mark = page.getByTestId('vault-pass-classify').getByTestId('turning-glyph');
  const turnedTo = (): Promise<string> =>
    mark.evaluate((element) => getComputedStyle(element).transform);
  await expect(page.getByTestId('turning-glyph')).toHaveCount(1);
  await expectSingleLineRows(page);
  const resting = await turnedTo();
  await expect.poll(turnedTo).not.toBe(resting);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openDashboard(page);
  await expect(statusOf(page, 'classify')).toHaveText('Running');
  await expect(mark).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize(PHONE);
  await expectSingleLineRows(page);
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-390-running.png') });
  expect((await passesAsked(page)).slice(before)).toEqual([
    expect.objectContaining({ path: '/v1/classifications' }),
  ]);

  // The job finishes: the row shows what was recorded, and nothing was climbed after it.
  await vaultControl(page, 'release-pipeline-jobs');
  await expect(statusOf(page, 'classify')).toHaveText(/^Done/u, { timeout: STAGE_SETTLE_MS });
  await expect(statusOf(page, 'embeddings')).toHaveText("Didn't finish");
  expect((await passesAsked(page)).slice(before)).toHaveLength(1);

  // What the model read for praxis follows Classified: the count it gave, no button.
  const praxis = page.getByTestId('vault-pass-status-praxis');
  await expect(praxis).toHaveText(PRAXIS_STATUS);
  await expect(praxis).toHaveAttribute('aria-label', `Read for praxis ✓ · ${PRAXIS_STATUS}`);
  await expect(table.getByTestId(/^vault-pass-name-/u)).toHaveText([
    'Classified',
    'Read for praxis',
    'Linked by meaning',
    'Eddies',
    'Threads',
  ]);
  await expect(page.getByTestId('vault-pass-action-praxis')).toHaveCount(0);
  await expectSingleLineRows(page, WITH_PRAXIS);
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-390-praxis.png') });
  await page.setViewportSize(DESKTOP);
  await expect.poll(() => captionSizeOf(praxis)).toBeGreaterThan(phoneType);
  await expectSingleLineRows(page, WITH_PRAXIS);
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-1280-praxis.png') });
  await page.setViewportSize(PHONE);
  await expect.poll(() => captionSizeOf(praxis)).toBe(phoneType);

  // Retry on Linked by meaning, then Complete on Eddies, which now has what it reads.
  for (const stage of ['embeddings', 'eddies'] as const) {
    await expect(actionOf(page, stage)).toBeEnabled({ timeout: STAGE_SETTLE_MS });
    const pressed = stagePress(page, stage);
    await actionOf(page, stage).click();
    expect((await pressed).status()).toBe(HTTP_ACCEPTED);
    await expect(statusOf(page, stage)).toHaveText(/^Done/u, { timeout: STAGE_SETTLE_MS });
    await expect(actionOf(page, stage)).toHaveCount(0);
  }
  expect((await passesAsked(page)).slice(before)).toEqual([
    expect.objectContaining({ path: '/v1/classifications' }),
    expect.objectContaining({ path: '/v1/links', linkMethod: 'embeddings' }),
    expect.objectContaining({ path: '/v1/links', linkMethod: 'eddies' }),
  ]);
  const stored = stageRows('show') as Record<string, { outcome: string; trigger: string }>;
  for (const stage of ['classify', 'embeddings', 'eddies'] as const) {
    expect(stored[stage]).toEqual({ outcome: 'completed', trigger: 'on_demand_stage' });
  }
  expect(stored.threads).toEqual({ outcome: 'completed', trigger: 'bulk_import' });
  await expect(statusOf(page, 'threads')).toHaveText('Done · 13,144 threads');
  await expect(actionOf(page, 'threads')).toHaveCount(0);
  await expect(page.getByTestId('vault-pass-waiting-for-ai')).toHaveCount(0);

  // A smaller phone: still one line a row, nothing cut.
  await page.setViewportSize(SMALL_PHONE);
  await expectSingleLineRows(page, WITH_PRAXIS);
  await page.screenshot({ path: join(STAGE_ARTIFACT_DIR, 'pipeline-table-360.png') });
});
