import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';

/**
 * Linking a Workshop account from Settings (#4058, ADR 0016): the row opens the
 * Workshop's own sign-in in its own window, comes back linked, and unlinks after
 * one question. A linked account also gets Habit Goblin's switch (#4186), which
 * the server has to offer, keep, and drop with the link.
 *
 * Jest pins the row and its hook against mocks, and the backend suites pin the
 * code exchange in process. Neither can tell whether a real window comes back to
 * the page that opened it, or whether the secret the browser made is the one the
 * server presents. That stitch is this spec. The Workshop is the lane's stand-in
 * issuer (`backend/tests/support/clerk_stand_in.py`), which checks the code, its
 * secret and its return address, and signs with a real key; it is not Clerk.
 */

const OK = 200;
const LINK_ROUTE = '/auth/workshop-link';
const ROW = 'settings-row-workshop';
const HABIT_GOBLIN = 'settings-row-habit-goblin';
const HABIT_GOBLIN_ON = 'On. Turn it off and it stops right away. Your habits stay here.';
const NEIGHBOUR = 'settings-row-timezone';
const UNLINKED = 'Link the account you use for the Workshop, and you can sign in here with it too.';
const LINKED = 'Linked. You can sign in here with it too.';
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
] as const;

const artifacts = join(process.cwd(), 'e2e/artifacts/settings-workshop-link-4058');

async function shoot(target: Locator | Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

async function openRow(page: Page): Promise<Locator> {
  await page.goto(`${frontendUrl()}/settings`);
  const row = page.getByTestId(ROW);
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  return row;
}

/** Press the row and wait for the Workshop's window. */
async function openWorkshop(page: Page, row: Locator): Promise<Page> {
  const [workshop] = await Promise.all([page.waitForEvent('popup'), row.click()]);
  await expect(workshop.getByRole('heading')).toHaveText('Workshop stand-in');
  return workshop;
}

/** Press the row, sign in at the Workshop, and come back linked. */
async function linkThrough(page: Page, row: Locator): Promise<void> {
  const workshop = await openWorkshop(page, row);
  await Promise.all([
    workshop.waitForEvent('close'),
    workshop.getByRole('link', { name: 'Sign in' }).click(),
  ]);
  await expect(row).toContainText(LINKED);
}

/** Habit Goblin's switch: the native control, which holds the role, focus and state. */
function habitGoblinSwitch(page: Page): Locator {
  return page.getByRole('switch', { name: 'Habit Goblin' });
}

interface Held {
  linked: boolean;
  habits: { available: boolean; allowed: boolean };
}

/** What the server holds, read past the page. */
async function held(page: Page, token: string): Promise<Held> {
  const answer = await page.request.get(`${backendUrl()}${LINK_ROUTE}`, {
    headers: bearer(token),
  });
  expect(answer.status()).toBe(OK);
  return (await answer.json()) as Held;
}

async function isLinked(page: Page, token: string): Promise<boolean> {
  return (await held(page, token)).linked;
}

async function habitsAllowed(page: Page, token: string): Promise<boolean> {
  return (await held(page, token)).habits.allowed;
}

/** How a row is laid out and set, relative to its own box. */
async function anatomy(row: Locator): Promise<unknown> {
  return row.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const [icon, words, chevron] = [...element.children].map((child) => {
      const at = child.getBoundingClientRect();
      return { left: at.left - box.left, right: box.right - at.right, width: at.width };
    });
    const lines = [...element.querySelectorAll('div[dir="auto"]')].map((line) => {
      const style = getComputedStyle(line);
      return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color];
    });
    const style = getComputedStyle(element);
    return {
      left: box.left,
      width: box.width,
      padding: [style.paddingTop, style.paddingBottom],
      rule: [style.borderBottomWidth, style.borderBottomColor],
      icon,
      words,
      chevron,
      lines,
    };
  });
}

test('linking opens the Workshop and comes back linked, and unlinking asks once', async ({
  page,
}) => {
  const token = await tokenFor(page.request, await signUp(page, 'workshop-link'));
  const row = await openRow(page);
  await expect(row).toContainText(UNLINKED);

  // Turning back on the Workshop's page is a choice: nothing linked, nothing said.
  const declined = await openWorkshop(page, row);
  await expect(row).toContainText('Linking. Finish signing in to the Workshop.');
  await Promise.all([
    declined.waitForEvent('close'),
    declined.getByRole('link', { name: 'Cancel' }).click(),
  ]);
  await expect(row).toContainText(UNLINKED);
  await expect(page.getByTestId('workshop-link-error')).toHaveCount(0);
  expect(await isLinked(page, token)).toBe(false);

  await linkThrough(page, row);
  expect(await isLinked(page, token)).toBe(true);

  // Still linked after a reload, so it was the server that said so.
  await openRow(page);
  await expect(row).toContainText(LINKED);

  await row.click();
  const confirm = page.getByTestId('workshop-unlink-confirm-card');
  await expect(confirm.getByRole('heading')).toHaveText('Unlink your Workshop account?');
  await page.getByTestId('workshop-unlink-confirm-cancel').click();
  await expect(confirm).toHaveCount(0);
  expect(await isLinked(page, token)).toBe(true);

  await row.click();
  await page.getByTestId('workshop-unlink-confirm-accept').click();
  await expect(confirm).toHaveCount(0);
  await expect(row).toContainText(UNLINKED);
  expect(await isLinked(page, token)).toBe(false);
});

test('Habit Goblin is off until it is turned on, and stops with the link', async ({ page }) => {
  const token = await tokenFor(page.request, await signUp(page, 'habit-goblin'));
  const row = await openRow(page);
  const goblin = page.getByTestId(HABIT_GOBLIN);
  const control = habitGoblinSwitch(page);
  await expect(goblin).toHaveCount(0);

  await linkThrough(page, row);
  await expect(control).not.toBeChecked();
  expect(await held(page, token)).toMatchObject({ habits: { available: true, allowed: false } });

  // By keyboard, and the switch keeps the focus it was pressed with.
  await control.focus();
  await control.press('Space');
  await expect(control).toBeChecked();
  await expect(control).toBeFocused();
  await expect(goblin).toContainText(HABIT_GOBLIN_ON);
  await expect.poll(() => habitsAllowed(page, token)).toBe(true);

  // Still on after a reload, so it was the server that said so.
  await openRow(page);
  await expect(control).toBeChecked();

  await control.click();
  await expect(control).not.toBeChecked();
  await expect(goblin).not.toContainText(HABIT_GOBLIN_ON);
  await expect.poll(() => habitsAllowed(page, token)).toBe(false);

  // A tap while a change is on its way does nothing, so start from a fresh page.
  await openRow(page);
  await expect(control).not.toBeChecked();

  // Unlinking says it stops, and it does: linking again finds it off.
  await control.click();
  await expect.poll(() => habitsAllowed(page, token)).toBe(true);
  await row.click();
  const confirm = page.getByTestId('workshop-unlink-confirm-card');
  await expect(confirm).toContainText('Habit Goblin stops too');
  await page.getByTestId('workshop-unlink-confirm-accept').click();
  await expect(row).toContainText(UNLINKED);
  await expect(goblin).toHaveCount(0);
  expect(await habitsAllowed(page, token)).toBe(false);

  await linkThrough(page, row);
  await expect(control).not.toBeChecked();
  expect(await habitsAllowed(page, token)).toBe(false);
});

for (const viewport of VIEWPORTS) {
  test(`the row matches its neighbours and everything fits at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await signUp(page, `workshop-look-${viewport.width}`);
    const group = page.getByTestId('settings-group-account');
    const row = await openRow(page);
    expect(await anatomy(row)).toEqual(await anatomy(page.getByTestId(NEIGHBOUR)));
    await shoot(group, `account-unlinked-${viewport.width}.png`);

    // A refusal by the server, shown under the row it belongs to.
    await page.route(
      (url) => url.pathname === LINK_ROUTE,
      (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status: 409, json: { detail: 'workshop_account_in_use' } })
          : route.continue(),
    );
    const refused = await openWorkshop(page, row);
    await refused.getByRole('link', { name: 'Sign in' }).click();
    const error = page.getByTestId('workshop-link-error');
    await expect(error).toContainText('linked to another Adepthood account');
    // It belongs to the row: it starts where the row's own words do, in the same type.
    const words = row.getByText(UNLINKED);
    expect((await error.boundingBox())?.x).toBe((await words.boundingBox())?.x);
    await expect(error).toHaveCSS(
      'font-size',
      await words.evaluate((element) => getComputedStyle(element).fontSize),
    );
    await shoot(group, `account-refused-${viewport.width}.png`);
    await page.unrouteAll();

    const workshop = await openWorkshop(page, row);
    await workshop.getByRole('link', { name: 'Sign in' }).click();
    await expect(row).toContainText(LINKED);
    await expect(error).toHaveCount(0);
    expect(await anatomy(row)).toEqual(await anatomy(page.getByTestId(NEIGHBOUR)));
    await shoot(group, `account-linked-${viewport.width}.png`);
    await shoot(page, `settings-linked-${viewport.width}.png`);

    // Habit Goblin's words start where the row above it starts its own.
    const goblin = page.getByTestId(HABIT_GOBLIN);
    const above = await row.getByText(LINKED).boundingBox();
    const allows = goblin.getByText('Let Habit Goblin show your habits');
    expect((await allows.boundingBox())?.x).toBe(above?.x);

    // A refused change goes back, and says so under the same words.
    await page.route(
      (url) => url.pathname === `${LINK_ROUTE}/habits`,
      (route) => route.fulfill({ status: 400, json: { detail: 'refused' } }),
    );
    await habitGoblinSwitch(page).click();
    const goblinError = page.getByTestId('habit-goblin-error');
    await expect(goblinError).toContainText('so it is still off');
    await expect(habitGoblinSwitch(page)).not.toBeChecked();
    expect((await goblinError.boundingBox())?.x).toBe(above?.x);
    await shoot(group, `habit-goblin-refused-${viewport.width}.png`);
    await page.unrouteAll();

    await habitGoblinSwitch(page).click();
    await expect(goblin).toContainText(HABIT_GOBLIN_ON);
    await expect(goblinError).toHaveCount(0);
    const goblinBox = await goblin.boundingBox();
    expect(goblinBox?.width).toBe((await row.boundingBox())?.width);
    await shoot(group, `habit-goblin-on-${viewport.width}.png`);

    await row.click();
    const confirm = page.getByTestId('workshop-unlink-confirm-card');
    await expect(confirm).toBeVisible();
    const box = await confirm.boundingBox();
    if (box === null) throw new Error('the confirm did not render');
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    await shoot(page, `unlink-confirm-${viewport.width}.png`);
  });
}
