import { expect, test, type Page } from '@playwright/test';

import { backendUrl, bearer, seedHabit, sessionFor, signUp } from './journalHabitsBrowserSupport';

/**
 * Finishing an entry checks it for tracked habits it says were done, and asks
 * before logging (#4160). No reflection is requested anywhere in this file.
 */

const HABIT = 'Morning walk';
const PAGE = `I completed ${HABIT} 3 times yesterday.`;
const OFFER = `Check off completed ${HABIT}, 3 units, yesterday`;

interface SuggestionRow {
  status: string;
  completed_units: number | null;
}

/** Count the checks this browser asks for, whatever entry they are about. */
function countChecks(page: Page): () => number {
  let asked = 0;
  page.on('request', (request) => {
    if (/\/journal\/\d+\/suggestions\/detect$/u.test(new URL(request.url()).pathname)) asked += 1;
  });
  return () => asked;
}

/** Write a page and press Finish, returning once the server has it finished. */
async function writeAndFinish(page: Page, body: string): Promise<number> {
  await page.getByTestId('journal-new-entry').click();
  await page.getByTestId('journal-body-input').fill(body);
  return finish(page);
}

async function finish(page: Page): Promise<number> {
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      response.request().postDataJSON()?.status === 'finished',
  );
  await page.getByTestId('journal-finish-button').click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { id: number }).id;
}

test('finishing an entry offers the habit it says was done, and logs it only on OK', async ({
  page,
}) => {
  const email = await signUp(page, 'finish-habit-offer');
  const { token } = await sessionFor(page.request, email);
  const headers = bearer(token);
  const habitId = await seedHabit(page.request, token, HABIT);
  const checks = countChecks(page);
  const logged = async (): Promise<number[]> => {
    const habit = await page.request.get(`${backendUrl()}/habits/${habitId}`, { headers });
    expect(habit.ok()).toBe(true);
    const { goals } = (await habit.json()) as {
      goals: Array<{ completions: Array<{ completed_units: number }> }>;
    };
    return goals.flatMap((goal) => goal.completions.map((done) => done.completed_units));
  };

  const entryId = await writeAndFinish(page, PAGE);

  const offer = page.getByRole('button', { name: OFFER, exact: true });
  await expect(offer).toBeVisible();
  expect(checks()).toBe(1);
  // Offered is not logged: the habit is untouched until the writer says so.
  expect(await logged()).toEqual([]);

  await offer.click();
  await expect(page.getByText(/Checked off · 3 units · yesterday/u)).toBeVisible();
  expect(await logged()).toEqual([3]);

  const rows = await page.request.get(`${backendUrl()}/journal/${entryId}/suggestions`, {
    headers,
  });
  expect(((await rows.json()) as { items: SuggestionRow[] }).items).toEqual([
    expect.objectContaining({ status: 'accepted', completed_units: 3 }),
  ]);
});

test('an Intimate page is finished without any check', async ({ page }) => {
  const email = await signUp(page, 'finish-intimate-no-check');
  const { token } = await sessionFor(page.request, email);
  await seedHabit(page.request, token, HABIT);
  const checks = countChecks(page);

  await page.getByTestId('journal-new-entry').click();
  await page.locator('[data-testid="privacy-tier-intimate"]:visible').click();
  await page.getByTestId('journal-body-input').fill(PAGE);
  const entryId = await finish(page);
  await expect(page.getByTestId('journal-finish-button')).toHaveCount(0);

  // The server would refuse it too; the page does not even ask.
  await page.waitForLoadState('networkidle');
  expect(checks()).toBe(0);
  const rows = await page.request.get(`${backendUrl()}/journal/${entryId}/suggestions`, {
    headers: bearer(token),
  });
  expect(((await rows.json()) as { items: SuggestionRow[] }).items).toEqual([]);
});
