import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  openPrompts,
  reachReturnEligibility,
  readReturnState,
  showProgramProgress,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';

/**
 * Begin again at Beige (#3952): a finished Return's card relaunches the course
 * at stage 1 of the SAME cycle, after one confirm, on a real account.
 *
 * Jest pins the card, the confirm and ``useMettaReturn.relaunch`` against a
 * mocked API, and the backend suites pin ``POST /metta-return/arc/relaunch``
 * with an in-process client. Neither knows whether the button the person sees
 * reaches the route, whether a cancelled confirm truly moves nothing, or
 * whether the Map — read from the app's own stage store, not a reload — moves
 * with the server. That stitch is this spec. Every move is read back out of
 * band.
 *
 * Five weeks cannot pass in a test, so the running arc is finished on the
 * lane's throwaway database (``tests.e2e.return_arc``), exactly as the program
 * anchor is rewound: the only thing faked is the passage of time.
 */

const OK = 200;
const CREATED = 201;
const RELAUNCH_ROUTE = '/metta-return/arc/relaunch';
const PHONE = { width: 390, height: 844 };
/** The journal's reading measure (`journalLayout.pageMaxWidth`), which the confirm never exceeds. */
const READING_MEASURE = 680;
/** The eligibility arrange carries the account well past this stage. */
const SECOND_STAGE = 2;
/** The Map's position line once the course stands on Beige again. */
const ON_BEIGE = /^Stage 1 of 10 · Week 1/u;

const artifacts = join(process.cwd(), 'e2e/artifacts/return-relaunch-3952');

async function shoot(target: Locator | Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

/** A signed-in account standing at a finished Return, and its token. */
async function finishedReturn(
  page: Page,
  prefix: string,
): Promise<{ email: string; token: string }> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  const started = await page.request.post(`${backendUrl()}/metta-return/arc`, {
    headers: bearer(token),
  });
  expect(started.status()).toBe(CREATED);
  runBackendModule('tests.e2e.return_arc', ['finish', '--email', email]);
  expect((await readReturnState(page.request, token)).arc).toEqual(
    expect.objectContaining({ complete: true }),
  );
  return { email, token };
}

/**
 * Move to the Map through the app's own drawer, so its stage store is the
 * witness. The drawer's button is named for the screen it opens from: the
 * Journal shelf, or the Prompts the finished card sits on.
 */
async function openMapInApp(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Open (Journal|Prompts) menu$/u }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open Map menu' })).toBeVisible();
}

async function backToPrompts(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open Map menu' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Journal', exact: true }).click();
  await openPrompts(page);
}

test('a finished Return begins the same cycle again at Beige after its confirm', async ({
  page,
}) => {
  const { email, token } = await finishedReturn(page, 'return-relaunch');
  const before = showProgramProgress(email);
  expect(before.current_stage).toBeGreaterThan(SECOND_STAGE);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === RELAUNCH_ROUTE) {
      sent.push(RELAUNCH_ROUTE);
    }
  });

  // The Map, loaded into the store before the relaunch, stands past Beige.
  await page.reload();
  await openMapInApp(page);
  const position = page.getByTestId('journey-read');
  await expect(position).toContainText(`Stage ${String(before.current_stage)} of 10`);
  await backToPrompts(page);

  const card = page.getByTestId('return-completion-card');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('return-completion-relaunch')).toHaveText('Begin again at Beige');
  await expect(card.getByTestId('return-completion-leave')).toHaveText('Set it down');
  await shoot(card, 'completion-card-1280.png');

  // Asking opens the confirm; "Not yet" sends nothing and the Return stays finished.
  await card.getByTestId('return-completion-relaunch').click();
  const confirm = page.getByTestId('return-relaunch-confirm-card');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('heading')).toHaveText('Begin again at Beige?');
  const box = await confirm.boundingBox();
  if (box === null) throw new Error('the confirm did not render');
  expect(box.width).toBeLessThanOrEqual(READING_MEASURE);
  await shoot(page, 'relaunch-confirm-1280.png');
  await page.getByTestId('return-relaunch-confirm-cancel').click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toEqual([]);
  expect((await readReturnState(page.request, token)).arc).toEqual(
    expect.objectContaining({ complete: true }),
  );

  await card.getByTestId('return-completion-relaunch').click();
  const [answered] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === RELAUNCH_ROUTE,
    ),
    page.getByTestId('return-relaunch-confirm-accept').click(),
  ]);
  expect(answered.status()).toBe(OK);
  await expect(card).toHaveCount(0);
  await expect(confirm).toHaveCount(0);
  expect(sent).toEqual([RELAUNCH_ROUTE]);

  // The server: Beige of the same cycle, nothing reached is forgotten, the arc set down.
  const after = showProgramProgress(email);
  expect(after.current_stage).toBe(1);
  expect(after.completed_stages).toEqual([]);
  expect(after.cycle_number).toBe(before.cycle_number);
  expect(after.highest_stage_reached).toBe(before.highest_stage_reached);
  expect(Date.parse(after.program_started_at)).toBeGreaterThan(
    Date.parse(before.program_started_at),
  );
  expect((await readReturnState(page.request, token)).arc).toBeNull();

  // The app's own store moved with it, no reload: the Map stands on Beige again,
  // and the stages already reached stay open rather than counting down afresh.
  await openMapInApp(page);
  await expect(position).toHaveText(ON_BEIGE);
  await expect(page.getByTestId(`stage-unlock-${SECOND_STAGE}`)).toHaveCount(0);
  await shoot(page, 'map-after-relaunch-1280.png');
});

test('on a phone the finished card and its confirm fit the screen', async ({ page }) => {
  await finishedReturn(page, 'return-relaunch-phone');
  await page.setViewportSize(PHONE);
  await page.reload();
  await openPrompts(page);

  const card = page.getByTestId('return-completion-card');
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();
  for (const id of ['return-completion-relaunch', 'return-completion-leave']) {
    const button = await card.getByTestId(id).boundingBox();
    if (button === null) throw new Error(`${id} did not render`);
    expect(button.x + button.width).toBeLessThanOrEqual(PHONE.width);
  }
  await shoot(card, 'completion-card-390.png');

  await card.getByTestId('return-completion-relaunch').click();
  const confirm = page.getByTestId('return-relaunch-confirm-card');
  await expect(confirm).toBeVisible();
  const box = await confirm.boundingBox();
  if (box === null) throw new Error('the confirm did not render');
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await shoot(page, 'relaunch-confirm-390.png');
});
