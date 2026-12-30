import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

import { boxOf, openChapter, READER_VIEWPORTS } from './courseReaderBrowserSupport';
import { signUp } from './journalHabitsBrowserSupport';

/**
 * Issue #4083 -- the course's drawings, inside the chapter that names them.
 *
 * A drawing is shown whole on a white ground, no taller than most of the
 * window; the words below hold still while it arrives; one that cannot load
 * says so and offers another try; and it opens larger, to read its small print.
 *
 * The picture's bytes come from the real server. A route is held or refused
 * only to show the two states a fast lane would otherwise never pass through.
 */

const BEIGE_STAGE = 1;
const CHAPTER = 'The Mode of the Wavelength of Beige: Inhabit (Do)';
const PICTURE_ROUTE = '**/course/content/*/images/*';
const UNAVAILABLE = 503;

/** `ChapterPicture`'s own limits: how tall in the page, and how wide enlarged. */
const PAGE_HEIGHT_FRACTION = 0.8;
const ENLARGED_MIN_WIDTH = 900;
const WHITE = 'rgb(255, 255, 255)';

/** The chapter's picture, once its real bytes have been decoded and drawn. */
async function drawnPicture(page: Page): Promise<Locator> {
  const picture = page.getByTestId('chapter-picture-press').getByRole('img').first();
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  return picture;
}

/** The first words written under the picture in the chapter's own Markdown. */
function wordsBelow(markdown: string): string {
  const paragraph = /^!\[[^\]]*\]\([^)]*\)\n\n(?<words>.+)$/mu.exec(markdown)?.groups?.words ?? '';
  const words = /[A-Z][a-z ,]{12,60}/u.exec(paragraph)?.[0];
  if (words === undefined) throw new Error(`"${CHAPTER}" writes nothing under its picture`);
  return words;
}

for (const viewport of READER_VIEWPORTS) {
  test(`a chapter's picture arrives in place and opens larger at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, 'course-chapter-pictures');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(PICTURE_ROUTE, async (route: Route) => {
      await held;
      await route.continue();
    });

    const { body } = await openChapter(page, email, BEIGE_STAGE, CHAPTER);
    const below = page.getByTestId('reader-markdown').getByText(wordsBelow(body.body_markdown));
    await expect(page.getByTestId('chapter-picture-waiting')).toBeVisible();
    const waiting = await boxOf(page.getByTestId('chapter-picture-waiting'));
    const belowWhileWaiting = await boxOf(below);
    release();

    // Whole, on white, where the text names it: under the title, above the words.
    const picture = await drawnPicture(page);
    await expect(picture).toHaveCSS('background-color', WHITE);
    const drawn = await boxOf(picture);
    const title = await boxOf(page.getByTestId('reader-sheet-title'));
    const shape = await picture
      .locator('img')
      .evaluate((image: HTMLImageElement) => image.naturalWidth / image.naturalHeight);
    expect(Math.abs(drawn.width / drawn.height - shape)).toBeLessThan(0.02);
    expect(drawn.height).toBeLessThanOrEqual(viewport.height * PAGE_HEIGHT_FRACTION + 1);
    expect(drawn.x).toBeGreaterThanOrEqual(0);
    expect(drawn.x + drawn.width).toBeLessThanOrEqual(viewport.width);
    expect(drawn.y).toBeGreaterThan(title.y + title.height);
    expect(Math.abs(drawn.height - waiting.height)).toBeLessThanOrEqual(1);
    // The words below have not moved: the picture and its control took the room held for them.
    const belowDrawn = await boxOf(below);
    expect(belowDrawn.y).toBeGreaterThanOrEqual(drawn.y + drawn.height);
    expect(Math.abs(belowDrawn.y - belowWhileWaiting.y)).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: `e2e/artifacts/course-chapter-picture-${String(viewport.width)}.png`,
    });

    // Pressed, it opens at a width where its small print reads, scrolling both ways.
    await picture.click();
    const enlarged = page.getByTestId('chapter-picture-enlarged');
    // react-native-web calls it a dialog, and hands it Escape, once its fade has ended.
    const viewer = page.getByRole('dialog').filter({ has: enlarged });
    await expect(viewer).toBeVisible();
    const atRest = await boxOf(enlarged);
    expect(atRest.width).toBeGreaterThanOrEqual(ENLARGED_MIN_WIDTH);
    await page.screenshot({
      path: `e2e/artifacts/course-chapter-picture-enlarged-${String(viewport.width)}.png`,
    });
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    await page.mouse.wheel(0, 200);
    await expect.poll(async () => (await boxOf(enlarged)).y).toBeLessThan(atRest.y);
    if (atRest.width > viewport.width) {
      await page.mouse.wheel(200, 0);
      await expect.poll(async () => (await boxOf(enlarged)).x).toBeLessThan(atRest.x);
    }
    await page.getByRole('button', { name: 'Close picture' }).click();
    await expect(enlarged).toHaveCount(0);

    // The keyboard has a control of its own, and Escape puts the page back.
    const enlarge = page.getByRole('button', { name: 'Enlarge picture' });
    await enlarge.focus();
    await page.keyboard.press('Enter');
    await expect(viewer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(enlarged).toHaveCount(0);
    await expect(picture).toBeVisible();
  });
}

test('a picture that cannot load says so and draws on the next try', async ({ page }) => {
  await page.setViewportSize(READER_VIEWPORTS[0]);
  const email = await signUp(page, 'course-chapter-picture-retry');
  await page.route(PICTURE_ROUTE, (route) =>
    route.fulfill({ status: UNAVAILABLE, json: { detail: 'controlled_picture_unavailable' } }),
  );
  await openChapter(page, email, BEIGE_STAGE, CHAPTER);
  await expect(page.getByText('This picture couldn’t load right now.')).toBeVisible();
  await page.screenshot({ path: 'e2e/artifacts/course-chapter-picture-failed-390.png' });

  await page.unroute(PICTURE_ROUTE);
  await page.getByTestId('chapter-picture-retry').click();

  await drawnPicture(page);
  await expect(page.getByText('This picture couldn’t load right now.')).toHaveCount(0);
});
