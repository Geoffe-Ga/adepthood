import { expect, test, type Locator, type Page } from '@playwright/test';

import { doubleText, expectVisibleGlyphs, READER_VIEWPORTS } from './courseReaderBrowserSupport';
import { frontendUrl, signUp } from './journalHabitsBrowserSupport';

/**
 * Issue #3327 -- what is chosen in the Course drawer is what opens.
 *
 * The reader once kept a chapter, a resource and an introduction side by side
 * and drew the chapter first, so a Start Here resource chosen over an open
 * chapter seemed to do nothing. Now each choice replaces the one before it, the
 * drawer marks only what is on screen, and Back leads to the shelf.
 */

const RESOURCE = 'Energy Scaffolding';
/** `surface.sunken`, the ground of the drawer row that is on screen. */
const MARKED_ROW = 'rgb(243, 236, 223)';

/** Open the drawer and wait for its panel to arrive, so a row is pressed where it rests. */
async function openCourseDrawer(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Open Course menu' }).click();
  await expect
    .poll(() =>
      page
        .getByTestId('screen-drawer-panel')
        .evaluate((panel) => new DOMMatrixReadOnly(getComputedStyle(panel).transform).m41),
    )
    .toBe(0);
  return page.getByRole('dialog');
}

for (const viewport of READER_VIEWPORTS) {
  test(`a Start Here resource chosen over an open chapter replaces it at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await signUp(page, 'course-chapter-to-resource');
    await page.goto(`${frontendUrl()}/course/1`);
    const card = page.locator('[data-testid^="content-card-"]').first();
    const chapterId = ((await card.getAttribute('data-testid')) ?? '').replace('content-card-', '');
    await card.click();
    const title = page.getByTestId('reader-sheet-title');
    await expect(title).toBeVisible();
    const chapterTitle = (await title.innerText()).trim();
    expect(chapterTitle).not.toBe(RESOURCE);

    // The drawer opens over the chapter; the resource is chosen from the keyboard.
    const row = (await openCourseDrawer(page)).getByRole('button', {
      name: `Open ${RESOURCE}`,
      exact: true,
    });
    await expect(row).not.toHaveCSS('background-color', MARKED_ROW);
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // One reader, headed by the resource: the chapter is neither shown nor left underneath.
    await expect(title).toHaveText(RESOURCE);
    await expect(page.getByTestId('chapter-reader')).toHaveCount(1);

    // Reopened, the drawer marks what is on screen; a chapter then replaces it in turn.
    const drawer = await openCourseDrawer(page);
    await expect(drawer.getByRole('button', { name: `Open ${RESOURCE}`, exact: true })).toHaveCSS(
      'background-color',
      MARKED_ROW,
    );
    await page.screenshot({
      path: `e2e/artifacts/course-chapter-to-resource-drawer-${String(viewport.width)}.png`,
    });
    await drawer.getByTestId(`course-drawer-chapter-${chapterId}`).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(title).toHaveText(chapterTitle);
    await expect(page.getByTestId('chapter-reader')).toHaveCount(1);

    // Back lands on the shelf, not on the resource the chapter replaced.
    await page.getByTestId('reader-back-button').click();
    await expect(page.getByTestId('chapter-reader')).toHaveCount(0);
    await expect(page.getByTestId('stage-cover')).toBeVisible();
  });
}

test('the resource that replaced a chapter reads whole with doubled text on a phone', async ({
  page,
}) => {
  await page.setViewportSize(READER_VIEWPORTS[0]);
  await signUp(page, 'course-chapter-to-resource-2x');
  await page.goto(`${frontendUrl()}/course/1`);
  await page.locator('[data-testid^="content-card-"]').first().click();
  await expect(page.getByTestId('reader-sheet-title')).toBeVisible();
  await (
    await openCourseDrawer(page)
  )
    .getByRole('button', { name: `Open ${RESOURCE}`, exact: true })
    .click();
  await expect(page.getByTestId('reader-sheet-title')).toHaveText(RESOURCE);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const sheet = page.getByTestId('reader-column');
  await doubleText(sheet);

  await expectVisibleGlyphs(sheet);
  await page.screenshot({ path: 'e2e/artifacts/course-chapter-to-resource-390-2x.png' });
});
