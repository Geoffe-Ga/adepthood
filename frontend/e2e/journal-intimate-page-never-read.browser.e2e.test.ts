import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { signUp } from './journalHabitsBrowserSupport';

/**
 * A photographed page marked Intimate is read by nothing (#1882, #3059).
 *
 * The picker is Chromium's own file chooser, answered with a real picture. What
 * is watched is every request the page makes for a read, on both paths: the one
 * Adepthood relays and the admission asked before a key's own vendor.
 */

const PICTURE = join(__dirname, '..', 'assets', 'cards', 'rws', 'the_sun.png');
const READ_PATH = '/journal/transcribe-page';
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

/** Every read asked for from now on, whichever path it takes. */
function watchReads(page: Page): string[] {
  const reads: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(READ_PATH)) reads.push(pathname);
  });
  return reads;
}

async function photographFrom(page: Page, press: () => Promise<void>): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await press();
  await (await chooser).setFiles(PICTURE);
  await expect(page.getByTestId('capture-pages-list')).toBeVisible();
}

const visible = (page: Page, testId: string) => page.getByTestId(testId).filter({ visible: true });

for (const viewport of VIEWPORTS) {
  test(`a photographed page marked Intimate is not read at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await signUp(page, 'intimate-photo');
    const reads = watchReads(page);
    await page.getByRole('button', { name: 'Open Journal menu' }).click();
    await photographFrom(page, () => page.getByTestId('journal-photograph-entry').click());
    const transcribe = visible(page, 'capture-transcribe');
    await expect(transcribe).toBeEnabled();

    await visible(page, 'privacy-tier-intimate').click();

    await expect(transcribe).toBeDisabled();
    const why = visible(page, 'capture-intimate-explainer');
    await why.scrollIntoViewIfNeeded();
    await expect(why).toBeInViewport();
    await page.screenshot({
      path: `e2e/artifacts/intimate-photo-gate-${String(viewport.width)}.png`,
    });

    // The way back is one press, and the way on is a typed page, already Intimate.
    await visible(page, 'capture-keep-personal').click();
    await expect(transcribe).toBeEnabled();
    await visible(page, 'privacy-tier-intimate').click();
    await visible(page, 'capture-type-instead').click();
    await expect(visible(page, 'journal-body-input')).toBeVisible();
    await expect(visible(page, 'privacy-tier-intimate')).toHaveAttribute('aria-checked', 'true');
    expect(reads).toEqual([]);
  });

  test(`the camera on an Intimate page opens closed to reading at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await signUp(page, 'intimate-photo-append');
    const reads = watchReads(page);
    await page.getByTestId('journal-new-entry').click();
    await page.getByTestId('journal-body-input').fill('Only for me.');
    await visible(page, 'privacy-tier-intimate').click();
    await expect(page.getByTestId('journal-save-hint')).toHaveText('Saved');

    await photographFrom(page, () => visible(page, 'journal-photograph-page').click());

    await expect(visible(page, 'capture-intimate-explainer')).toBeVisible();
    await expect(visible(page, 'capture-transcribe')).toBeDisabled();
    // The page's own level is the floor, so nothing here loosens it.
    await expect(visible(page, 'capture-keep-personal')).toHaveCount(0);
    await visible(page, 'capture-type-instead').click();
    await expect(visible(page, 'journal-body-input')).toHaveValue('Only for me.');
    expect(reads).toEqual([]);
  });
}
