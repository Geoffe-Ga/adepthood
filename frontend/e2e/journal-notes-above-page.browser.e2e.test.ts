import { expect, test, type Locator, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';

/**
 * The notes above the journal page leave the page a share of the screen (#4120).
 *
 * The Journal screen itself cannot scroll, and the corpus invitation is long: on
 * a 390x844 phone it filled the screen on its own and squeezed the page to
 * nothing, and at 200% text both ways of declining it were past the bottom edge
 * with no way to reach them. Jest has no layout, so this measures it on a real
 * page: how much of the sheet is on screen while an offer shows, and that each
 * of the offer's controls can be brought into view and pressed.
 *
 * The accounts, pages, consent and passes are the server's own; nothing is
 * routed or rewritten at the browser.
 */

const INVITATION = 'journal-corpus-invitation';
const SWEEP_OFFER = 'journal-corpus-sweep-offer';
/** The capped, scrolling area every note above the page shares. */
const ABOVE_PAGE = 'journal-care-surfaces';
/** An offer's three controls: look, not now, do not ask again. */
const CONTROLS = ['open', 'dismiss', 'never'];
const HTTP_OK = 200;
/**
 * The least of the screen's height the page may be left with. The area above it
 * takes at most 60% of the screen under the header; the rest is shared with the
 * row of page controls, which grows with the text.
 */
const MIN_PAGE_SHARE = 0.25;
/** A phone short enough that the crisis-support card is taller than its area. */
const SHORT_PHONE = { width: 320, height: 568 };
const PAGE_TEXT =
  'The heron waited at the edge of the reeds, older than the morning, and the river went by. ';
/** A page the server's local distress screen flags (see backend `domain.safety`). */
const DISTRESS_PAGE = 'I keep thinking I want to kill myself and end my life tonight.';

/** Write a finished page, long enough to fill what the notes leave, through the server's routes. */
async function writeFinishedPage(page: Page, token: string): Promise<number> {
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: { title: 'By the river', message: PAGE_TEXT.repeat(8) },
  });
  expect(created.ok()).toBe(true);
  const entryId = ((await created.json()) as { id: number }).id;
  await patchEntry(page, token, entryId, { status: 'finished' });
  return entryId;
}

async function patchEntry(
  page: Page,
  token: string,
  entryId: number,
  data: Record<string, string>,
): Promise<void> {
  const patched = await page.request.patch(`${backendUrl()}/journal/${String(entryId)}`, {
    headers: bearer(token),
    data,
  });
  expect(patched.ok()).toBe(true);
}

/** Open the page and complete a new account's first pass, whose cost note always opens. */
async function completeFirstPass(page: Page, entryId: number): Promise<void> {
  await page.goto(`${frontendUrl()}/journal`);
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
  await expect(page.getByTestId('journal-body-read')).toBeVisible();
  await page.getByRole('button', { name: 'Get resonance' }).click();
  await page.getByTestId('resonance-explainer-dont-show').click();
  await page.getByTestId('resonance-explainer-continue').click();
}

/** Each text node doubled from its first computed size: a 200% text-zoom stand-in. */
async function doubleText(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[dir="auto"]')) {
      const style = getComputedStyle(element);
      element.style.fontSize = `${Number.parseFloat(style.fontSize) * 2}px`;
      const line = Number.parseFloat(style.lineHeight);
      if (Number.isFinite(line)) element.style.lineHeight = `${line * 2}px`;
    }
  });
}

/** How much of the screen's height an element covers, ignoring any part off screen. */
async function shareOfScreen(page: Page, element: Locator): Promise<number> {
  const box = await element.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) throw new Error('the element must be laid out');
  const visible = Math.min(box.y + box.height, viewport.height) - Math.max(box.y, 0);
  return visible / viewport.height;
}

const OFFERS = [
  { offer: INVITATION, name: 'the corpus invitation', consented: false },
  { offer: SWEEP_OFFER, name: 'the offer to sort the rest', consented: true },
];
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

for (const { offer, name, consented } of OFFERS) {
  for (const viewport of VIEWPORTS) {
    test(`${name} leaves the page its share and every control in reach at ${String(viewport.width)}px, text doubled too`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const email = await signUp(page, `notes-above-${String(viewport.width)}`);
      const token = await tokenFor(page.request, email);
      const entryId = await writeFinishedPage(page, token);
      if (consented) {
        const granted = await page.request.put(`${backendUrl()}/corpus/consent/journal`, {
          headers: bearer(token),
          data: { granted: true },
        });
        expect(granted.status()).toBe(HTTP_OK);
      }
      await completeFirstPass(page, entryId);
      await expect(page.getByTestId(offer)).toBeVisible();

      const sheet = page.getByTestId('journal-sheet');
      for (const scale of [1, 2]) {
        if (scale === 2) await doubleText(page);
        await page.screenshot({
          path: testInfo.outputPath(`${offer}-${String(viewport.width)}-${String(scale)}x.png`),
        });
        expect(await shareOfScreen(page, sheet)).toBeGreaterThanOrEqual(MIN_PAGE_SHARE);
        for (const control of CONTROLS) {
          const button = page.getByTestId(`${offer}-${control}`);
          await button.scrollIntoViewIfNeeded();
          await expect(button).toBeInViewport({ ratio: 1 });
        }
      }

      // Pressed at the larger size, and the page takes the room back.
      const crowded = await shareOfScreen(page, sheet);
      await page.getByTestId(`${offer}-never`).click();
      await expect(page.getByTestId(offer)).toHaveCount(0);
      expect(await shareOfScreen(page, sheet)).toBeGreaterThan(crowded);
    });
  }
}

test('a crisis-support card opens at its first line, however far the notes were scrolled', async ({
  page,
}) => {
  await page.setViewportSize(SHORT_PHONE);
  const email = await signUp(page, 'notes-above-care');
  const token = await tokenFor(page.request, email);
  const entryId = await writeFinishedPage(page, token);
  await completeFirstPass(page, entryId);
  // Read to the end of the invitation, then ask again from a page that has turned heavy.
  await page.getByTestId(`${INVITATION}-never`).scrollIntoViewIfNeeded();
  const abovePage = page.getByTestId(ABOVE_PAGE);
  expect(await abovePage.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await patchEntry(page, token, entryId, { message: DISTRESS_PAGE });
  await page.getByRole('button', { name: 'Get resonance' }).click();

  const card = page.getByTestId('care-support-card');
  await expect(card).toBeVisible();
  // The premise: the card is taller than its area, so it could open part-way down.
  expect(await abovePage.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(
    0,
  );
  await expect(card.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('care-resource-hotline')).toBeInViewport();
});
