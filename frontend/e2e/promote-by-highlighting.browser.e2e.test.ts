import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';
import {
  chapterId,
  expectPromotedNotice,
  onlyQuote,
  openChapter,
  openLetter,
  pressPromote,
  seedLetter,
} from './readingPromoteBrowserSupport';

/**
 * A reader highlights words where they are reading them, and the Promote pill
 * comes to the words (#3661): no selection mode first. On a finished journal
 * page, in a letter and in a Course chapter, at a laptop's width with a real mouse and at a phone's
 * with the DOM selection a long press makes. The page is one that would catch a
 * wrong mapping: an emoji first, a sentence told twice, bold, a link, a list.
 */

const LAPTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
/** Short enough that the letter runs past its card, as a longer one does on any phone. */
const SHORT_PHONE = { width: 390, height: 480 };
const ARTIFACTS = join(__dirname, 'artifacts', 'promote-by-highlighting');
const FAB = 'promote-selection-fab';
const DRAG_STEPS = 10;
const BRIDGE = '[the old bridge](https://example.com/bridge)';
const PAGE = [
  '\u{1F338} The heron waited. **Bold light** lay on the water.',
  '',
  `The heron waited. Then it flew over ${BRIDGE} and was gone.`,
  '',
  '- one stone',
  '- another stone',
].join('\n');

/** Where one stretch of rendered words begins and ends, in client pixels. */
interface Ends {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

/** Both ends of the ``nth`` telling of ``words`` in ``text``, just inside its first and last letter. */
function endsOf(text: Locator, words: string, nth = 0): Promise<Ends> {
  return text.evaluate(
    (root, [wanted, index]) => {
      const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
        const value = node.nodeValue ?? '';
        for (let at = value.indexOf(wanted); at >= 0; at = value.indexOf(wanted, at + 1)) {
          if (seen === index) {
            const letter = document.createRange();
            letter.setStart(node, at);
            letter.setEnd(node, at + 1);
            const first = letter.getBoundingClientRect();
            letter.setStart(node, at + wanted.length - 1);
            letter.setEnd(node, at + wanted.length);
            const last = letter.getBoundingClientRect();
            return {
              start: { x: first.left + 1, y: first.top + first.height / 2 },
              end: { x: last.right - 1, y: last.top + last.height / 2 },
            };
          }
          seen += 1;
        }
      }
      throw new Error(`the page draws no "${wanted}"`);
    },
    [words, nth] as const,
  );
}

/** Drag a real mouse selection from one point to another, seeing no pill until it is let go. */
async function drag(page: Page, from: Ends['start'], to: Ends['start']): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: DRAG_STEPS });
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  await page.mouse.up();
}

/** Select ``words`` as a phone's long press leaves them: a DOM range and no drag. */
async function selectWords(text: Locator, words: string): Promise<void> {
  await text.evaluate((root, wanted) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = texts.nextNode();
    while (node !== null && !(node.nodeValue ?? '').includes(wanted)) node = texts.nextNode();
    if (node === null) throw new Error(`the text draws no "${wanted}"`);
    const at = (node.nodeValue ?? '').indexOf(wanted);
    document.getSelection()?.setBaseAndExtent(node, at, node, at + wanted.length);
  }, words);
}

/** Scroll the card the letter sits in to one of its ends; it must have somewhere to scroll. */
async function scrollLetter(letter: Locator, to: 'top' | 'end'): Promise<void> {
  await letter.evaluate((text, end) => {
    let box = text.parentElement;
    while (box !== null && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement;
    if (box === null) throw new Error('the letter fits its card');
    box.scrollTop = end === 'end' ? box.scrollHeight : 0;
  }, to);
}

/** The one pill on screen, landed: its fade and its settle share one progress. */
async function expectPill(page: Page): Promise<Locator> {
  const pill = page.getByTestId(FAB);
  await expect(pill).toHaveCount(1);
  await expect(pill).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId(`${FAB}-cancel`)).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId(`${FAB}-anchor`)).toHaveCSS('opacity', '1');
  return pill;
}

/** Press a control where it stands, as a pointer does: no scroll, no focus moved first. */
async function pressInPlace(page: Page, control: Locator): Promise<void> {
  const box = await control.boundingBox();
  if (box === null) throw new Error('the control has no layout box');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function picture(page: Page, name: string): Promise<void> {
  mkdirSync(ARTIFACTS, { recursive: true });
  await page.screenshot({ path: join(ARTIFACTS, `${name}.png`) });
}

interface StoredQuote {
  id: number;
  anchor_start: number;
  anchor_end: number;
  anchor_text: string;
}

async function quotesOf(page: Page, token: string, entryId: number): Promise<StoredQuote[]> {
  const listed = await page.request.get(`${backendUrl()}/journal/${entryId}/promotions`, {
    headers: bearer(token),
  });
  expect(listed.ok()).toBe(true);
  return (await listed.json()) as StoredQuote[];
}

/** Write and finish ``PAGE`` over the real routes, and open it from the shelf. */
async function openSeededPage(page: Page, token: string): Promise<number> {
  const headers = bearer(token);
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers,
    data: { title: 'By the water', message: PAGE },
  });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: number };
  const finished = await page.request.patch(`${backendUrl()}/journal/${id}`, {
    headers,
    data: { status: 'finished' },
  });
  expect(finished.ok()).toBe(true);
  await page.goto(`${frontendUrl()}/journal`);
  await page.getByTestId(`journal-shelf-open-${id}`).click();
  await expect(page.getByTestId('journal-body-read')).toBeVisible();
  return id;
}

test('a reader highlights words of a finished page and promotes them where they stand', async ({
  page,
}) => {
  await page.setViewportSize(LAPTOP);
  const email = await signUp(page, 'highlight-page');
  const token = await tokenFor(page.request, email);
  const entryId = await openSeededPage(page, token);
  const body = page.getByTestId('journal-body-read');
  const source = Array.from(PAGE);

  // The second telling of a sentence told twice, dragged backwards.
  const second = await endsOf(body, 'The heron waited.', 1);
  await drag(page, second.end, second.start);
  const pill = await expectPill(page);
  await picture(page, 'journal-1280');
  await expect(page.locator('textarea[data-testid="quote-select-input"]')).toHaveCount(0);

  // The first promote meets the one-time note, its go-ahead already about these words.
  await pressInPlace(page, pill);
  const goAhead = page.getByTestId('promote-explainer-continue');
  await expect(goAhead).toHaveText('Promote the passage');
  await page.getByTestId('promote-explainer-dont-show').click();
  await goAhead.click();
  await expectPromotedNotice(page);
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  const [first] = await quotesOf(page, token, entryId);
  if (first === undefined) throw new Error('the promote stored no quote');
  const secondStart = Array.from(PAGE.slice(0, PAGE.lastIndexOf('The heron waited.'))).length;
  expect(first).toMatchObject({
    anchor_text: 'The heron waited.',
    anchor_start: secondStart,
    anchor_end: secondStart + 'The heron waited.'.length,
  });

  // The passage is drawn as a quote now, and a tap on it would offer to remove
  // it. Dragging from inside it into a link neither does that nor follows the
  // link, and the stored words are the source between, hidden address and all.
  await expect(page.getByTestId(`quote-highlight-${first.id}`)).toBeVisible();
  const heron = await endsOf(body, 'heron', 1);
  const bridge = await endsOf(body, 'the old bridge');
  await drag(page, heron.start, bridge.end);
  await expectPill(page);
  await expect(page.getByTestId(`promotion-remove-${first.id}`)).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);

  // The X lets it go. So does a plain click elsewhere in the text.
  await pressInPlace(page, page.getByTestId(`${FAB}-cancel`));
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe('');

  // Wholly inside the quote: a drag ends in a click on it, and still opens nothing.
  await drag(page, heron.start, heron.end);
  await expectPill(page);
  await expect(page.getByTestId(`promotion-remove-${first.id}`)).toHaveCount(0);
  const water = await endsOf(body, 'on the water');
  await page.mouse.click(water.start.x, water.start.y);
  await expect(page.getByTestId(FAB)).toHaveCount(0);

  // Across the drawn bullets of a list, from bold words two paragraphs above it.
  const bold = await endsOf(body, 'Bold light');
  const stone = await endsOf(body, 'another');
  await drag(page, bold.start, stone.end);
  await pressPromoteSelection(page);
  await expectPromotedNotice(page);
  const across = `${PAGE.slice(PAGE.indexOf('**Bold'), PAGE.indexOf('- another'))}- another`;
  await expect
    .poll(async () => (await quotesOf(page, token, entryId)).map((quote) => quote.anchor_text))
    .toContain(across);
  const wide = (await quotesOf(page, token, entryId)).find((quote) => quote.id !== first.id);
  expect(source.slice(wide?.anchor_start, wide?.anchor_end).join('')).toBe(across);

  // Selection mode is still there, and its pill is the only one.
  await selectWords(body, 'was gone');
  await expectPill(page);
  await page.getByTestId('promote-quote-button').focus();
  await page.keyboard.press('Enter');
  const field = page.locator('textarea[data-testid="quote-select-input"]');
  await expect(field).toBeFocused();
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  await field.press('ControlOrMeta+a');
  await expectPill(page);
});

/** Press the page's pill where it stands. */
async function pressPromoteSelection(page: Page): Promise<void> {
  await pressInPlace(page, await expectPill(page));
}

test('a reader highlights words of a letter, on a laptop and on a phone', async ({ page }) => {
  await page.setViewportSize(LAPTOP);
  const email = await signUp(page, 'highlight-letter');
  const token = await tokenFor(page.request, email);
  const { entryId, noteId, essay } = await seedLetter(page, token);
  await openLetter(page, entryId, noteId);
  const card = page.getByTestId('essay-modal');
  const letter = card.getByTestId('essay-text');

  // Dragged past the card's edge and let go over the scrim: a click there
  // closes the card, but the one that ends a drag must not.
  const first = essay.trim().split(/\s+/u)[0] ?? '';
  const from = await endsOf(letter, first);
  await drag(page, from.start, { x: LAPTOP.width - 2, y: from.start.y });
  const pill = await expectPill(page);
  await expect(card).toBeVisible();
  await picture(page, 'letter-1280');
  const chosen = await page.evaluate(() => (document.getSelection()?.toString() ?? '').trim());
  expect(chosen).not.toBe('');
  await pressInPlace(page, pill);

  // The note is set in the card, in the letter's place, and the letter returns.
  await card.getByTestId('promote-explainer-dont-show').click();
  await expect(card.getByTestId('promote-explainer-continue')).toHaveText('Promote the passage');
  await card.getByTestId('promote-explainer-continue').click();
  await expectPromotedNotice(page);
  await expect(letter).toHaveText(essay);
  const path = `/journal/marginalia/${noteId}/letter/promotions`;
  expect(await onlyQuote(page, token, path)).toMatchObject({
    source_kind: 'letter',
    anchor_text: chosen,
  });
  await card.getByTestId('essay-close').click();

  // The page under the letter, on a phone: a margin note's words, highlighted.
  await page.setViewportSize(PHONE);
  const body = page.getByTestId('journal-body-read');
  await selectWords(body, 'heron');
  await expectPill(page);
  await picture(page, 'journal-390');
  await page.getByTestId(`${FAB}-cancel`).click();
  await expect(page.getByTestId(FAB)).toHaveCount(0);

  // And the letter itself, from the Reflections shelf.
  await page.goto(`${frontendUrl()}/journal`);
  await page.getByRole('button', { name: 'Open Journal menu' }).click();
  await page.getByTestId('journal-drawer-voice-drafts').click();
  await page.getByTestId(`voice-draft-${noteId}`).click();
  const shelfLetter = page.getByTestId('voice-draft-letter-text');
  await expect(shelfLetter).toHaveText(essay);
  const last = essay.trim().split(/\s+/u).at(-1) ?? '';
  await selectWords(shelfLetter, last);
  // The words are the letter's last, and the pill stands clear beneath them.
  const words = await endsOf(shelfLetter, last);
  const standing = await (await expectPill(page)).boundingBox();
  expect(standing?.y).toBeGreaterThan(words.end.y);
  await picture(page, 'letter-390');

  // In a card too short for the letter, the pill leaves while its words are
  // scrolled away and comes back with them.
  await page.setViewportSize(SHORT_PHONE);
  await scrollLetter(shelfLetter, 'end');
  await expectPill(page);
  await scrollLetter(shelfLetter, 'top');
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  await scrollLetter(shelfLetter, 'end');
  await expectPill(page);
  await picture(page, 'letter-390-short');
  await pressPromote(page);
  await expectPromotedNotice(page);
  const stored = await page.request.get(`${backendUrl()}${path}`, { headers: bearer(token) });
  const texts = ((await stored.json()) as StoredQuote[]).map((quote) => quote.anchor_text);
  expect(texts).toContain(last);
});

/** Some words of the chapter as drawn: the opening of its first long run of plain prose. */
function plainWords(text: Locator): Promise<string> {
  return text.evaluate((root) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
      const [words] = /^[A-Za-z][A-Za-z ]{12,30}[A-Za-z]\b/u.exec(node.nodeValue ?? '') ?? [];
      if (words !== undefined) return words;
    }
    throw new Error('the chapter draws no plain prose');
  });
}

test('a reader highlights words of a chapter, on a laptop and on a phone', async ({ page }) => {
  await page.setViewportSize(LAPTOP);
  const email = await signUp(page, 'highlight-chapter');
  const token = await tokenFor(page.request, email);
  const contentId = await chapterId(page, token);
  await openChapter(page);
  const chapter = page.getByTestId('chapter-text');
  const words = await plainWords(chapter);

  const ends = await endsOf(chapter, words);
  await drag(page, ends.end, ends.start);
  const pill = await expectPill(page);
  await expect(page.getByRole('button', { name: 'Write a note on this passage' })).toBeInViewport({
    ratio: 1,
  });
  await expect(page.locator('textarea[data-testid="passage-select-input"]')).toHaveCount(0);
  await picture(page, 'chapter-1280');

  // The first-time note is already about these words, and the chapter stays put.
  await pressInPlace(page, pill);
  await page.getByTestId('promote-explainer-dont-show').click();
  await page.getByTestId('promote-explainer-continue').click();
  await expectPromotedNotice(page);
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  await expect(chapter).toBeVisible();
  const path = `/course/content/${contentId}/promotions`;
  expect(await onlyQuote(page, token, path)).toMatchObject({
    source_kind: 'course',
    anchor_text: words,
  });

  // On a phone, as a long press leaves it. Write a note asks before it leaves.
  await page.setViewportSize(PHONE);
  await selectWords(chapter, words);
  await expectPill(page);
  await picture(page, 'chapter-390');
  await page.getByRole('button', { name: 'Write a note on this passage' }).click();
  await expect(page.getByTestId('write-note-dialog-confirm')).toBeVisible();
  await page.getByTestId('write-note-dialog-cancel').click();
  await expect(page.getByTestId(FAB)).toHaveCount(0);
  await expect(chapter).toBeVisible();
});
