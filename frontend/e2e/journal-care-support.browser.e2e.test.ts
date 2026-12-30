import { expect, test, type Page } from '@playwright/test';

import { backendUrl, frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';

/**
 * The crisis-support note on a real distress signal (#2862, NORTH-STAR §10).
 *
 * The page is screened by the backend's local distress check, so the care
 * surface here is the server's own reviewed copy crossing the real route —
 * nothing about it is mocked. The pass runs on the lane's default (stub)
 * provider. What this spec proves, and Jest cannot (Jest has no layout):
 *
 * - the card opens on a short heading, with the two crisis lines first, each a
 *   compact row (name · contact) that still says what the resource is;
 * - the X removes the card and the journal page rises by the card's height,
 *   less the one reopen line that stays in its place;
 * - focus follows: onto the reopen line after the X, back into the card after
 *   reopening, so a keyboard user is never dropped at the top of the page;
 * - that line restores all four resources in one tap;
 * - a second distress-flagged pass after dismissing re-shows the full card;
 * - Settings → Support & care still carries all four, whatever the note did.
 */

/** A page the local distress screen flags (see backend `domain.safety`). */
const DISTRESS_PAGE = 'I keep thinking I want to kill myself and end my life tonight.';

const CARE_TITLE = "You're not alone in this";

/** Layout rounds to whole pixels; allow one either way. */
const LAYOUT_SLACK_PX = 1;

const RESOURCE_KINDS = ['hotline', 'text_line', 'human', 'professional'];

/** The compact row: name and contact joined on one line (#2862). */
const HOTLINE_ROW = '988 Suicide & Crisis Lifeline · Call or text 988';
const HOTLINE_WHAT = 'Free, confidential support from a trained human counselor';

/**
 * The Journal page's top within its scroller's content, so a scroll offset
 * cannot move it. The page scrolls; the care card sits above that scroller.
 * When the card unmounts the scroller grows, and a scroller sitting near its
 * bottom clamps its offset -- which, read in viewport terms, cancels the rise
 * this spec measures (CI read -6 px for a 313 px card, PR #4018).
 */
async function journalPageContentTop(page: Page): Promise<number> {
  return page.getByTestId('journal-page').evaluate((node) => {
    let scroller = node.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    const top = node.getBoundingClientRect().top;
    return scroller ? top + scroller.scrollTop : top + window.scrollY;
  });
}

/** Run a resonance pass on the open page, past the first-time cost disclosure. */
async function runPass(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Get resonance' }).click();
  const explainer = page.getByTestId('resonance-explainer-continue');
  if (await explainer.isVisible()) await explainer.click();
}

/** The first pass of a new account, whose cost disclosure always opens. */
async function runFirstPass(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Get resonance' }).click();
  await page.getByTestId('resonance-explainer-continue').click();
}

test('the care note closes to one line, reopens in a tap, and Settings keeps the way back', async ({
  page,
}) => {
  const email = await signUp(page, 'journal-care-support');
  const token = await tokenFor(page.request, email);
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { title: 'A heavy night', message: DISTRESS_PAGE },
  });
  expect(created.ok()).toBe(true);
  const entryId = ((await created.json()) as { id: number }).id;

  await page.goto(`${frontendUrl()}/journal`);
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
  await page.getByRole('button', { name: 'Get resonance' }).click();
  await page.getByTestId('resonance-explainer-dont-show').click();
  await page.getByTestId('resonance-explainer-continue').click();

  // 1. The card opens on the short heading, crisis lines first.
  const card = page.getByTestId('care-support-card');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: CARE_TITLE })).toBeVisible();
  const kinds = await card
    .locator('[data-testid^="care-resource-"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')));
  expect(kinds).toEqual(RESOURCE_KINDS.map((kind) => `care-resource-${kind}`));
  await expect(card.getByTestId('care-resource-hotline')).toContainText('988');
  await expect(card.getByTestId('care-resource-text_line')).toContainText('741741');
  const hotline = card.getByTestId('care-resource-hotline');
  await expect(hotline.getByText(HOTLINE_ROW, { exact: true })).toBeVisible();
  await expect(hotline.getByText(HOTLINE_WHAT)).toBeVisible();

  // 2. Measure BEFORE the press, so the rise below is a real before/after.
  //    Read the page in scroll-content terms: the pass may leave the Journal
  //    scrolled anywhere, and the press must not be judged by that.
  //    Scroll the Journal to its bottom first, the case a CI run hit: it pins
  //    the scroller offset the measure must see through instead of leaving it
  //    to however far the pass happened to scroll.
  await page.getByTestId('journal-page').evaluate((node) => {
    let scroller = node.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  const pageBox0 = await page.getByTestId('journal-page').boundingBox();
  const card0 = await card.boundingBox();
  if (pageBox0 === null || card0 === null)
    throw new Error('the page and card must both be laid out');
  const page0 = await journalPageContentTop(page);
  expect(card0.y).toBeLessThan(page0);

  await page.getByRole('button', { name: 'Hide the support note' }).click();

  // 3. The card is gone; one reopen line holds its place.
  await expect(page.getByTestId('care-support-card')).toHaveCount(0);
  await expect(page.locator('[data-testid^="care-resource-"]')).toHaveCount(0);
  const reopen = page.getByRole('button', { name: 'Show the support options again' });
  await expect(reopen).toBeVisible();
  await expect(reopen).toHaveText('Support options');
  // The X unmounted itself; focus was handed to the way back, not dropped.
  await expect(reopen).toBeFocused();
  const reopenBox = await reopen.boundingBox();
  if (reopenBox === null) throw new Error('the reopen line must be laid out');
  const page1 = await journalPageContentTop(page);
  expect(page0 - page1).toBeGreaterThanOrEqual(card0.height - reopenBox.height - LAYOUT_SLACK_PX);

  // 4. The way back is one tap.
  await reopen.click();
  const reopened = page.getByTestId('care-support-card');
  await expect(reopened).toBeVisible();
  await expect(page.locator('[data-testid^="care-resource-"]')).toHaveCount(RESOURCE_KINDS.length);
  await expect
    .poll(() => reopened.evaluate((node) => node.contains(document.activeElement)))
    .toBe(true);

  // 5. A fresh distress signal after dismissing brings the whole card back.
  await page.getByRole('button', { name: 'Hide the support note' }).click();
  await expect(page.getByTestId('care-support-card')).toHaveCount(0);
  await runPass(page);
  await expect(page.getByTestId('care-support-card')).toBeVisible();
  await expect(page.getByTestId('care-reopen')).toHaveCount(0);
  await expect(page.locator('[data-testid^="care-resource-"]')).toHaveCount(RESOURCE_KINDS.length);

  // 6. And the permanent way back never depended on the note.
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-support').click();
  const screen = page.getByTestId('support-care-screen');
  await expect(screen).toBeVisible();
  for (const kind of RESOURCE_KINDS) {
    await expect(screen.getByTestId(`care-resource-${kind}`)).toBeVisible();
  }
});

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

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`the crisis line is in view and every resource in reach at ${viewport.width}px, text doubled too`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, `journal-care-reach-${viewport.width}`);
    const token = await tokenFor(page.request, email);
    const created = await page.request.post(`${backendUrl()}/journal/`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { title: 'A heavy night', message: DISTRESS_PAGE },
    });
    expect(created.ok()).toBe(true);
    const entryId = ((await created.json()) as { id: number }).id;
    await page.goto(`${frontendUrl()}/journal`);
    await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
    await runFirstPass(page);
    await expect(page.getByTestId('care-support-card')).toBeVisible();

    // No offer beside the crisis lines: it alone could push the page off screen.
    await expect(page.getByTestId('journal-corpus-invitation')).toHaveCount(0);

    for (const scale of [1, 2]) {
      if (scale === 2) await doubleText(page);
      // The screen itself cannot scroll, so the notes above the page must.
      await expect(
        page.getByTestId('care-resource-hotline').getByText(HOTLINE_ROW, { exact: true }),
      ).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: testInfo.outputPath(`care-${viewport.width}-${scale}x.png`),
      });
      for (const kind of RESOURCE_KINDS) {
        const row = page.getByTestId(`care-resource-${kind}`);
        await row.scrollIntoViewIfNeeded();
        await expect(row).toBeInViewport();
      }
      await page.getByTestId('journal-care-surfaces').evaluate((node) => {
        node.scrollTop = 0;
      });
      // The page keeps a share of the screen however tall the card grows.
      await expect(page.getByTestId('journal-page')).toBeInViewport();
    }
  });
}
