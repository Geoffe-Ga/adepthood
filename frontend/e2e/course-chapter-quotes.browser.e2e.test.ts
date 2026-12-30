import { expect, test } from '@playwright/test';

import {
  boxOf,
  expectVisibleGlyphs,
  openChapter,
  READER_VIEWPORTS,
} from './courseReaderBrowserSupport';
import { signUp } from './journalHabitsBrowserSupport';

/**
 * Issue #4083 -- a chapter that opens on a quote shows three things apart: the
 * quote in its box, who said it and where, and the author's own words below.
 *
 * The words expected are read from the server's own page rather than copied
 * here, so a chapter reworded upstream moves this spec with it.
 */

const RED_STAGE = 3;
const CHAPTER = 'Reframing Red: Self-Love Rather than Power';

/** `ink.primary`, the body's ink, and the softer `ink.soft` a source takes. */
const BODY_INK = 'rgb(43, 38, 32)';
const SOFT_INK = 'rgb(90, 80, 70)';

/** Enough of a paragraph to find it by, short of any mark the typographer redraws. */
const opening = (paragraph: string): string => /^[^'"*’“”]{12,60}/u.exec(paragraph)?.[0] ?? '';

/** The chapter's first quote as the course wrote it, and the paragraph after it. */
function quoteIn(markdown: string): { words: string; source: string; explanation: string } {
  const written = /^> (?<words>.+)\n>\n> ~ (?<source>.+)\n\n(?<explanation>.+)$/mu.exec(markdown);
  if (written?.groups === undefined) throw new Error(`"${CHAPTER}" opens with no sourced quote`);
  const { words = '', source = '', explanation = '' } = written.groups;
  return { words: opening(words), source: opening(source), explanation: opening(explanation) };
}

for (const viewport of READER_VIEWPORTS) {
  test(`a chapter's quote, its source and the author's words stay apart at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const email = await signUp(page, 'course-chapter-quotes');
    const { body } = await openChapter(page, email, RED_STAGE, CHAPTER);
    const written = quoteIn(body.body_markdown);

    const quote = page.getByTestId('chapter-quote').first();
    // Found by role: a quotation to a screen reader as well as to the eye.
    await expect(page.getByRole('blockquote').first()).toHaveAttribute(
      'data-testid',
      'chapter-quote',
    );
    const words = quote.getByText(written.words);
    await expect(words).toHaveCSS('font-style', 'italic');
    await expect(words).toHaveCSS('color', BODY_INK);

    // Who said it: in the same box, below the words, upright and quieter.
    const source = quote.getByTestId('chapter-quote-source');
    await expect(source).toHaveCount(1);
    const credit = source.getByText(written.source).first();
    await expect(credit).toHaveCSS('font-style', 'normal');
    await expect(credit).toHaveCSS('color', SOFT_INK);

    // The author's own words: below the box, in body text.
    await expect(quote.getByText(written.explanation)).toHaveCount(0);
    const explanation = page.getByTestId('reader-markdown').getByText(written.explanation);
    await expect(explanation).toHaveCSS('font-style', 'normal');
    await expect(explanation).toHaveCSS('color', BODY_INK);

    const [frame, wordsBox, sourceBox, explanationBox] = await Promise.all(
      [quote, words, source, explanation].map(boxOf),
    );
    if (!frame || !wordsBox || !sourceBox || !explanationBox) throw new Error('nothing measured');
    expect(wordsBox.y).toBeGreaterThanOrEqual(frame.y);
    expect(sourceBox.y).toBeGreaterThanOrEqual(wordsBox.y + wordsBox.height);
    expect(sourceBox.y + sourceBox.height).toBeLessThanOrEqual(frame.y + frame.height);
    expect(explanationBox.y).toBeGreaterThanOrEqual(frame.y + frame.height);

    await expectVisibleGlyphs(page.getByTestId('reader-column'));
    await page.screenshot({
      path: `e2e/artifacts/course-chapter-quotes-${String(viewport.width)}.png`,
    });
  });
}
