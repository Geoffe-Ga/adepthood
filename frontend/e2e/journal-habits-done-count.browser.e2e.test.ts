import { expect, test } from '@playwright/test';

import { checkIn, goalOn, seedRevealedHabit } from './dayBoundaryBrowserSupport';
import { sessionFor, signUp } from './journalHabitsBrowserSupport';

/**
 * #4188: the journal's "Today's habits" count holds a day to the habit's goals.
 *
 * Half of Low Grit, logged on the server, reads back as not done; the other
 * half turns the same habit to done. Every number on screen comes from rows the
 * browser fetched after a reload. The rule's edges (weeks, limits, corrections)
 * are pinned in habitCounts.test.ts.
 */
test('a habit counts as done on the journal only once the day reaches Low Grit', async ({
  page,
}) => {
  const email = await signUp(page, 'done-count');
  const { token } = await sessionFor(page.request, email);
  const low = goalOn(await seedRevealedHabit(page.request, token, 'Protein'), 'low');
  const half = low.target / 2;
  const shelf = page.getByTestId('journal-habits-tile');

  await checkIn(page.request, token, low.id, half);
  await page.reload();
  await expect(shelf).toContainText('0/1 done');

  await checkIn(page.request, token, low.id, half);
  await page.reload();
  await expect(shelf).toContainText('1/1 done');
});
