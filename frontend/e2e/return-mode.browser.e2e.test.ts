import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  frontendUrl,
  reachReturnEligibility,
  readReturnState,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * Return mode, chosen on purpose (#3950): the Settings switch and the Map's
 * Return entry begin and leave a Return through their confirms, on a real
 * account, with no contraction ever observed.
 *
 * Jest pins the switch, the entry and ``useReturnMode`` against a mocked hook.
 * None of that knows whether the switch's begin and leave reach
 * ``/metta-return/arc`` on a real account, whether a cancelled confirm truly
 * sends nothing, or whether the Map and Settings — two screens reading one
 * Return state — agree once one of them has moved it. That stitch is this spec.
 * Every move is read back from the server out of band.
 */

const PHONE = { width: 390, height: 844 };
const WEEK_ONE = 'Week 1 · Coming home to steady ground';
const ARC_ROUTE = /\/metta-return\/arc(?:\/leave)?$/u;
/** The journal's reading measure (`journalLayout.pageMaxWidth`), which neither confirm exceeds. */
const READING_MEASURE = 680;

const artifacts = join(process.cwd(), 'e2e/artifacts/return-mode-3950');

async function shoot(target: Locator | Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

/** A signed-in account the Return is open to, its token, and every arc request it makes. */
async function eligibleAccount(
  page: Page,
  prefix: string,
): Promise<{ token: string; sent: string[] }> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && ARC_ROUTE.test(new URL(request.url()).pathname)) {
      sent.push(new URL(request.url()).pathname);
    }
  });
  return { token, sent };
}

/** The Return mode switch's native checkbox, which carries its state on web. */
function returnSwitch(page: Page): Locator {
  return page.getByTestId('return-mode-toggle').getByRole('switch');
}

/** On wide web a confirm holds to the reading measure rather than the window. */
async function expectReadingMeasure(card: Locator): Promise<void> {
  const box = await card.boundingBox();
  if (box === null) throw new Error('the confirm did not render');
  expect(box.width).toBeLessThanOrEqual(READING_MEASURE);
}

async function openSettings(page: Page): Promise<Locator> {
  await page.goto(`${frontendUrl()}/settings`);
  const row = page.getByTestId('return-mode-row');
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  return row;
}

test('the Settings switch begins a Return after its confirm and leaves after its own', async ({
  page,
}) => {
  const { token, sent } = await eligibleAccount(page, 'return-mode-settings');
  const row = await openSettings(page);
  await expect(returnSwitch(page)).not.toBeChecked();
  await expect(returnSwitch(page)).toBeEnabled();
  await expect(page.getByTestId('return-mode-caption')).toHaveText(
    'Five weeks of loving-kindness, one focus each week. Pause or leave anytime.',
  );
  await shoot(row, 'settings-off-1280.png');

  // Turning it on only asks; "Not yet" sends nothing and leaves it off.
  await returnSwitch(page).click();
  const confirm = page.getByTestId('contraction-return-confirm-card');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByTestId('contraction-return-week-5')).toHaveText(
    '5. The circle without an edge',
  );
  await expectReadingMeasure(confirm);
  await shoot(page, 'settings-begin-confirm-1280.png');
  await page.getByTestId('contraction-return-confirm-cancel').click();
  await expect(confirm).toHaveCount(0);
  await expect(returnSwitch(page)).not.toBeChecked();
  expect(sent).toEqual([]);
  expect((await readReturnState(page.request, token)).arc).toBeNull();

  await returnSwitch(page).click();
  await page.getByTestId('contraction-return-confirm-accept').click();
  await expect(returnSwitch(page)).toBeChecked();
  await expect(page.getByTestId('return-mode-caption')).toHaveText(WEEK_ONE);
  expect((await readReturnState(page.request, token)).arc).toEqual(
    expect.objectContaining({ week: 1, focus: 'self' }),
  );
  await shoot(row, 'settings-on-1280.png');

  // Turning it off asks too, naming the week it would end; staying sends nothing.
  await returnSwitch(page).click();
  const leave = page.getByTestId('return-leave-confirm-card');
  await expect(leave).toBeVisible();
  await expect(leave.getByTestId('return-leave-confirm-place')).toHaveText(WEEK_ONE);
  await expectReadingMeasure(leave);
  await shoot(page, 'settings-leave-confirm-1280.png');
  await page.getByTestId('return-leave-confirm-cancel').click();
  await expect(leave).toHaveCount(0);
  await expect(returnSwitch(page)).toBeChecked();
  expect(sent).toEqual(['/metta-return/arc']);

  await returnSwitch(page).click();
  await page.getByTestId('return-leave-confirm-accept').click();
  await expect(returnSwitch(page)).not.toBeChecked();
  expect(sent).toEqual(['/metta-return/arc', '/metta-return/arc/leave']);
  expect((await readReturnState(page.request, token)).arc).toBeNull();

  await page.setViewportSize(PHONE);
  await row.scrollIntoViewIfNeeded();
  await shoot(row, 'settings-off-390.png');
  const box = await row.boundingBox();
  if (box === null) throw new Error('the Return mode row did not render');
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
});

/** Open the Map's side drawer, where the Return sits under Stats and progress. */
async function openMapDrawer(page: Page): Promise<Locator> {
  await page.goto(`${frontendUrl()}/map`);
  await page.getByRole('button', { name: 'Open Map menu' }).click();
  const drawer = page.getByTestId('screen-drawer-panel');
  await expect(drawer.getByTestId('map-progress-door')).toBeVisible();
  return drawer;
}

/** Assert the Return row sits directly under the Stats and progress row. */
async function expectUnderStats(drawer: Locator, entry: Locator): Promise<void> {
  const stats = await drawer.getByTestId('map-progress-door').boundingBox();
  const row = await entry.boundingBox();
  const divider = await drawer.getByTestId('map-progress-door-divider').boundingBox();
  if (stats === null || row === null || divider === null) throw new Error('drawer rows missing');
  expect(row.y).toBeGreaterThanOrEqual(stats.y + stats.height);
  expect(divider.y).toBeGreaterThanOrEqual(row.y + row.height);
}

test('the Map drawer begins a Return under Stats and progress, and Settings agrees', async ({
  page,
}) => {
  const { token } = await eligibleAccount(page, 'return-mode-map');
  const drawer = await openMapDrawer(page);
  const entry = drawer.getByTestId('map-return');
  await expect(entry.getByTestId('map-return-icon')).toBeVisible();
  await expect(entry.getByTestId('map-return-begin')).toHaveText('Begin a Return');
  await expectUnderStats(drawer, entry);
  await shoot(drawer, 'map-drawer-open-1280.png');
  // The Return no longer waits at the bottom of the Map itself.
  await expect(page.getByTestId('map-scroll').getByTestId('map-return')).toHaveCount(0);

  await entry.getByTestId('map-return-begin').click();
  await page.getByTestId('contraction-return-confirm-accept').click();
  await expect(entry.getByTestId('map-return-week')).toHaveText(WEEK_ONE);
  await expect(entry.getByTestId('map-return-begin')).toHaveCount(0);
  expect((await readReturnState(page.request, token)).arc).toEqual(
    expect.objectContaining({ week: 1 }),
  );
  await shoot(drawer, 'map-drawer-running-1280.png');

  await openSettings(page);
  await expect(returnSwitch(page)).toBeChecked();
  await expect(page.getByTestId('return-mode-caption')).toHaveText(WEEK_ONE);

  await page.setViewportSize(PHONE);
  const phoneDrawer = await openMapDrawer(page);
  const phoneEntry = phoneDrawer.getByTestId('map-return');
  await expect(phoneEntry.getByTestId('map-return-week')).toHaveText(WEEK_ONE);
  await expectUnderStats(phoneDrawer, phoneEntry);
  await shoot(phoneDrawer, 'map-drawer-running-390.png');
});

test('before Blue the switch is shut with its reason, and the Map offers nothing', async ({
  page,
}) => {
  await signUp(page, 'return-mode-closed');
  const row = await openSettings(page);
  await expect(returnSwitch(page)).toBeDisabled();
  await expect(page.getByTestId('return-mode-caption')).toHaveText(
    'The Return opens once you have passed through Blue. Until then this stays off.',
  );
  await shoot(row, 'settings-closed-1280.png');
  const drawer = await openMapDrawer(page);
  await expect(drawer.getByTestId('map-return')).toHaveCount(0);
});
