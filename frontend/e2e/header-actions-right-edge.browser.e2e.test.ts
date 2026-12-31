import { expect, test, type Page } from '@playwright/test';

import { frontendUrl, signUp } from './journalHabitsBrowserSupport';

/**
 * Send feedback and the settings gear end at the bar's right edge, at every
 * width. The header caps its title's width at the window it last measured, so
 * in a window made wider the title stopped growing and the space it no longer
 * took fell to the right of the gear, leaving it two thirds of the way across.
 */
const HEIGHT = 800;
const NARROW = 390;
const START = 900;
const WIDE = 1470;
/** The gear keeps the bar's own small margin, and nothing more. */
const EDGE_ROOM = 16;

async function roomRightOfGear(page: Page): Promise<number> {
  const gear = page.getByTestId('open-settings-button').filter({ visible: true });
  await expect(gear).toBeVisible();
  const box = await gear.boundingBox();
  const width = page.viewportSize()?.width ?? 0;
  return box === null ? Number.POSITIVE_INFINITY : width - (box.x + box.width);
}

async function expectGearAtTheEdge(page: Page, where: string): Promise<void> {
  await expect
    .poll(() => roomRightOfGear(page), { message: `${where}: room right of the gear` })
    .toBeLessThanOrEqual(EDGE_ROOM);
  expect(await roomRightOfGear(page), `${where}: the gear stays on screen`).toBeGreaterThanOrEqual(
    0,
  );
}

test('the settings gear sits at the right edge of the bar', async ({ page }) => {
  await page.setViewportSize({ width: START, height: HEIGHT });
  await signUp(page, 'header-edge');
  for (const width of [START, WIDE, NARROW, WIDE]) {
    await page.setViewportSize({ width, height: HEIGHT });
    await expectGearAtTheEdge(page, `Journal resized to ${String(width)}`);
  }
  await page.goto(frontendUrl());
  await expectGearAtTheEdge(page, `Journal opened at ${String(WIDE)}`);
});
