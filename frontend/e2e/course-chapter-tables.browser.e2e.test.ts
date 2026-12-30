import { expect, test, type Locator, type Page } from '@playwright/test';

import { expectVisibleGlyphs, openChapter, READER_VIEWPORTS } from './courseReaderBrowserSupport';
import { signUp } from './journalHabitsBrowserSupport';

/**
 * Issue #4083 -- a chapter's tables fit the page they are read on.
 *
 * "Blissy Meditation at a Glance" holds every shape the reader draws: two wide
 * tables and one of a single column. With room they are tables, named row and
 * column; on a phone each row is a card holding the same words in the same
 * order; and the author's colors survive both. The words expected are parsed
 * from the page the server served, so nothing here restates the chapter.
 */

const YELLOW_STAGE = 7;
const CHAPTER = 'Blissy Meditation at a Glance';
const [PHONE, LAPTOP] = READER_VIEWPORTS;

/** `colors.blissyTable`, as the browser computes each strand's ground. */
const STEADY_AND_BREATH = ['rgb(226, 213, 184)', 'rgb(207, 226, 243)'];
const INTERVENTIONS = [
  'rgb(162, 196, 201)',
  'rgb(129, 156, 160)',
  'rgb(162, 196, 201)',
  'rgb(129, 156, 160)',
];

interface Table {
  headings: string[];
  rows: string[][];
}

/** A cell's words alone: no Markdown marks, plain quote marks, single spaces. */
const plain = (words: string): string =>
  words
    .replace(/[*\\]/gu, '')
    .replace(/[“”]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/\.{3}/gu, '…')
    .replace(/\s+/gu, ' ')
    .trim();

/** Every table in a chapter's Markdown, in order. */
function tablesIn(markdown: string): Table[] {
  return [...markdown.matchAll(/(?:^\|.*\|[ ]*\n?)+/gmu)].map(([block]) => {
    const [headings = [], , ...rows] = block
      .trim()
      .split('\n')
      .map((line) => line.trim().slice(1, -1).split('|').map(plain));
    return { headings, rows };
  });
}

async function wordsOf(cells: Locator): Promise<string[]> {
  return (await cells.allTextContents()).map(plain);
}

/** The computed ground of every element `target` matches, in order. */
function groundsOf(target: Locator): Promise<string[]> {
  return target.evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).backgroundColor),
  );
}

/** Nothing on the page needs a sideways scroll, and no word is cut. */
async function expectFitsThePage(page: Page): Promise<void> {
  await expectVisibleGlyphs(page.getByTestId('reader-column'));
  const overflow = await page
    .getByTestId('reader-markdown')
    .evaluate((sheet) => sheet.scrollWidth - sheet.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test('a laptop reads the chapter’s tables as tables, in the author’s colors', async ({ page }) => {
  await page.setViewportSize(LAPTOP);
  const email = await signUp(page, 'course-chapter-tables');
  const { body } = await openChapter(page, email, YELLOW_STAGE, CHAPTER);
  const written = tablesIn(body.body_markdown);
  const wide = written.filter(({ headings }) => headings.length > 1);
  expect(wide).toHaveLength(2);

  const grids = page.getByRole('table');
  await expect(grids).toHaveCount(wide.length);
  for (const [index, { headings, rows }] of wide.entries()) {
    const grid = grids.nth(index);
    expect(await wordsOf(grid.getByRole('columnheader'))).toEqual(headings);
    // Every row is named by its first cell, then read cell by cell.
    expect(await wordsOf(grid.getByRole('rowheader'))).toEqual(rows.map(([name]) => name));
    expect(await wordsOf(grid.getByRole('cell'))).toEqual(rows.flatMap(([, ...cells]) => cells));
  }
  expect((await groundsOf(grids.nth(0).getByRole('row'))).slice(1)).toEqual(STEADY_AND_BREATH);
  expect((await groundsOf(grids.nth(1).getByRole('row'))).slice(1)).toEqual(INTERVENTIONS);
  await expectSingleColumnPanel(page, written);
  await expectFitsThePage(page);
  await grids.nth(1).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'e2e/artifacts/course-chapter-tables-1280.png' });
});

test('a phone reads the same tables as cards, in the same words and colors', async ({ page }) => {
  await page.setViewportSize(PHONE);
  const email = await signUp(page, 'course-chapter-tables-phone');
  const { body } = await openChapter(page, email, YELLOW_STAGE, CHAPTER);
  const written = tablesIn(body.body_markdown);
  const wide = written.filter(({ headings }) => headings.length > 1);

  await expect(page.getByRole('table')).toHaveCount(0);
  const stacks = page.getByTestId('chapter-table-cards');
  await expect(stacks).toHaveCount(wide.length);
  for (const [index, { headings, rows }] of wide.entries()) {
    const cards = stacks.nth(index).getByTestId('chapter-table-card');
    await expect(cards).toHaveCount(rows.length);
    for (const [position, [name = '', ...cells]] of rows.entries()) {
      const card = cards.nth(position);
      // The first cell titles the card; the rest follow, each under its column's heading.
      expect(await wordsOf(card.getByRole('heading', { level: 3 }))).toEqual([
        `${headings[0] ?? ''}${name}`,
      ]);
      expect(await wordsOf(card.getByRole('listitem'))).toEqual(
        cells.map((cell, column) => `${headings[column + 1] ?? ''}${cell}`),
      );
    }
  }
  const cardsOf = (index: number): Locator => stacks.nth(index).getByTestId('chapter-table-card');
  expect(await groundsOf(cardsOf(0))).toEqual(STEADY_AND_BREATH);
  expect(await groundsOf(cardsOf(1))).toEqual(INTERVENTIONS);
  await expectSingleColumnPanel(page, written);
  await expectFitsThePage(page);
  await cardsOf(0).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'e2e/artifacts/course-chapter-tables-390.png' });
});

/** The one-column table: a panel titled by its heading, at any width. */
async function expectSingleColumnPanel(page: Page, written: Table[]): Promise<void> {
  const [narrow] = written.filter(({ headings }) => headings.length === 1);
  if (narrow === undefined) throw new Error(`"${CHAPTER}" holds no table of one column`);
  const panel = page.getByTestId('chapter-table-panel');
  await expect(panel).toHaveCount(1);
  expect(await wordsOf(panel.getByRole('heading', { level: 3 }))).toEqual(narrow.headings);
  expect(plain((await panel.textContent()) ?? '')).toBe(
    plain([...narrow.headings, ...narrow.rows.flat()].join('')),
  );
}
