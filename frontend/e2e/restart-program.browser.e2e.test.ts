import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  frontendUrl,
  reachReturnEligibility,
  readReturnState,
  showProgramProgress,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * Restart the program (#3954): anyone, at any stage, begins this cycle again
 * at Beige today from Settings, after one confirm, and is handed straight to
 * Energy Scaffolding.
 *
 * Jest pins the row, the confirm, ``useRestartProgram`` and the stage service
 * against mocks, and the backend suites pin ``POST /stages/restart`` in
 * process. Neither knows whether the Settings row reaches the route on a real
 * account, whether a cancelled confirm truly moves nothing, whether a running
 * Return is set down with it, or whether the hand-off really opens Energy
 * Scaffolding and the Map reads Beige without a reload. That stitch is this
 * spec; every server move is read back out of band.
 */

const OK = 200;
const CREATED = 201;
const RESTART_ROUTE = '/stages/restart';
const PHONE = { width: 390, height: 844 };
/** The journal's reading measure (`journalLayout.pageMaxWidth`), which the confirm never exceeds. */
const READING_MEASURE = 680;
/** The Map's position line once the course stands on Beige again. */
const ON_BEIGE = /^Stage 1 of 10 · Week 1/u;

const artifacts = join(process.cwd(), 'e2e/artifacts/restart-program-3954');

async function shoot(target: Locator | Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

async function openRestartRow(page: Page): Promise<Locator> {
  await page.goto(`${frontendUrl()}/settings`);
  const row = page.getByTestId('settings-row-restart');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  return row;
}

test('a Restart mid-Return begins again at Beige and opens Energy Scaffolding', async ({
  page,
}) => {
  const email = await signUp(page, 'restart-program');
  const token = await tokenFor(page.request, email);
  // Well into the program, with a Return running, so both have something to reset.
  await reachReturnEligibility(page.request, token, email);
  const started = await page.request.post(`${backendUrl()}/metta-return/arc`, {
    headers: bearer(token),
  });
  expect(started.status()).toBe(CREATED);
  const before = showProgramProgress(email);
  expect(before.current_stage).toBeGreaterThan(1);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === RESTART_ROUTE) {
      sent.push(RESTART_ROUTE);
    }
  });

  const row = await openRestartRow(page);
  await expect(row).toContainText('Restart the program');
  await shoot(page.getByTestId('settings-group-account'), 'settings-account-1280.png');

  // Asking opens the confirm; "Not now" sends nothing.
  await row.click();
  const confirm = page.getByTestId('restart-program-confirm-card');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('heading')).toHaveText('Restart at Beige?');
  const box = await confirm.boundingBox();
  if (box === null) throw new Error('the confirm did not render');
  expect(box.width).toBeLessThanOrEqual(READING_MEASURE);
  await shoot(page, 'restart-confirm-1280.png');
  await page.getByTestId('restart-program-confirm-cancel').click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toEqual([]);
  expect(showProgramProgress(email).current_stage).toBe(before.current_stage);

  await row.click();
  const [answered] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === RESTART_ROUTE,
    ),
    page.getByTestId('restart-program-confirm-accept').click(),
  ]);
  expect(answered.status()).toBe(OK);
  expect(sent).toEqual([RESTART_ROUTE]);

  // Straight on to Energy Scaffolding, for the new pass.
  const scaffolding = page.getByTestId('onboarding-modal-content');
  await expect(scaffolding).toBeVisible();
  await shoot(page, 'energy-scaffolding-after-restart-1280.png');

  // The server: Beige of the same cycle, nothing reached forgotten, the Return set down.
  const after = showProgramProgress(email);
  expect(after.current_stage).toBe(1);
  expect(after.completed_stages).toEqual([]);
  expect(after.cycle_number).toBe(before.cycle_number);
  expect(after.highest_stage_reached).toBe(before.highest_stage_reached);
  expect(Date.parse(after.program_started_at)).toBeGreaterThan(
    Date.parse(before.program_started_at),
  );
  expect((await readReturnState(page.request, token)).arc).toBeNull();
  const passes = await page.request.get(`${backendUrl()}/progress/overview`, {
    headers: bearer(token),
  });
  expect(passes.status()).toBe(OK);
  const overview = (await passes.json()) as {
    arc: { passes?: Array<{ origin: string; state: string }> };
  };
  expect(overview.arc.passes?.find((pass) => pass.state === 'live')?.origin).toBe('restart');

  // Set the scaffolding aside and find the Map on Beige, from the app's own store.
  await page.getByTestId('onboarding-close').click();
  await page.getByTestId('discard-exit').click();
  await expect(scaffolding).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Habits menu' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Map', exact: true }).click();
  await expect(page.getByTestId('journey-read')).toHaveText(ON_BEIGE);
  await shoot(page, 'map-after-restart-1280.png');
});

test('on a phone the Restart row and its confirm fit the screen', async ({ page }) => {
  await signUp(page, 'restart-program-phone');
  await page.setViewportSize(PHONE);
  const row = await openRestartRow(page);
  const rowBox = await row.boundingBox();
  if (rowBox === null) throw new Error('the Restart row did not render');
  expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(PHONE.width);
  await shoot(page.getByTestId('settings-group-account'), 'settings-account-390.png');

  await row.click();
  const confirm = page.getByTestId('restart-program-confirm-card');
  await expect(confirm).toBeVisible();
  const box = await confirm.boundingBox();
  if (box === null) throw new Error('the confirm did not render');
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await shoot(page, 'restart-confirm-390.png');
});
