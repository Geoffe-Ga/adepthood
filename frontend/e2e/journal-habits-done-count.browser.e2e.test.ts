import { expect, test } from '@playwright/test';

import { checkIn, goalOn, seedRevealedHabit } from './dayBoundaryBrowserSupport';
import { openHabits, openJournal, sessionFor, signUp } from './journalHabitsBrowserSupport';

/**
 * #4188: the journal's "Today's habits" count and the daily run both hold a day
 * to the habit's goals.
 *
 * Half of Low Grit, logged on the server, reads back as not done and leaves the
 * run at 0; the other half turns the same habit to done and the run to 1. Every
 * number on screen comes from rows the browser fetched after a reload. The
 * rule's edges (weeks, limits, corrections) are pinned in Jest and in the
 * shared parity fixture.
 */
test('a day counts on the journal and in the run only once it reaches Low Grit', async ({
  page,
}) => {
  const email = await signUp(page, 'done-count');
  const { token } = await sessionFor(page.request, email);
  const low = goalOn(await seedRevealedHabit(page.request, token, 'Protein'), 'low');
  const half = low.target / 2;
  const shelf = page.getByTestId('journal-habits-tile');
  const run = page.getByTestId('habit-tile').getByTestId('habit-streak');

  await checkIn(page.request, token, low.id, half);
  await page.reload();
  await expect(shelf).toContainText('0/1 done');
  await openHabits(page);
  await expect(run).toContainText('0-DAY RUN');

  await openJournal(page);
  await checkIn(page.request, token, low.id, half);
  await page.reload();
  await expect(shelf).toContainText('1/1 done');
  await openHabits(page);
  await expect(run).toContainText('1-DAY RUN');
});
