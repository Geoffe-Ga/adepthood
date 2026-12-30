import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import {
  backendUrl,
  openPrompts,
  setProgramAnchorSixDaysAgo,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * Words from an Intimate page stay on that page (#3059, owner decision R5-2).
 *
 * Two ways they could leave it, each with a Personal twin that still works:
 * promoting a passage of a page already marked Intimate, and folding in a quote
 * whose page was marked Intimate after the quote was made.
 */

const HINT = "Passages from a page marked Intimate stay on that page, so this one can't be quoted";
const HTTP_CONFLICT = 409;
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

type Headers = Record<string, string>;

async function finishedPage(
  request: APIRequestContext,
  headers: Headers,
  page: { title: string; message: string; classification: 'personal' | 'intimate' },
): Promise<number> {
  const created = await request.post(`${backendUrl()}/journal/`, { headers, data: page });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: number };
  const finished = await request.patch(`${backendUrl()}/journal/${String(id)}`, {
    headers,
    data: { status: 'finished' },
  });
  expect(finished.ok()).toBe(true);
  return id;
}

async function quotesOf(
  request: APIRequestContext,
  headers: Headers,
  entryId: number,
): Promise<Array<{ id: number; pending: boolean }>> {
  const response = await request.get(`${backendUrl()}/journal/${String(entryId)}/promotions`, {
    headers,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as Array<{ id: number; pending: boolean }>;
}

async function promote(
  request: APIRequestContext,
  headers: Headers,
  entryId: number,
  length: number,
): Promise<number> {
  const promoted = await request.post(`${backendUrl()}/journal/${String(entryId)}/promote`, {
    headers,
    data: { anchor_start: 0, anchor_end: length },
  });
  expect(promoted.ok()).toBe(true);
  return ((await promoted.json()) as { id: number }).id;
}

/** Open a page from the shelf, choose words of it as a reader does, and press Promote. */
async function promoteOnScreen(page: Page, entryId: number): Promise<void> {
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
  await page.getByTestId('promote-quote-button').click();
  await page.getByRole('button', { name: 'Choose the passage to promote' }).click();
  const field = page.locator('textarea[data-testid="quote-select-input"]');
  await expect(field).toBeFocused();
  const box = await field.boundingBox();
  if (box === null) throw new Error('the quote-selection field has no layout box');
  await page.mouse.move(box.x + 8, box.y + 24);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + 24, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId('quote-select-preview')).toContainText(/\S/u);
  await page.getByTestId('promote-selection-fab').click();
}

for (const viewport of VIEWPORTS) {
  test(`a passage of an Intimate page is refused, and the page says why, at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, 'intimate-promote');
    const headers = { Authorization: `Bearer ${await tokenFor(page.request, email)}` };
    const id = await finishedPage(page.request, headers, {
      title: 'Kept close',
      message: 'The moth waited on the lamp until morning.',
      classification: 'intimate',
    });
    await page.reload();

    const answer = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/journal/${String(id)}/promote`,
    );
    await promoteOnScreen(page, id);

    expect((await answer).status()).toBe(HTTP_CONFLICT);
    const said = page.getByTestId('quote-promotion-error');
    await expect(said).toContainText(HINT);
    await expect(said).toBeInViewport();
    await page.screenshot({
      path: `e2e/artifacts/intimate-quote-refused-${String(viewport.width)}.png`,
    });
    expect(await quotesOf(page.request, headers, id)).toEqual([]);
  });

  test(`a quote whose page became Intimate is no longer offered to a review at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, 'intimate-fold');
    const headers = { Authorization: `Bearer ${await tokenFor(page.request, email)}` };
    setProgramAnchorSixDaysAgo(email);
    const kept = 'Rain on the tin roof';
    const withdrawn = 'The letter stayed in the drawer';
    const keptId = await finishedPage(page.request, headers, {
      title: 'Rain',
      message: `${kept} all afternoon.`,
      classification: 'personal',
    });
    const withdrawnId = await finishedPage(page.request, headers, {
      title: 'Drawer',
      message: `${withdrawn} for a year.`,
      classification: 'personal',
    });
    const keptQuote = await promote(page.request, headers, keptId, kept.length);
    const withdrawnQuote = await promote(page.request, headers, withdrawnId, withdrawn.length);
    const offered = (id: number) =>
      page.locator(`[data-testid="pending-quote-${String(id)}"]:visible`);
    const openSources = async () => {
      await page.reload();
      await openPrompts(page);
      await page.getByTestId('journal-reflection-band').click();
      await page.locator('[data-testid="reflection-sources-toggle"]:visible').click();
    };

    // Both are offered while both pages are Personal.
    await openSources();
    await expect(offered(keptQuote)).toContainText(kept);
    await expect(offered(withdrawnQuote)).toContainText(withdrawn);

    const marked = await page.request.patch(`${backendUrl()}/journal/${String(withdrawnId)}`, {
      headers,
      data: { classification: 'intimate' },
    });
    expect(marked.ok()).toBe(true);

    await openSources();
    await expect(offered(keptQuote)).toContainText(kept);
    await expect(offered(withdrawnQuote)).toHaveCount(0);
    await page.screenshot({
      path: `e2e/artifacts/intimate-quote-not-offered-${String(viewport.width)}.png`,
    });
    // Folding it in anyway is refused too, and it stays as it was.
    const review = await page.request.post(`${backendUrl()}/journal/`, {
      headers,
      data: {
        message: 'A review of the week.',
        tag: 'hierarchical_reflection',
        reflection_level: 'week',
        reflection_scope_key: 'c1:w1',
      },
    });
    expect(review.ok()).toBe(true);
    const { id: reviewId } = (await review.json()) as { id: number };
    const folded = await page.request.patch(
      `${backendUrl()}/promotions/${String(withdrawnQuote)}`,
      { headers, data: { included_in_entry_id: reviewId } },
    );
    expect(folded.status()).toBe(HTTP_CONFLICT);
    expect(await quotesOf(page.request, headers, withdrawnId)).toEqual([
      expect.objectContaining({ id: withdrawnQuote, pending: true }),
    ]);
  });
}
