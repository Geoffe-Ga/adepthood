import { expect, test, type Page } from '@playwright/test';

import { backendUrl, bearer, reauthenticateInPlace, signUp } from './journalHabitsBrowserSupport';

/**
 * The end-of-session offer belongs to the account that is signed in (#3319).
 *
 * A finishes a timed session and turns the offer down. A's credential is then
 * really revoked, the running app raises its re-auth sheet over the still
 * mounted page, and B signs in there. The note is the same mounted component,
 * so only the offer's own account boundary can tell B's unanswered offer from
 * A's declined one. Late A callbacks are pinned by WritingSessionOfferOwnership.
 */
const PAST_A_SESSION = '20:05';
const OFFER = 'save-as-habit-offer';
const ANSWERED_PREFIX = '@adepthood/writing_habit_offer_answered';

/** Every stored answer on this device, key to value. */
async function storedAnswers(page: Page): Promise<Record<string, string | null>> {
  return page.evaluate((prefix) => {
    const records: Record<string, string | null> = {};
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix)) records[key] = localStorage.getItem(key);
    }
    return records;
  }, ANSWERED_PREFIX);
}

test('the next account gets its own offer where the last one said no', async ({
  browser,
  page,
}, testInfo) => {
  const otherContext = await browser.newContext();
  const incomingEmail = await signUp(await otherContext.newPage(), 'offer-switch-b');
  await otherContext.close();

  await page.clock.install();
  let credential = '';
  page.on('request', (request) => {
    const { authorization } = request.headers();
    if (authorization !== undefined && request.url().startsWith(backendUrl()))
      credential = authorization.replace(/^Bearer /u, '');
  });
  await signUp(page, 'offer-switch-a');
  await page.getByTestId('journal-new-entry').click();
  const body = page.getByTestId('journal-body-input');
  await body.fill('A page one writer leaves open for the next.');
  await page.getByTestId('writing-timer-start').click();
  await page.clock.fastForward(PAST_A_SESSION);
  await expect(page.getByTestId(OFFER)).toBeVisible();
  await page.getByTestId('save-as-habit-decline').click();
  await expect(page.getByTestId(OFFER)).toHaveCount(0);
  await expect(page.getByTestId('writing-session-banner')).toBeVisible();
  await expect.poll(async () => Object.values(await storedAnswers(page))).toEqual(['true']);
  const answeredByA = await storedAnswers(page);

  // Rotating A's own token revokes it, so A's next save is really refused.
  const rotated = await page.request.post(`${backendUrl()}/auth/refresh`, {
    headers: bearer(credential),
  });
  expect(rotated.ok()).toBe(true);
  await body.press('End');
  await body.pressSequentially(' More.');
  await reauthenticateInPlace(page, incomingEmail);

  // The same standing note now makes B an offer of their own.
  await expect(page.getByTestId('writing-session-banner')).toBeVisible();
  await expect(page.getByTestId(OFFER)).toBeVisible();
  expect(await storedAnswers(page)).toEqual(answeredByA);
  await page.screenshot({ path: testInfo.outputPath('fresh-offer-for-b.png') });

  // And B's answer is B's.
  await page.getByTestId('save-as-habit-decline').click();
  await expect(page.getByTestId(OFFER)).toHaveCount(0);
  await expect.poll(async () => Object.keys(await storedAnswers(page))).toHaveLength(2);
});
