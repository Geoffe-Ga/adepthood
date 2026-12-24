import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  seedTimerHabit,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * #3144: the Journal's stat tiles also say how much of the current stage's
 * reading is done, and how today's writing compares with the target on the
 * habit linked to the writing timer. Both numbers are the server's own, moved
 * here by the same routes the Course reader and the timer press.
 */

const HABIT = 'Journaling';
/** The clear tier `seedTimerHabit` sets, and what is logged against it. */
const CLEAR_MINUTES = 20;
const LOGGED_MINUTES = 12;
const FIRST_STAGE = 1;

const home = (page: Page) => page.getByTestId('journal-shelf-list');

async function getJson<T>(request: APIRequestContext, token: string, path: string): Promise<T> {
  const response = await request.get(`${backendUrl()}${path}`, { headers: bearer(token) });
  expect(response.ok(), `${path} failed`).toBe(true);
  return (await response.json()) as T;
}

/** Read the stage's first open chapter, through the reader's own route. */
async function readOneChapter(request: APIRequestContext, token: string): Promise<void> {
  const chapters = await getJson<{ id: number; is_locked: boolean }[]>(
    request,
    token,
    `/course/stages/${FIRST_STAGE}/content`,
  );
  const open = chapters.find((chapter) => !chapter.is_locked);
  if (open === undefined) throw new Error('stage 1 has no open chapter');
  const read = await request.post(`${backendUrl()}/course/content/${open.id}/mark-read`, {
    headers: bearer(token),
  });
  expect(read.ok(), await read.text()).toBe(true);
}

/** Link a minutes habit to the writing timer and log part of today's target on it. */
async function linkAndLog(request: APIRequestContext, token: string): Promise<void> {
  const habitId = await seedTimerHabit(request, token, HABIT);
  const linked = await request.patch(`${backendUrl()}/ui-flags`, {
    headers: bearer(token),
    data: { writing_session_habit_id: habitId },
  });
  expect(linked.ok(), await linked.text()).toBe(true);
  const { goals } = await getJson<{ goals: { id: number; tier: string }[] }>(
    request,
    token,
    `/habits/${habitId}`,
  );
  const clear = goals.find((goal) => goal.tier === 'clear');
  const logged = await request.post(`${backendUrl()}/goal_completions/`, {
    headers: bearer(token),
    data: { goal_id: clear?.id, completed_units: LOGGED_MINUTES },
  });
  expect(logged.ok(), await logged.text()).toBe(true);
}

test('the stat tiles count the stage’s readings and today’s writing against its target', async ({
  page,
}) => {
  const email = await signUp(page, 'readings-target');
  const token = await tokenFor(page.request, email);
  const readings = home(page).getByTestId('journal-readings-tile');
  // A new account has no program, and the tile must not begin one by asking.
  await expect(readings).toContainText('Not started yet');
  // Nothing is linked yet, so there is no target to show.
  await expect(home(page).getByTestId('journal-target-tile')).toHaveCount(0);

  // The first Course read starts the program.
  const { total_items: total } = await getJson<{ total_items: number }>(
    page.request,
    token,
    `/course/stages/${FIRST_STAGE}/progress`,
  );
  await readOneChapter(page.request, token);
  await linkAndLog(page.request, token);
  await page.reload();
  await expect(readings).toContainText(`1/${total} read`);
  const target = home(page).getByTestId('journal-target-tile');
  await expect(target).toContainText(`${LOGGED_MINUTES} of ${CLEAR_MINUTES} min today`);

  // The writing tile opens Prompts, which hosts the same tiles.
  await target.click();
  const center = page.getByTestId('journal-notification-center');
  await expect(center).toBeVisible();
  await expect(center.getByTestId('journal-readings-tile')).toContainText(`1/${total} read`);
  await expect(center.getByTestId('journal-target-tile')).toContainText(
    `${LOGGED_MINUTES} of ${CLEAR_MINUTES} min today`,
  );

  await center.getByTestId('journal-readings-tile').click();
  await expect(page.getByRole('button', { name: 'Open Course menu' })).toBeVisible();
});
