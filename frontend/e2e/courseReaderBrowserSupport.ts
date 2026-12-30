import { expect, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  frontendUrl,
  setProgramAnchorDaysAgo,
  tokenFor,
} from './journalHabitsBrowserSupport';

import type { ContentBody, ContentItem } from '@/api';
import { STAGE_DURATIONS_DAYS } from '@/constants/program';

/**
 * What the browser journeys about reading a chapter share: reaching any chapter
 * of the course, the words the server served for it, and rendered-text checks.
 */

const HTTP_OK = 200;

/** The phone and the laptop every reading journey is checked on. */
export const READER_VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
] as const;

/** A served chapter: its row in the stage's listing and the page behind it. */
export interface ServedChapter {
  item: ContentItem;
  body: ContentBody;
}

/** Days from the program's start until every chapter of `stage` has been released. */
function daysToFinish(stage: number): number {
  return STAGE_DURATIONS_DAYS.slice(0, stage).reduce((total, days) => total + days, 0);
}

/** Read one chapter over HTTP, so a spec's expectations are the course's own words. */
async function servedChapter(page: Page, email: string, stage: number, title: string) {
  const headers = bearer(await tokenFor(page.request, email));
  const listing = await page.request.get(`${backendUrl()}/course/stages/${String(stage)}/content`, {
    headers,
  });
  expect(listing.status()).toBe(HTTP_OK);
  const items = (await listing.json()) as ContentItem[];
  const item = items.find((row) => row.title === title);
  if (item === undefined) throw new Error(`stage ${String(stage)} serves no chapter "${title}"`);
  const response = await page.request.get(
    `${backendUrl()}/course/content/${String(item.id)}/body`,
    {
      headers,
    },
  );
  expect(response.status()).toBe(HTTP_OK);
  return { item, body: (await response.json()) as ContentBody };
}

/**
 * Carry a signed-up account past the end of `stage` and press the chapter's
 * card on the stage's shelf, landing on the page itself.
 */
export async function openChapter(
  page: Page,
  email: string,
  stage: number,
  title: string,
): Promise<ServedChapter> {
  setProgramAnchorDaysAgo(email, daysToFinish(stage));
  const served = await servedChapter(page, email, stage, title);
  await page.goto(`${frontendUrl()}/course/${String(stage)}`);
  await page.getByTestId(`content-card-${String(served.item.id)}`).click();
  await expect(page.getByTestId('reader-sheet-title')).toHaveText(title);
  await expect(page.getByTestId('reader-markdown')).toBeVisible();
  return served;
}

/** The rendered bounds of `target`; a target with none has nothing to measure. */
export async function boxOf(
  target: Locator,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error(`${String(target)} has no rendered bounds`);
  return box;
}

/** Exercise rendered text enlargement only; this is not an OS text-scaling claim. */
export async function doubleText(target: Locator): Promise<void> {
  await target.evaluate((element) => {
    for (const child of element.querySelectorAll<HTMLElement>('*')) {
      if (
        ![...child.childNodes].some(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
        )
      )
        continue;
      const computed = getComputedStyle(child);
      child.style.fontSize = `${Number.parseFloat(computed.fontSize) * 2}px`;
      if (computed.lineHeight !== 'normal')
        child.style.lineHeight = `${Number.parseFloat(computed.lineHeight) * 2}px`;
    }
  });
}

/** Every word under `target` is inside its own box and inside the window. */
export async function expectVisibleGlyphs(target: Locator): Promise<void> {
  const clipped = await target.evaluate((element) => {
    const words = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const cut: string[] = [];
    for (let text = words.nextNode(); text !== null; text = words.nextNode()) {
      const holder = text.parentElement;
      if (holder === null || !text.textContent?.trim()) continue;
      const rect = holder.getBoundingClientRect();
      const overflows = holder.scrollWidth > holder.clientWidth + 1;
      if (overflows || rect.left < -1 || rect.right > innerWidth + 1) cut.push(text.textContent);
    }
    return cut;
  });
  expect(clipped).toEqual([]);
}
